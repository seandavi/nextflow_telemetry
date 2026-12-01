"""PlanetScale baseline: the control-plane tables of ADR-0014 (#442).

Revision ID: 7f3c2a10
Revises: (none; first revision of the `planetscale` chain)

Hand-written, never derived from SQLAlchemy metadata, so a later control_db.py edit
cannot rewrite it. Kept tables are the pg_main definitions (fa0b1c2d, 0d5e1a7c,
b6c7d8e9) with their constraint and index names unchanged (a fresh database names the
auto-named FKs `_fkey`, where pg_main's rename leaves `_fkey1`). Differences: `runs` gains
started_payload/completed_payload, `submissions` has no FK to the catalog (which exists
only on pg_main), and `task_events` is new.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "7f3c2a10"
down_revision = None
branch_labels = None
depends_on = None

TABLES_REVERSE = (
    "task_events", "submissions", "deadline_sweep", "curation_decisions", "daemons",
    "dead_letter", "jobs", "runs", "workflows", "collection_samples", "collections",
    "readset_runs", "samples", "study_aliases", "studies",
)

NO_DEADLINE = "num_nonnulls(claim_expires_at, submit_deadline, liveness_deadline) = 0"

METRICS = ("realtime_ms", "requested_cpus", "requested_memory_bytes", "requested_time_ms",
           "pct_cpu", "pct_mem", "peak_rss", "read_bytes", "write_bytes", "rchar", "wchar")


def _ts(name: str, **kw) -> sa.Column:
    return sa.Column(name, sa.DateTime(timezone=True), **kw)


def _now(name: str) -> sa.Column:
    return _ts(name, nullable=False, server_default=sa.text("now()"))


def upgrade() -> None:
    op.create_table(
        "studies",
        sa.Column("study_id", sa.Integer(), primary_key=True),
        sa.Column("name", sa.String(), nullable=False),
        _now("created_at"),
        _now("updated_at"),
        sa.UniqueConstraint("name", name="uq_studies_name"),
    )
    op.create_table(
        "study_aliases",
        sa.Column("study_id", sa.Integer(), sa.ForeignKey("studies.study_id", ondelete="CASCADE"), nullable=False),
        sa.Column("scheme", sa.String(), nullable=False),
        sa.Column("value", sa.String(), nullable=False),
        sa.PrimaryKeyConstraint("scheme", "value", "study_id"),
        sa.CheckConstraint(
            "scheme in ('cmd_study','bioproject','insdc_study','asap_code','tracker_name','doi','pmid')",
            name="ck_study_aliases_scheme",
        ),
    )
    op.create_index("ix_study_aliases_study_id", "study_aliases", ["study_id"])

    op.create_table(
        "samples",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("sample_id", sa.String(), nullable=False),
        sa.Column("readset_id", sa.String(), nullable=True),
        sa.Column("ncbi_accession", sa.Text(), nullable=True),
        sa.Column("biosample_id", sa.String(), nullable=True),
        sa.Column("metadata", postgresql.JSONB(), nullable=False, server_default=sa.text("'{}'::jsonb")),
        _now("created_at"),
        _now("updated_at"),
        sa.UniqueConstraint("sample_id", name="uq_samples_sample_id"),
    )
    op.create_index("ix_samples_readset_id", "samples", ["readset_id"])
    op.create_index("ix_samples_biosample_id", "samples", ["biosample_id"])

    op.create_table(
        "readset_runs",
        sa.Column("run_accession", sa.String(), primary_key=True),
        sa.Column("readset_id", sa.String(), nullable=False),
        sa.Column("biosample", sa.String(), nullable=True),
        sa.Column("sra_sample", sa.String(), nullable=True),
        sa.Column("experiment", sa.String(), nullable=True),
        sa.Column("bioproject", sa.String(), nullable=True),
        _now("created_at"),
        _now("updated_at"),
        sa.CheckConstraint("run_accession ~ '^[SED]RR[0-9]+$'", name="ck_readset_runs_run_accession"),
    )
    op.create_index("ix_readset_runs_readset_id", "readset_runs", ["readset_id"])

    op.create_table(
        "collections",
        sa.Column("collection_id", sa.String(), primary_key=True),
        sa.Column("source", sa.String(), nullable=False, server_default="manual"),
        sa.Column("label", sa.String(), nullable=True),
        sa.Column("study_id", sa.Integer(), sa.ForeignKey("studies.study_id"), nullable=True),
        _now("created_at"),
        _now("updated_at"),
    )
    op.create_index("ix_collections_study_id", "collections", ["study_id"])

    op.create_table(
        "collection_samples",
        sa.Column("collection_id", sa.String(), sa.ForeignKey("collections.collection_id"), primary_key=True),
        sa.Column("sample_id", sa.String(), sa.ForeignKey("samples.sample_id"), primary_key=True),
        _now("created_at"),
    )
    op.create_index("ix_collection_samples_sample_id", "collection_samples", ["sample_id"])

    op.create_table(
        "workflows",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("workflow_id", sa.String(), nullable=False),
        sa.Column("version", sa.String(), nullable=False),
        sa.Column("repository_url", sa.String(), nullable=False),
        sa.Column("revision", sa.String(), nullable=False),
        sa.Column("manifest_version", sa.String(), nullable=True),
        sa.Column("max_retries", sa.Integer(), nullable=False, server_default="3"),
        sa.Column("status", sa.String(), nullable=False, server_default="active"),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("params", postgresql.JSONB(), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("collections", postgresql.ARRAY(sa.String()), nullable=True),
        sa.Column("sample_key", sa.String(), nullable=False, server_default="readset_id"),
        _now("created_at"),
        _now("updated_at"),
        sa.UniqueConstraint("workflow_id", "version", name="uq_workflows_workflow_id_version"),
        sa.CheckConstraint("status in ('active','paused','retired')", name="ck_workflows_status"),
        sa.CheckConstraint("sample_key in ('sample_id','readset_id')", name="ck_workflows_sample_key"),
        sa.CheckConstraint("collections is null or cardinality(collections) > 0", name="ck_workflows_collections"),
        sa.CheckConstraint("max_retries >= 0", name="ck_workflows_max_retries"),
    )
    # "params fixed per version" (ADR-0010): callers see IntegrityError (check_violation).
    op.execute("""
        CREATE FUNCTION workflows_bundle_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.params IS DISTINCT FROM OLD.params OR NEW.sample_key IS DISTINCT FROM OLD.sample_key THEN
            RAISE EXCEPTION 'workflow % %: params and sample_key are fixed per version (ADR-0010)',
              OLD.workflow_id, OLD.version USING ERRCODE = 'check_violation';
          END IF;
          RETURN NEW;
        END $$
    """)
    op.execute("""
        CREATE TRIGGER trg_workflows_bundle_immutable BEFORE UPDATE OF params, sample_key ON workflows
          FOR EACH ROW EXECUTE FUNCTION workflows_bundle_immutable()
    """)

    op.create_table(
        "runs",
        sa.Column("run_name", sa.String(), primary_key=True),
        sa.Column("run_id", sa.String(), nullable=True),
        sa.Column("workflow_id", sa.String(), nullable=True),
        sa.Column("workflow_version", sa.String(), nullable=True),
        sa.Column("workflow_pk", sa.Integer(), sa.ForeignKey("workflows.id"), nullable=True),
        sa.Column("revision", sa.String(), nullable=True),
        sa.Column("status", sa.String(), nullable=False),
        sa.Column("executor_job_id", sa.String(), nullable=True),
        _ts("claimed_at"),
        _ts("submitted_at"),
        _ts("started_at"),
        _ts("completed_at"),
        _ts("last_heartbeat_at"),
        sa.Column("wait_seconds", sa.Integer(), nullable=True),
        sa.Column("wrapper_exit_code", sa.Integer(), nullable=True),
        sa.Column("last_known_slurm_state", sa.String(), nullable=True),
        sa.Column("slurm_reason", sa.Text(), nullable=True),
        _ts("nextflow_log_uploaded_at"),
        sa.Column("started_payload", postgresql.JSONB(), nullable=True),
        sa.Column("completed_payload", postgresql.JSONB(), nullable=True),
        _ts("claim_expires_at"),
        _ts("submit_deadline"),
        _ts("liveness_deadline"),
        sa.CheckConstraint(
            "status in ('claimed','submitted','running','completed','failed','expired')",
            name="ck_runs_status",
        ),
        sa.CheckConstraint(
            "num_nonnulls(claim_expires_at, submit_deadline, liveness_deadline) <= 1",
            name="ck_runs_one_deadline",
        ),
        sa.CheckConstraint(
            f"status not in ('completed','failed','expired') or (completed_at is not null and {NO_DEADLINE})",
            name="ck_runs_terminal_closed",
        ),
    )
    op.create_index("ix_runs_status_claimed_at", "runs", ["status", "claimed_at"])
    for col in ("claim_expires_at", "submit_deadline", "liveness_deadline"):
        op.create_index(f"ix_runs_{col}", "runs", [col], postgresql_where=sa.text(f"{col} IS NOT NULL"))

    op.create_table(
        "jobs",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("sample_id", sa.String(), sa.ForeignKey("samples.sample_id"), nullable=False),
        sa.Column("workflow_pk", sa.Integer(), sa.ForeignKey("workflows.id"), nullable=False),
        sa.Column("workflow_id", sa.String(), nullable=False),
        sa.Column("workflow_version", sa.String(), nullable=False),
        sa.Column("status", sa.String(), nullable=False, server_default="pending"),
        sa.Column("run_name", sa.String(), sa.ForeignKey("runs.run_name"), nullable=True),
        sa.Column("retry_count", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("priority", sa.Integer(), nullable=False, server_default="0"),
        _now("created_at"),
        _ts("completed_at"),
        _ts("failed_at"),
        sa.Column("failure_reason", sa.Text(), nullable=True),
        sa.UniqueConstraint("sample_id", "workflow_pk", name="uq_jobs_sample_id_workflow_pk"),
        sa.CheckConstraint(
            "status in ('pending','claimed','submitted','running','completed','failed')",
            name="ck_jobs_status",
        ),
        sa.CheckConstraint("status <> 'completed' or completed_at is not null", name="ck_jobs_completed_at"),
        sa.CheckConstraint("status <> 'failed' or failed_at is not null", name="ck_jobs_failed_at"),
        sa.CheckConstraint("(status = 'pending') = (run_name is null)", name="ck_jobs_run_name"),
        sa.CheckConstraint("retry_count >= 0", name="ck_jobs_retry_count"),
    )
    op.create_index(
        "ix_jobs_pending_claim", "jobs",
        ["workflow_pk", sa.text("priority DESC"), "created_at", "id"],
        postgresql_where=sa.text("status = 'pending'"),
    )
    op.create_index("ix_jobs_workflow_pk_status", "jobs", ["workflow_pk", "status"])
    op.create_index("ix_jobs_run_name", "jobs", ["run_name"])

    op.create_table(
        "dead_letter",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("job_id", sa.Integer(), sa.ForeignKey("jobs.id"), nullable=False),
        sa.Column("run_name", sa.String(), sa.ForeignKey("runs.run_name"), nullable=True),
        sa.Column("sample_id", sa.String(), nullable=False),
        sa.Column("workflow_id", sa.String(), nullable=False),
        sa.Column("workflow_version", sa.String(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        _now("created_at"),
        _ts("resolved_at"),
        sa.UniqueConstraint("job_id", name="uq_dead_letter_job_id"),
    )

    op.create_table(
        "daemons",
        sa.Column("agent_id", sa.String(), primary_key=True),
        sa.Column("hostname", sa.String(), nullable=False),
        sa.Column("workflow_id", sa.String(), nullable=True),
        sa.Column("profile", sa.String(), nullable=True),
        sa.Column("nf_client_version", sa.String(), nullable=True),
        sa.Column("config_yaml", sa.Text(), nullable=True),
        sa.Column("mode", sa.String(), nullable=True),
        sa.Column("batch_size", sa.Integer(), nullable=True),
        sa.Column("max_concurrent_runs", sa.Integer(), nullable=True),
        sa.Column("active_runs", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("status", sa.String(), nullable=False, server_default="idle"),
        _ts("last_seen_at", nullable=False),
        _ts("started_at", nullable=False),
        sa.CheckConstraint("status in ('idle','running','stopped')", name="ck_daemons_status"),
    )
    op.create_index("ix_daemons_last_seen_at", "daemons", ["last_seen_at"])

    op.create_table(
        "curation_decisions",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("subject_type", sa.String(), nullable=False),
        sa.Column("subject_id", sa.String(), nullable=False),
        sa.Column("decision", sa.String(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        sa.Column("actor", sa.String(), nullable=False),
        _now("at"),
        sa.CheckConstraint("subject_type in ('study','readset','run')", name="ck_curation_decisions_subject_type"),
        sa.CheckConstraint("decision in ('include','exclude')", name="ck_curation_decisions_decision"),
    )
    op.create_index("ix_curation_decisions_subject", "curation_decisions", ["subject_type", "subject_id", "at"])

    op.create_table(
        "deadline_sweep",
        sa.Column("id", sa.SmallInteger(), primary_key=True),
        sa.Column("last_swept_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("id = 1", name="ck_deadline_sweep_singleton"),
    )

    op.create_table(
        "submissions",
        sa.Column("submission_id", sa.String(), primary_key=True),
        sa.Column("method", sa.String(), nullable=False),
        sa.Column("accession", sa.String(), nullable=True),
        sa.Column("collection_id", sa.String(), nullable=True),
        sa.Column("source", sa.String(), nullable=True),
        sa.Column("type", sa.String(), nullable=True),
        sa.Column("submitted_by", sa.String(), nullable=False),
        sa.Column("status", sa.String(), nullable=False),
        sa.Column("samples_found", sa.Integer(), nullable=True),
        sa.Column("samples_added", sa.Integer(), nullable=True),
        sa.Column("samples_existing", sa.Integer(), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("metadata_", postgresql.JSONB(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("source_snapshot_source_id", sa.String(80), nullable=True),
        sa.Column("source_snapshot_asset_id", sa.String(80), nullable=True),
        sa.Column("source_snapshot_version", sa.String(300), nullable=True),
        sa.CheckConstraint(
            "num_nulls(source_snapshot_source_id, source_snapshot_asset_id, source_snapshot_version) in (0, 3)",
            name="ck_submissions_source_snapshot",
        ),
    )
    op.create_index("ix_submissions_collection_id", "submissions", ["collection_id"])
    op.create_index("ix_submissions_created_at", "submissions", ["created_at"])

    # One row per weblog task event (the columns services/event_archive.py derives).
    # No FK to runs: the #446 backfill loads history for runs that may not be in `runs`.
    op.create_table(
        "task_events",
        sa.Column("run_name", sa.String(), nullable=False),
        sa.Column("run_id", sa.String(), nullable=True),
        sa.Column("sample_id", sa.String(), nullable=True),
        sa.Column("task_id", sa.String(), nullable=False),        # trace.task_id
        sa.Column("task_hash", sa.String(), nullable=True),       # trace.hash
        sa.Column("event", sa.String(), nullable=False),
        sa.Column("utc_time", sa.DateTime(timezone=True), nullable=False),
        sa.Column("process", sa.String(), nullable=False),        # writers coalesce to ''
        sa.Column("name", sa.String(), nullable=True),
        sa.Column("status", sa.String(), nullable=False),         # writers coalesce to ''
        sa.Column("attempt", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("exit_code", sa.String(), nullable=True),       # trace.exit, kept as text
        sa.Column("error_action", sa.String(), nullable=True),
        *[sa.Column(c, sa.Float(), nullable=True) for c in METRICS],  # double precision
        sa.Column("raw", postgresql.JSONB(), nullable=True),      # full event; NULL allowed for a later shrink
        sa.PrimaryKeyConstraint("run_name", "task_id", "event", name="pk_task_events"),
        sa.CheckConstraint(
            "event in ('process_submitted','process_started','process_completed')",
            name="ck_task_events_event",
        ),
    )
    op.create_index("ix_task_events_process_utc_time", "task_events", ["process", "utc_time"])
    # Events average 2.0-2.4 KB, right at the default ~2 KB TOAST threshold. A low target
    # makes most raw values compress (#442 data model).
    op.execute("ALTER TABLE task_events ALTER COLUMN raw SET COMPRESSION lz4")
    op.execute("ALTER TABLE task_events SET (toast_tuple_target = 256)")


def downgrade() -> None:
    op.execute("DROP TRIGGER trg_workflows_bundle_immutable ON workflows")
    op.execute("DROP FUNCTION workflows_bundle_immutable()")
    for t in TABLES_REVERSE:
        op.drop_table(t)
