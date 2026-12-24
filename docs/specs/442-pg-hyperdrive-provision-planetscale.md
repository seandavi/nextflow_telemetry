# Spec #442: PlanetScale baseline schema, Hyperdrive binding, and the Actions ops workflow

Issue: [#442](https://github.com/seandavi/nextflow_telemetry/issues/442). Parent:
[#381](https://github.com/seandavi/nextflow_telemetry/issues/381), plan of 2026-11-30 (the
control plane stays in the Worker, on Hyperdrive and PlanetScale). Governing decision:
[ADR-0014](../adr/0014-control-plane-on-workers-hyperdrive-planetscale.md), which amends
0013. Data model: the "Data model spec (agreed 2026-11-30)" comment on #442. Blocks #443
and #446.

Already done by hand (#442 comment, 2026-11-30). The implementer does not redo any of it:

| Resource | Production | Staging |
|---|---|---|
| Database (shared `cdsci` cluster, PG 18, AWS us-east) | `nf_telemetry` | `nf_telemetry_staging` |
| Role (owns its database's `public` schema; staging can't connect to production) | `nf-telemetry` | `nf-telemetry-staging` |
| Hyperdrive config (caching off) | `nf-telemetry-db` `e11b1e02e91a4d8d83c7af983859db3c` | `nf-telemetry-staging-db` `86c3eb37a3014469bcb50edc4ab67213` |
| GSM URL (`cdsci-infra`) | `cdsci-nf-telemetry-database-url` | `cdsci-nf-telemetry-staging-database-url` |

Checked while writing this spec:
- `wrangler hyperdrive list` shows both configs.
- R2 bucket `nf-telemetry` exists. `nf-telemetry-staging` does not.
- Both GSM URLs have the form `postgresql://…:5432/<db>?sslmode=verify-full&sslrootcert=system`.
  I read only the scheme, the port, the path and the query keys.

## Goal

1. **One schema for PlanetScale.** A second Alembic chain, `planetscale`, starts from a
   fresh baseline. The baseline creates exactly the tables in the agreed data model:
   - the kept M1 tables, unchanged;
   - `runs` with two new payload columns;
   - a new `task_events` table.

   `pg_main` keeps its existing chain until M10.
2. **The Worker reaches Postgres.**
   - `cf/wrangler.jsonc` binds `HYPERDRIVE`: production to `nf-telemetry-db`, and a new
     `staging` environment to `nf-telemetry-staging-db`.
   - A new public route, `GET /health/db`, reads the database's Alembic revision through
     Hyperdrive. That's the issue's "`SELECT 1` through Hyperdrive", and it also shows
     that the schema is there.
3. **Migrations run from Actions.** A `workflow_dispatch` workflow, `ops.yml`, runs
   `alembic -n planetscale upgrade head` against staging or production. The database URL
   comes from GSM through Workload Identity Federation.

**Done when** (from the issue):
- `alembic upgrade head` runs from Actions against staging, and the empty schema is
  there;
- the Worker's staging environment answers `GET /api/health/db` with
  `{"database":"ok","alembic_revision":"7f3c2a10"}`.

## Non-goals

- **No change to `v2_import`, `v2_replay` or their tests.** `v2_import` writes
  `run_task_counts`, `run_failed_tasks` and `ingest_cursor`, which the baseline doesn't
  have. Two things belong to **#446**, which adds the R2-download → PlanetScale backfill
  task to the same workflow:
  - adapting `v2_import` to the baseline;
  - adding a `v2-import` task to `ops.yml`, with an export id input and an R2 download.

  `v2_replay` stays on the `pg_main` chain and is retired with the ingester at M10 (#380).
  This was decided by the supervisor on 2026-11-30.
- **No history backfill task** (#446) and **no Worker storage port** (#443). Apart from
  `/health/db`, no Worker route reads or writes Postgres.
- **No change to `control_db.py` or `db.py`.** They describe the `pg_main` chain, and
  `tests/test_control_plane_migration.py::test_columns_match_table_definitions` checks
  them against it. Code that needs `task_events` from Python (the #446 backfill) defines
  its own `Table`.
- **No change to the `pg_main` chain** (`src/nextflow_telemetry/migrations/`). In
  particular, `fk_submissions_source_snapshot` stays on `pg_main`. The baseline simply
  never creates it.
- **No deploys and no migrations run by the implement stage.** That covers the
  production Worker, the staging Worker, PlanetScale, and any `wrangler` command that
  writes. See "Rollout".
- **No other callers change.** The default holds:
  - `nf-client`, `etl/`, `meta/`, the frontend, the add-study bot (`add-study.yml`), the
    contract suite (`contract/`) and `.claude/skills/cmgd-triage/scripts/health_report.py`
    see no change;
  - `GET /health` keeps its body;
  - `contract.yml`'s `v2-local` job keeps working, because `wrangler dev` gets a
    `localConnectionString` (see Design §2).
- **No Worker placement hint, no `compatibility_date` bump, no wrangler upgrade.**
  Placement matters once #443 runs several queries per request. `pg` works on the
  current date, `2024-12-30`, which is later than the `2024-09-23` that `nodejs_compat`
  v2 needs. This was checked under vitest-pool-workers 0.5.41 (Test plan).

### Departures from the design record

1. **`task_events.raw jsonb` is kept**, with lz4 compression and
   `toast_tuple_target = 256`. ADR-0014 decision 5 and the issue's step 4 say "raw
   payloads are not kept". The agreed data model comment (later the same day) reverses
   that, and its reasons are its size estimate and its shrink path. This spec edits
   ADR-0014 §5 to match.
2. **Two Alembic chains, not one history.** ADR-0014 Consequences says "two databases,
   one Alembic history" plus a follow-up migration that drops the FK. The data model
   comment calls for a fresh baseline instead. Here, this means a second
   `script_location` selected with `alembic -n planetscale`. A second base in the
   existing `versions/` would give the `pg_main` chain two heads and break
   `alembic upgrade head` in `just migrate`, `just pg-local` and CI.
   - That settles issue step 4's "how catalog migrations stay on `pg_main`":
     `metadata_source*` exist only in the old chain.
   - This spec edits the ADR-0014 Consequences bullet to match.
3. **No surrogate id and no separate `(run_name)` index on `task_events`.** The data
   model asks for `unique (run_name, task_id, event)` and an index on `(run_name)`. The
   primary key `(run_name, task_id, event)` gives the uniqueness and the conflict target
   for `ON CONFLICT DO NOTHING`. Because `run_name` is its leading column, it also serves
   the run-detail lookup, so a separate index would only cost writes.
4. **`/health/db` reads `alembic_version`, not `SELECT 1`.** It proves the same thing as
   `SELECT 1`, and also that the target is migrated. Before migration it answers 503.
5. **One role per database serves both the Worker and migrations.** Issue step 1 asked
   for separate Worker and migration roles. The provisioned setup has one role per
   database, the `bioc_registry` pattern, and ADR-0014 §1 describes it that way. This
   spec doesn't split them (Risks).
6. **The ops workflow ships one task, `migrate`.** The issue lists `v2_import` and the
   backfill too. Both move to #446 (see Non-goals).

## Design

### 1. Alembic: the `planetscale` chain

**Files added**

```
src/nextflow_telemetry/migrations_planetscale/
  env.py
  script.py.mako                                  # byte-for-byte copy of migrations/script.py.mako
  versions/20261130_7f3c2a10_baseline.py
```

**`alembic.ini`** gains one section after `[alembic]`. The `[alembic]` section and the
logging sections stay unchanged:

```ini
# PlanetScale control-plane database (ADR-0014, #442): `alembic -n planetscale …`.
# pg_main keeps [alembic] until M10.
[planetscale]
script_location = src/nextflow_telemetry/migrations_planetscale
file_template = %%(year)d%%(month).2d%%(day).2d_%%(rev)s_%%(slug)s
prepend_sys_path = .
path_separator = os
sqlalchemy.url = driver://user:pass@localhost/dbname
```

`alembic -n NAME` ("Name of section in .ini file to use for Alembic config") was checked
on the installed alembic 1.18.4.

**`migrations_planetscale/env.py`** is the same as `migrations/env.py`, with two
differences:
- It imports only `from nextflow_telemetry.config import settings`. It doesn't import
  `db` or `control_db`.
- It sets `target_metadata = None`, because there's no autogenerate for this chain.

It keeps the online (async engine, `NullPool`) and offline paths as they are.

**Chain isolation.** Both chains use the default `alembic_version` table. Each one
refuses a database stamped by the other, because alembic fails with "Can't locate
revision". That's the guard against running the wrong chain on the wrong database, and a
test pins it.

**Baseline revision** `20261130_7f3c2a10_baseline.py`: `revision = "7f3c2a10"`,
`down_revision = None`. Its docstring cites ADR-0014 and #442. It is hand-written with
`op.create_table` and `op.create_index`, the same style as `fa0b1c2d`. It never derives
tables from SQLAlchemy metadata, because a later `control_db.py` edit must not rewrite
the baseline.

`upgrade()` creates the tables in FK-parent order, then the indexes. Kept tables are
copied from the named `pg_main` revisions, with their constraint and index names
unchanged except for auto-named foreign keys, which are `<table>_<col>_fkey` here and
`<table>_<col>_fkey1` on `pg_main` (`fa0b1c2d` renames the v1 tables without renaming
their constraints):

| Table | Copied from | Change |
|---|---|---|
| `studies`, `study_aliases`, `samples`, `readset_runs`, `collections`, `collection_samples`, `workflows`, `jobs` (incl. `ix_jobs_pending_claim` on `workflow_pk, priority DESC, created_at, id WHERE status = 'pending'`), `dead_letter`, `daemons`, `curation_decisions` | `fa0b1c2d` (`20261030_fa0b1c2d_control_plane_schema.py`) | none |
| `runs` (three deadline columns, `ck_runs_one_deadline`, `ck_runs_terminal_closed`, the three partial deadline indexes) | `fa0b1c2d` | adds `started_payload JSONB NULL` and `completed_payload JSONB NULL` after `nextflow_log_uploaded_at` |
| `deadline_sweep` (`ck_deadline_sweep_singleton`; no row inserted) | `0d5e1a7c` | none |
| `submissions` (with `source_snapshot_*` and `ck_submissions_source_snapshot`, plus `ix_submissions_collection_id` and `ix_submissions_created_at`) | `b6c7d8e9`, plus the columns and check from `fa0b1c2d` | **no** `fk_submissions_source_snapshot` |
| `task_events` | new | see below |

Not created, as the data model's "Dropped" table says:
- `ingest_cursor` and `ingest_rejects`;
- `run_task_counts` and `run_failed_tasks`;
- every `v1_*` table, `users` and `curated_*`;
- `etl_ingested` and `metadata_source*`.

**`task_events`**: one row per weblog task event. The columns are the ones
`services/event_archive.py` derives today, in the data model's order:

```python
METRICS = ("realtime_ms", "requested_cpus", "requested_memory_bytes", "requested_time_ms",
           "pct_cpu", "pct_mem", "peak_rss", "read_bytes", "write_bytes", "rchar", "wchar")

op.create_table(
    "task_events",
    sa.Column("run_name", sa.String(), nullable=False),
    sa.Column("run_id", sa.String(), nullable=True),
    sa.Column("sample_id", sa.String(), nullable=True),
    sa.Column("task_id", sa.String(), nullable=False),        # trace.task_id
    sa.Column("task_hash", sa.String(), nullable=True),       # trace.hash
    sa.Column("event", sa.String(), nullable=False),
    sa.Column("utc_time", sa.DateTime(timezone=True), nullable=False),
    sa.Column("process", sa.String(), nullable=False),        # writers coalesce to '' as event_archive does
    sa.Column("name", sa.String(), nullable=True),
    sa.Column("status", sa.String(), nullable=False),         # writers coalesce to ''
    sa.Column("attempt", sa.Integer(), nullable=False, server_default="1"),
    sa.Column("exit_code", sa.String(), nullable=True),       # trace.exit, kept as text
    sa.Column("error_action", sa.String(), nullable=True),
    *[sa.Column(c, sa.Float(), nullable=True) for c in METRICS],   # double precision
    sa.Column("raw", postgresql.JSONB(), nullable=True),      # full event; NULL allowed for the later shrink
    sa.PrimaryKeyConstraint("run_name", "task_id", "event", name="pk_task_events"),
    sa.CheckConstraint(
        "event in ('process_submitted','process_started','process_completed')",
        name="ck_task_events_event",
    ),
)
op.create_index("ix_task_events_process_utc_time", "task_events", ["process", "utc_time"])
# Events average 2.0–2.4 KB, right at the default ~2 KB TOAST threshold. A low target
# makes most raw values compress (#442 data model).
op.execute("ALTER TABLE task_events ALTER COLUMN raw SET COMPRESSION lz4")
op.execute("ALTER TABLE task_events SET (toast_tuple_target = 256)")
```

- There's no FK from `task_events.run_name` to `runs`. The #446 backfill loads history
  for runs that may not be in `runs`.
- Metric units are Nextflow's trace units: milliseconds for `realtime_ms` and
  `requested_time_ms`, bytes for memory, RSS and I/O, and percent for `pct_*`.
- Writers (#443, #446) insert with
  `ON CONFLICT (run_name, task_id, event) DO NOTHING`.

`downgrade()` drops every table in reverse FK order, which leaves only `alembic_version`.

### 2. Worker: Hyperdrive binding, staging environment, `/health/db`

**Dependencies** (`cf/package.json`, `package-lock.json` via npm):
- `npm install pg@^8.23.1` adds a dependency. Cloudflare's Hyperdrive docs recommend
  node-postgres and require at least 8.16.3. 8.23.1 is the current release.
- `npm install -D @types/pg@^8.23.1` adds a dev dependency.
- Nothing else is added or removed.

**`cf/wrangler.jsonc`**

- Top level, next to `r2_buckets`, with a comment that names ADR-0014 and says
  `localConnectionString` is the `just pg-local` database, used only by `wrangler dev`
  and vitest:
  ```jsonc
  "hyperdrive": [{
    "binding": "HYPERDRIVE",
    "id": "e11b1e02e91a4d8d83c7af983859db3c",
    "localConnectionString": "postgresql://postgres:postgres@127.0.0.1:55432/postgres"
  }],
  ```
  Wrangler 3.114 throws on `wrangler dev` without one. Its error: "When developing
  locally, you should use a local Postgres connection string…". With it, `wrangler dev`
  starts and `GET /api/health` answers without any Postgres running (checked).
- A new `env.staging` block. It deploys as Worker `nf-telemetry-staging`
  (`https://nf-telemetry-staging.seandavi.workers.dev`). Wrangler doesn't inherit
  `vars`, `durable_objects`, `r2_buckets` or `hyperdrive`, so the block repeats them:
  ```jsonc
  "env": {
    // Staging Worker (#442): its own Durable Objects, R2 bucket and database.
    "staging": {
      "durable_objects": { "bindings": [
        { "name": "CONTROL", "class_name": "ControlDO" },
        { "name": "RUN", "class_name": "RunDO" },
        { "name": "SINK", "class_name": "SinkDO" }
      ] },
      "r2_buckets": [{ "binding": "STORE", "bucket_name": "nf-telemetry-staging" }],
      "hyperdrive": [{ "binding": "HYPERDRIVE", "id": "86c3eb37a3014469bcb50edc4ab67213" }],
      "vars": { /* the top-level vars, copied verbatim, same values */ }
    }
  }
  ```
  - `migrations` and `triggers` are inherited.
  - Staging keeps `ALLOW_RESET: "false"` and `MODE: "full"`.
  - `wrangler deploy --dry-run --env staging` with this block lists exactly these
    bindings and no warnings (checked).

**`cf/src/types.ts`**: add to `Env`:
```ts
/** PlanetScale Postgres through Hyperdrive (ADR-0014); caching is off on the config. */
HYPERDRIVE: Hyperdrive;
```

**`cf/src/schemas.ts`**: add:
```ts
export const DatabaseHealth = z.object({ database: z.literal("ok"), alembic_revision: z.string() });
```

**`cf/src/index.ts`**: `import { Client } from "pg";`, plus one route registered right
after `/health`:

```ts
api.get("/health/db", describeRoute({
  summary: "Database reachability through Hyperdrive",
  tags: ["health"],
  responses: {
    "200": { description: "Connected; the database's Alembic revision", content: { "application/json": { schema: resolver(S.DatabaseHealth) } } },
    "503": { description: "Unreachable or not migrated" },
  },
}), async (c) => {
  const client = new Client({ connectionString: c.env.HYPERDRIVE.connectionString });
  try {
    await client.connect();
    const { rows } = await client.query("SELECT version_num FROM alembic_version");
    return c.json({ database: "ok", alembic_revision: String(rows[0]?.version_num ?? "") });
  } catch (err) {
    console.error("health/db", err);
    return c.json({ database: "error" }, 503);   // no driver detail on a public route
  } finally {
    c.executionCtx.waitUntil(client.end().catch(() => {}));
  }
});
```

- The route is a GET, so it's exempt from auth and served at both `/health/db` and
  `/api/health/db`.
- `GET /health` doesn't change.
- `/health/db` is the only Postgres access in this issue.

**`cf/vitest.config.ts`**: tests must not depend on whatever listens on 55432, so add a
miniflare override that points the binding at a closed port:
```ts
miniflare: {
  bindings: { ALLOW_RESET: "true" },
  // /health/db must fail the same way on every machine (#442): nothing listens on port 1.
  hyperdrives: { HYPERDRIVE: "postgresql://postgres:postgres@127.0.0.1:1/postgres" },
},
```
I checked that the override wins over `localConnectionString`: the client gets
"connection attempt failed" on port 1.

### 3. Database URL from GSM to asyncpg (`config.py`)

The GSM URLs use libpq parameters (`sslmode=verify-full&sslrootcert=system`), and asyncpg
handles them badly in two ways:
- SQLAlchemy's asyncpg dialect passes URL query keys to `asyncpg.connect()` as keyword
  arguments, and that fails with `TypeError: connect() got an unexpected keyword argument
  'sslmode'`. Checked with SQLAlchemy 2.0.46 and asyncpg 0.31.0.
- asyncpg 0.31 has no `sslrootcert=system`.

With `ssl=verify-full`, asyncpg takes its CA file from `PGSSLROOTCERT`. I checked that
setting it gets past TLS setup.

So `_normalize_sqlalchemy_uri(uri: str) -> str` in `src/nextflow_telemetry/config.py`
changes:
- It parses with `sqlalchemy.engine.make_url` and renders with
  `render_as_string(hide_password=False)`, so passwords with special characters survive.
- It still swaps `postgresql://` → `postgresql+asyncpg://` and leaves other schemes
  alone.
- It renames the query key `sslmode` to `ssl`, keeping the value.
- It drops `sslrootcert` when its value is `system`. Any other `sslrootcert` value is
  left as it is, so it fails loudly.
- A URL without these keys comes back with the same string semantics as today.

Every caller of `settings.SQLALCHEMY_URI` gets this behavior: both `env.py` files, the
service, `nf-etl` and `nf-meta`. No existing URL has `sslmode`, because the current code
would raise `TypeError` on one. That makes the change a no-op for them.

There are no new env vars in Python. `PGSSLROOTCERT` is asyncpg's own variable, and only
`ops.yml` sets it.

### 4. `.github/workflows/ops.yml`

```yaml
name: ops
# Operator jobs against the PlanetScale databases (ADR-0014 §8). onclappc02 can't reach
# PlanetScale on 5432/6432, so this is the only path. #446 adds the v2-import and
# history-backfill tasks.
#
# Requires repo secrets GCP_WORKLOAD_IDENTITY_PROVIDER and GCP_SERVICE_ACCOUNT
# (monode apps/github_actions, SA nf-telemetry-gha: secretAccessor on the two
# cdsci-nf-telemetry-*database-url secrets only).
on:
  workflow_dispatch:
    inputs:
      target:
        description: Database
        type: choice
        options: [staging, production]
        default: staging
permissions:
  contents: read
  id-token: write
concurrency:
  group: ops-${{ inputs.target }}
  cancel-in-progress: false
jobs:
  migrate:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
      - uses: google-github-actions/auth@v3
        with:
          workload_identity_provider: ${{ secrets.GCP_WORKLOAD_IDENTITY_PROVIDER }}
          service_account: ${{ secrets.GCP_SERVICE_ACCOUNT }}
      - id: db
        uses: google-github-actions/get-secretmanager-secrets@v3
        with:
          secrets: |-
            url:cdsci-infra/${{ inputs.target == 'production' && 'cdsci-nf-telemetry-database-url' || 'cdsci-nf-telemetry-staging-database-url' }}
      - uses: astral-sh/setup-uv@v10.3.3
      - run: uv sync --frozen
      - name: alembic upgrade head
        env:
          SQLALCHEMY_URI: ${{ steps.db.outputs.url }}
          PGSSLROOTCERT: /etc/ssl/certs/ca-certificates.crt
        run: |
          uv run --frozen alembic -n planetscale upgrade head
          uv run --frozen alembic -n planetscale current
```

Action versions:
- `auth@v3` and `get-secretmanager-secrets@v3` are their current major releases, used as
  in that action's README.
- `checkout@v4` and `setup-uv@v10.3.3` match `contract.yml`.
- There's no `task` input yet. #446 adds one when there's a second task.

### 5. Docs

- **ADR-0014 decision 5, first bullet:** replace "Raw payloads are not kept…" with:
  "Each row also keeps the full event as `raw jsonb`, lz4-compressed with
  `toast_tuple_target = 256`, about 1 GB/month estimated. It can be shrunk later by
  nulling `raw` on submitted/started rows. Revised 2026-11-30 by the #442 data model."
  Drop the sentence about raw JSONB being several times larger.
- **ADR-0014 Consequences, "Task history in Postgres grows by about 0.3 GB…":** replace
  it with "Task history in Postgres grows by about 1 GB a month with `raw` kept (#442
  data model), less once `raw` is nulled on submitted/started rows. Storage and query
  latency are measured during M7."
- **ADR-0014 Consequences, "Two databases, one Alembic history":** replace it with "Two
  Alembic chains until M10. PlanetScale has its own fresh baseline
  (`alembic -n planetscale`, #442), without `metadata_source*` or the cross-database FK.
  `pg_main` keeps the original chain, which keeps the catalog tables."
- **`cf/README.md` "The dev loop":** replace the `--name nf-telemetry-staging` advice
  with `npx wrangler deploy --env staging`. Then list the staging bindings: bucket
  `nf-telemetry-staging`, Hyperdrive `nf-telemetry-staging-db`, and the
  `API_TOKEN --env staging` secret from GSM `cdsci-nf-telemetry-staging-api-token`. Add
  one line for `GET /health/db`.
- **`README.md` "Production Deployment",** at the end of the "Planned (ADR 0014)" note:
  "Its schema is the `planetscale` Alembic chain, applied by the `ops` Actions workflow
  (`gh workflow run ops.yml -f target=staging`)."

### Tests that prove it

**`tests/test_planetscale_migrations.py`** (new). It uses the session testcontainers
Postgres and one scratch database per test, with the helpers from
`tests/test_control_plane_migration.py` (`_scratch_db`, `_with_connection`), and runs
Alembic in a subprocess with `-n planetscale`.
- `test_baseline_tables`: after `upgrade head`, the `public` tables are exactly the 15
  kept and new tables plus `alembic_version`.
- `test_kept_tables_match_pg_main_chain`: database A gets the `pg_main` chain at `head`,
  and database B gets the `planetscale` chain at `head`. For each of the 14 kept tables,
  the test compares inspector output:
  - columns (name, type string, nullable, server default);
  - primary key, unique constraints and check constraints (name and SQL text);
  - indexes (name, columns or expressions, unique, `postgresql_where`);
  - foreign keys (name, referred table and columns, `ondelete`).

  The only allowed differences are `runs.started_payload` and `runs.completed_payload`
  (both JSONB, nullable), the missing `fk_submissions_source_snapshot`, and the
  `_fkey` versus `_fkey1` suffix on auto-named foreign keys. This test
  also catches later drift between the chains before M10.
- `test_task_events_storage`:
  - `pg_attribute.attcompression` for `raw` is `'l'`;
  - `pg_class.reloptions` contains `toast_tuple_target=256`;
  - `ix_task_events_process_utc_time` exists;
  - the primary key is `(run_name, task_id, event)`.
- `test_task_events_idempotent_insert`: the same `(run_name, task_id, event)` inserted
  twice with `ON CONFLICT (run_name, task_id, event) DO NOTHING` leaves one row. An
  `event` of `'started'` raises `IntegrityError` (`ck_task_events_event`).
- `test_submission_snapshot_check_without_fk`:
  - a full snapshot triple that matches no catalog row is accepted;
  - a partial triple is rejected by `ck_submissions_source_snapshot`.
- `test_round_trip`: `downgrade base` leaves only `alembic_version`, and a second
  `upgrade head` succeeds.
- `test_chains_refuse_each_other`:
  - on a `planetscale`-stamped database, `alembic upgrade head` (default section) exits
    non-zero;
  - on a `pg_main`-stamped database, `alembic -n planetscale upgrade head` exits
    non-zero;
  - neither run changes the table set.

**`tests/test_config.py`** (new): `_normalize_sqlalchemy_uri`
- `postgresql://u:p@h/db` → `postgresql+asyncpg://u:p@h/db`;
- `postgresql://u:p%40x@h:5432/db?sslmode=verify-full&sslrootcert=system` →
  `postgresql+asyncpg://u:p%40x@h:5432/db?ssl=verify-full`;
- `sslrootcert=/etc/x.pem` is kept;
- a `postgresql+asyncpg://` URL without query is returned unchanged.

**`cf/test/health-db.test.ts`** (new):
- `SELF.fetch("https://x/api/health/db")` and `https://x/health/db` both return 503 with
  body `{"database":"error"}`, because the binding points at port 1;
- `GET /api/health` is still 200 with its old body.

`openapi.test.ts` already fails if `/health/db` has no summary.

The 200 path is proven in the rollout against staging, not in CI.

## Acceptance criteria

- [ ] `uv run alembic -n planetscale upgrade head` on an empty Postgres 16 database creates
      exactly the 15 tables of the data model. `uv run alembic upgrade head` (default
      section) still produces the `pg_main` schema, unchanged.
- [ ] The kept tables match the `pg_main` chain's definitions, except for the two `runs`
      payload columns, the dropped FK and the `_fkey`/`_fkey1` suffix on auto-named FKs
      (`test_kept_tables_match_pg_main_chain`).
- [ ] `task_events` has the primary key `(run_name, task_id, event)`, `ck_task_events_event`,
      `ix_task_events_process_utc_time`, an lz4 `raw` column and `toast_tuple_target=256`.
      A duplicate insert with `ON CONFLICT DO NOTHING` leaves one row.
- [ ] `submissions` keeps `ck_submissions_source_snapshot` and has no FK.
- [ ] Each chain refuses a database stamped by the other.
- [ ] `_normalize_sqlalchemy_uri` turns the PlanetScale URL shape into one asyncpg accepts.
- [ ] `cf/wrangler.jsonc`:
      - binds `HYPERDRIVE` to `e11b1e02…` at the top level, with `localConnectionString`;
      - binds `HYPERDRIVE` to `86c3eb37…` in `env.staging`;
      - `npx wrangler deploy --dry-run --outdir <tmp>` and the same with `--env staging`
        both succeed with no warnings and list the expected bindings.
- [ ] `GET /health/db` and `/api/health/db` are documented in `/openapi.json`. Under vitest
      they return 503 `{"database":"error"}`, and `/health` doesn't change.
- [ ] `.github/workflows/ops.yml` passes actionlint and runs only on `workflow_dispatch`.
- [ ] ADR-0014 §5, its Consequences bullet, `cf/README.md` and `README.md` are updated as in
      Design §5.
- [ ] `uv run pytest`, `uv run mypy src/nextflow_telemetry`, `cd cf && npm run typecheck`
      and `cd cf && npm test` pass.
- [ ] Post-merge (Rollout, not the implement stage):
      - `gh workflow run ops.yml -f target=staging` succeeds, and its log ends with
        `7f3c2a10 (head)`;
      - `curl https://nf-telemetry-staging.seandavi.workers.dev/api/health/db` returns
        `{"database":"ok","alembic_revision":"7f3c2a10"}`.

## Test plan

Implement stage, local only:
```bash
uv run pytest tests/test_planetscale_migrations.py tests/test_config.py tests/test_control_plane_migration.py -v
uv run pytest
uv run mypy src/nextflow_telemetry
cd cf && npm ci && npm run typecheck && npm test
d=$(mktemp -d) && npx wrangler deploy --dry-run --outdir "$d" && npx wrangler deploy --dry-run --env staging --outdir "$d"
uvx --from actionlint-py actionlint .github/workflows/ops.yml
```
Optional local 200-path check, with nothing deployed:
```bash
just pg-local    # in another terminal; then, in a scratch database:
SQLALCHEMY_URI=postgresql://postgres:postgres@127.0.0.1:55432/<scratch> uv run alembic -n planetscale upgrade head
```
Point `localConnectionString` at that scratch database, run `npx wrangler dev`, and
check that `curl :8787/api/health/db` returns `{"database":"ok","alembic_revision":"7f3c2a10"}`.

Checked while writing this spec, in throwaway files that were deleted afterwards:
- `pg@8.23.1` returns `SELECT 1` through miniflare's Hyperdrive emulation under
  vitest-pool-workers 0.5.41, on the current compatibility date;
- `tsc` accepts `import { Client } from "pg"` with `@types/pg`;
- `ALTER … SET COMPRESSION lz4` and `toast_tuple_target=256` work on `postgres:16-alpine`;
- the staging dry run lists the expected bindings;
- `wrangler dev` with the binding serves `/api/health`.

## Rollout (Sean; not the implement stage)

1. **monode** (`infrastructure/terraform/apps/github_actions`): add SA `nf-telemetry-gha`,
   following the `bioc-intelligence-gha` block, with three changes:
   - `roles/secretmanager.secretAccessor` granted with `google_secret_manager_secret_iam_member`
     on `cdsci-nf-telemetry-database-url` and `cdsci-nf-telemetry-staging-database-url`
     only, not project-wide;
   - the WIF binding scoped to `seandavi/nextflow_telemetry`;
   - an output for the SA email.

   Then `tofu apply`, and set the repo secrets `GCP_WORKLOAD_IDENTITY_PROVIDER` and
   `GCP_SERVICE_ACCOUNT`.
2. `cd cf && npx wrangler r2 bucket create nf-telemetry-staging`.
3. After merge: `gh workflow run ops.yml -f target=staging`. Check that the log shows
   `7f3c2a10 (head)`. `workflow_dispatch` needs the file on `main`.
4. `cd cf && npx wrangler deploy --env staging`. Then generate a token, store it as GSM
   `cdsci-nf-telemetry-staging-api-token`, and run
   `npx wrangler secret put API_TOKEN --env staging`. Until #443, the Worker accepts
   writes when the token is unset.
5. `curl https://nf-telemetry-staging.seandavi.workers.dev/api/health/db`. Post the
   result on #442.
6. Production `target=production` and the production Worker deploy wait for #443 and M8.
   Running the migration early is harmless: the database is empty, and the current
   production Worker never reads it.

## Risks

- **lz4 on PlanetScale PG 18.** This is verified only on `postgres:16-alpine`. If
  PlanetScale's build lacks lz4, the baseline fails in Actions, in one transaction with
  nothing applied. The fix is to drop that one statement, and `toast_tuple_target` still
  applies with pglz.
- **TLS from Actions.** `ssl=verify-full` with `PGSSLROOTCERT` set to the runner's CA
  bundle assumes PlanetScale's certificate chains to a public CA, which `sslrootcert=system`
  implies. The first real test is rollout step 3. If it fails, the fix stays in
  `ops.yml` and `config.py`.
- **Chain drift until M10.** A migration to a kept table on one chain has to be mirrored
  on the other, or recorded as an allowed difference in
  `test_kept_tables_match_pg_main_chain`. The test makes that a CI failure, not a silent
  difference. A mirrored migration that names one of the auto-named foreign keys has to
  use the suffix of the chain it runs on.
- **One role for the Worker and migrations.** The Worker's Hyperdrive role can run DDL.
  Split it into a DML-only Worker role (`pg_read_all_data`/`pg_write_all_data`, as
  Cloudflare's PlanetScale guide suggests) if least privilege matters before cutover.
  That needs a new Hyperdrive config, and it's outside this spec.
- **The staging Worker fails open until #443.** Without `API_TOKEN`, writes are open on a
  public `workers.dev` URL. Rollout step 4 sets the token right after deploy, and
  `ALLOW_RESET` stays `"false"`.
- **A cross-repo prerequisite.** `ops.yml` fails at the auth step until the monode SA and
  the repo secrets exist.
- **`/health/db` is public.** It shows the schema revision and nothing else. Driver
  errors go only to Worker logs.
