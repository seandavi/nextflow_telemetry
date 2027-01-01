/**
 * The v2 wire contract, as Zod. One place for request-body shapes and the
 * response shapes a client actually binds to (dashboard, nf-client, the
 * TypeScript types #173 will generate). Response objects are `looseObject`:
 * the fields named here are the contract, extra columns are not a break.
 *
 * Field sets mirror v1's Pydantic models in src/nextflow_telemetry/models.py;
 * where v2 differs on purpose it is recorded in cf/README.md (#174).
 * Mirrored by hand in contract/schemas.py (#372); change both.
 */
import { z } from "zod";
import { normalizeRuns } from "./readset";

const iso = z.string().describe("ISO-8601 UTC timestamp");
const isoNull = iso.nullable();

export const INT4_MAX = 2147483647;
/** An integer Postgres can take as `int`. A larger one would fail the query (500) instead of the request (422). */
export const Int4 = z.number().int().min(-2147483648).max(INT4_MAX);

// ---------------------------------------------------------------- requests

export const ClaimRequest = z.object({
  limit: z.number().int().min(1).max(500).default(50),
  workflow_id: z.union([z.string(), z.array(z.string())]).nullish().describe("Restrict the claim to these workflow ids"),
  workflow_version: z.string().nullish(),
  cluster: z.string().nullish().describe("The client config's `cluster` name, stored on the run; omit if unknown"),
  agent_id: z.string().nullish().describe("As in the daemon's heartbeat; stored on the run"),
  hostname: z.string().optional(),
});

export const SubmittedRequest = z.object({
  run_name: z.string(),
  executor_job_id: z.string().nullish().describe("SLURM job id, or anything the executor returned"),
});

export const RegisterSampleRequest = z.object({
  sample_id: z.string().describe("md5 of the sorted, deduplicated SRR set"),
  ncbi_accession: z.string().describe("SRR accessions, separator-tolerant"),
  biosample_id: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  collection: z.string().nullish().describe("Collection to attach to; membership rows are the truth (ADR-0005)"),
});

export const WorkflowParams = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .describe("Pipeline params (Nextflow -params-file). Output contract: fixed for a (workflow_id, version) (ADR-0010)");
export const WorkflowCollections = z
  .array(z.string().min(1))
  .min(1)
  .describe("Reconcile creates jobs only for samples in these collections; null = every sample (ADR-0010)");

export const RegisterWorkflowRequest = z.object({
  workflow_id: z.string(),
  version: z.string(),
  repository_url: z.string(),
  revision: z.string(),
  manifest_version: z.string().nullish(),
  max_retries: z.number().int().min(0).optional(),
  status: z.enum(["active", "paused", "retired"]).optional(),
  description: z.string().nullish(),
  params: WorkflowParams.optional().describe("Omitted = {}. Re-registering a version with different params is a 409"),
  collections: WorkflowCollections.nullish().describe("Replaced on re-registration; omitted = every sample"),
});

export const WorkflowStatusRequest = z.object({ status: z.enum(["active", "paused", "retired"]) });
export const WorkflowRevisionRequest = z.object({ revision: z.string() });

export const RunEventType = z.enum(["wrapper_started", "pre_nextflow", "heartbeat", "wrapper_exited", "slurm_state"]);
/** Stored as `last_known_slurm_state` and `slurm_reason`; an event without a reason clears the reason. */
export const SlurmStateEvent = z.looseObject({
  type: z.literal("slurm_state"),
  utc_time: iso.optional(),
  state: z.string().regex(/[^\s\0]/).describe("SLURM job state, e.g. PENDING or RUNNING"),
  reason: z.string().nullish().describe("SLURM's reason for the state, e.g. Priority"),
});
export const WrapperEvent = z.looseObject({
  type: RunEventType.exclude(["slurm_state"]),
  utc_time: iso.optional(),
  wait_seconds: z.number().optional(),
  exit_code: z.number().int().optional(),
});
/** For the docs. The route checks only the SLURM variant, and accepts types it doesn't know (#66). */
export const RunEvent = z.discriminatedUnion("type", [SlurmStateEvent, WrapperEvent]);

/** The form of `POST /runs/{run}/event`; `event` is a JSON string inside it. */
export const RunEventForm = z.object({
  event: z.string().meta({
    description: "A RunEvent as JSON",
    contentMediaType: "application/json",
    contentSchema: z.toJSONSchema(RunEvent),
  }),
  nextflow_log: z.file().optional().describe("Only with wrapper_exited; at most 16 MiB"),
  wrapper_output_log: z.file().optional().describe("Only with wrapper_exited; at most 4 MiB"),
});

export const DaemonHeartbeatRequest = z.looseObject({
  agent_id: z.string(),
  hostname: z.string(),
  workflow_id: z.string().nullish(),
  profile: z.string().nullish(),
  nf_client_version: z.string().nullish(),
  config_yaml: z.string().nullish().describe("Sanitised: never contains the token"),
  mode: z.string().nullish(),
  batch_size: z.number().int().nullish(),
  max_concurrent_runs: z.number().int().nullish(),
  active_runs: z.number().int().nullish(),
  status: z.enum(["idle", "running", "stopped"]).nullish(),
  blocked_reason: z.string().nullish().describe("Why the daemon is claiming nothing; omit when it isn't blocked"),
});

export const CloseRunRequest = z.object({ run_name: z.string() });

export const JobPriorityRequest = z.object({
  collection_id: z.string().min(1),
  priority: Int4,
  workflow_pk: Int4.nullish(),
});

// --------------------------------------------------------------- responses

export const Detail = z.object({ detail: z.string() });

export const JobPriorityUpdated = z.object({ updated: z.number().int() });

export const Sample = z.looseObject({
  id: z.number().int(),
  sample_id: z.string(),
  readset_id: z.string().nullable().describe("ADR-0007 readset id (RS.…) of the run set; null if ncbi_accession holds a non-run entry"),
  ncbi_accession: z.string().nullable(),
  biosample_id: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  collections: z.array(z.string()),
  created_at: iso,
  updated_at: iso,
});

export const SampleList = z.object({
  items: z.array(Sample),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const CollectionFacets = z.object({
  total: z.number().int(),
  collections: z.array(z.object({ collection: z.string(), count: z.number().int() })),
});

export const Workflow = z.looseObject({
  id: z.number().int().describe("workflow_pk on the wire"),
  workflow_id: z.string(),
  version: z.string(),
  repository_url: z.string(),
  revision: z.string(),
  manifest_version: z.string().nullable(),
  max_retries: z.number().int(),
  status: z.enum(["active", "paused", "retired"]),
  description: z.string().nullable(),
  params: WorkflowParams,
  collections: WorkflowCollections.nullable(),
  sample_key: z
    .enum(["sample_id", "readset_id"])
    .describe("Id the pipeline is handed as sample_id: the md5 for registrations before ADR-0007, the readset id after"),
  created_at: iso,
  updated_at: iso,
});

export const JobStatus = z.enum(["pending", "claimed", "submitted", "running", "completed", "failed"]);
export const RunStatus = z.enum(["claimed", "submitted", "running", "completed", "expired", "failed"]);

export const JobListItem = z.looseObject({
  job_id: z.number().int(),
  sample_key: z.string().describe("The id the job was dispatched and published under"),
  status: z.string(),
  completed_at: iso.nullable(),
  failure_reason: z.string().nullable().describe("Why the job failed; null unless its last run failed it"),
  sample_id: z.string().nullable(),
  readset_id: z.string().nullable(),
  ncbi_accession: z.string().nullable(),
  collections: z.array(z.string()),
});

export const JobList = z.object({
  items: z.array(JobListItem),
  after: z.number().int(),
  limit: z.number().int(),
});

export const JobSummary = z.object({
  workflow_pk: z.number().int(),
  workflow_id: z.string(),
  version: z.string(),
  total: z.number().int(),
  pending: z.number().int(),
  claimed: z.number().int(),
  submitted: z.number().int(),
  running: z.number().int(),
  completed: z.number().int(),
  failed: z.number().int(),
  dead_letter: z.number().int(),
  completion_pct: z.number(),
});

export const ClaimedBatch = z.looseObject({
  run_name: z.string().describe("UUIDv7, minted at claim; also the Nextflow -name"),
  workflow_pk: z.number().int(),
  workflow_id: z.string(),
  workflow_version: z.string(),
  repository_url: z.string(),
  revision: z.string(),
  params: WorkflowParams,
  jobs: z.array(
    z.looseObject({
      sample_id: z.string().describe("The registration's sample_key: md5 sample_id or readset id"),
      ncbi_accession: z.string().nullable(),
      metadata: z.record(z.string(), z.unknown()),
    }),
  ),
});

export const Run = z.looseObject({
  run_name: z.string(),
  run_id: z.string().nullable().describe("Nextflow session id, from the weblog started event"),
  workflow_id: z.string().nullable(),
  workflow_version: z.string().nullable(),
  workflow_pk: z.number().int().nullable(),
  revision: z.string().nullable(),
  status: RunStatus,
  executor_job_id: z.string().nullable(),
  claimed_at: isoNull,
  submitted_at: isoNull,
  started_at: isoNull,
  completed_at: isoNull,
  last_heartbeat_at: isoNull,
  wait_seconds: z.number().nullable(),
  wrapper_exit_code: z.number().int().nullable(),
  last_known_slurm_state: z.string().nullable(),
  slurm_reason: z.string().nullable(),
  nextflow_log_uploaded_at: isoNull,
  cluster: z.string().nullable().describe("Cluster that claimed the run; null if the client didn't send one"),
  agent_id: z.string().nullable().describe("Daemon that claimed the run; null if the client didn't send one"),
  classification: z.string().describe("ADR-0002: active | stalled | wrapper-failed | ended-no-log | completed | …"),
});

export const RunList = z.object({
  total: z.number().int(),
  classification_counts: z.record(z.string(), z.number().int()).describe("Runs per classification over all `total` matching runs, not just this page"),
  runs: z.array(Run),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const RunDetail = Run.extend({
  job_status_counts: z.record(z.string(), z.number().int()),
  nextflow_log_available: z.boolean(),
  wrapper_output_log_available: z.boolean(),
  task_status_counts: z.record(z.string(), z.number().int()).describe("Per-run task outcomes from task_events (each task event counted once)"),
  failed_tasks: z.array(
    z.looseObject({
      process: z.string(),
      sample_id: z.string().nullable(),
      exit_code: z.string().nullable(),
      task_hash: z.string().nullable(),
      attempt: z.number().int().nullable(),
      error_action: z.string().nullable(),
    }),
  ),
});

export const RunEventAccepted = z.object({
  run_name: z.string(),
  type: RunEventType,
  nextflow_log_uploaded: z.boolean(),
  wrapper_output_log_uploaded: z.boolean(),
});

export const Cohort = z.looseObject({
  collection_id: z.string(),
  source: z.string(),
  label: z.string().nullable(),
  sample_count: z.number().int(),
});

export const CohortSummary = z.looseObject({
  collection_id: z.string(),
  sample_count: z.number().int(),
  samples_completed: z.number().int(),
  total_jobs: z.number().int(),
  job_status_counts: z.record(z.string(), z.number().int()),
  completion_pct: z.number(),
  generated_at_utc: iso,
});

export const Daemon = z.looseObject({
  agent_id: z.string(),
  hostname: z.string().nullable(),
  workflow_id: z.string().nullable(),
  last_seen_at: isoNull,
  is_active: z.boolean(),
  blocked_reason: z.string().nullable(),
});

export const Stats = z.object({
  samples: z.number().int(),
  workflows: z.number().int(),
  jobs_by_status: z.record(z.string(), z.number().int()).describe("Job counts by status"),
  jobs_by_status_active: z.record(z.string(), z.number().int()),
  runs_by_status: z.record(z.string(), z.number().int()),
  dead_letter_unresolved: z.number().int(),
});

export const CompletionTimeline = z.looseObject({
  generated_at_utc: iso,
  bucket: z.literal("day"),
  window_days: z.number().int(),
  total: z.number().int().describe("Jobs of the active workflow versions; every count here has that scope"),
  completed: z.number().int(),
  failed: z.number().int(),
  pending: z.number().int(),
  in_flight: z.number().int().describe("claimed, submitted or running"),
  completed_last_24h: z.number().int().describe("Rolling 24 hours up to generated_at_utc"),
  completed_prior_24h: z.number().int().describe("The 24 hours before those"),
  completed_last_7d: z.number().int(),
  oldest_pending_at: isoNull.describe("created_at of the oldest pending job"),
  rows: z
    .array(
      z.looseObject({
        bucket_start: iso,
        completed: z.number().int().describe("Jobs completed that UTC day"),
        cumulative_completed: z.number().int().describe("Jobs completed by the end of the day"),
        remaining: z.number().int().describe("Jobs created but not completed or failed at the end of the day"),
      }),
    )
    .describe("One row per UTC day, oldest first, days without completions included; the last row is today so far"),
});

export const RunningProcesses = z.looseObject({
  generated_at_utc: iso,
  active_nf_runs: z.number().int(),
  total_running: z.number().int(),
  total_queued: z.number().int(),
  by_process: z.array(z.looseObject({ process: z.string() })),
});

export const TaskLogs = z.object({
  run_name: z.string(),
  task_hash: z.string(),
  logs: z.array(
    z.object({
      id: z.number().int(),
      run_name: z.string(),
      task_hash: z.string(),
      log_type: z.string(),
      content: z.string(),
      uploaded_at: iso,
    }),
  ),
});

export const ExportManifest = z.object({
  format: z.literal(1),
  export_id: z.string(),
  exported_at: z.string().describe("ISO time the ControlDO snapshot began"),
  settings: z.object({ CLAIM_TTL_MINUTES: z.number(), SUBMIT_BACKSTOP_HOURS: z.number(), LIVENESS_MINUTES: z.number() }),
  sequences: z.record(z.string(), z.number().int()).describe("sqlite_sequence high-water marks"),
  tables: z.record(z.string(), z.object({ rows: z.number().int(), objects: z.array(z.string()) })),
  events_cursor: z.object({ stream: z.string(), object_key: z.string(), line_offset: z.number().int() }).nullable(),
});

export const DatabaseHealth = z.object({ database: z.literal("ok"), alembic_revision: z.string() });

// ------------------------------------------- historical tier (#446)
// Field sets mirror the Pydantic models in src/nextflow_telemetry/models.py
// (ProcessSummaryResponse … TasksResponse, ProcessTimelineResponse) and routers/cohorts.py.

const int = z.number().int();
const windowDays = int.nullable().describe("Effective window: 7 by default; null when window_hours, since or until was used");

export const ProcessSummary = z.looseObject({
  generated_at_utc: iso,
  window_days: windowDays,
  cards: z.looseObject({
    process_completed_rows: int,
    distinct_runs: int,
    distinct_processes: int,
    success_rows: int,
    failure_rows: int,
    failure_pct: z.number(),
    retried_rows: int,
    retry_pct: z.number(),
    retry_success_pct: z.number(),
    memory_efficiency_pct: z.number(),
    latest_process_completed_utc: isoNull,
  }),
  event_mix: z.array(z.looseObject({ event: z.string(), rows: int })),
  top_failures: z.array(
    z.looseObject({ process: z.string(), total_completed: int, failed: int, failure_pct: z.number() }),
  ),
  top_retries: z.array(
    z.looseObject({
      process: z.string(),
      total_completed: int,
      retried: int,
      retried_pct: z.number(),
      retried_success: int,
      retried_failed: int,
    }),
  ),
  top_failure_exit_codes: z.array(z.looseObject({ exit_code: z.string(), failures: int })),
});

export const ProcessRetries = z.looseObject({
  generated_at_utc: iso,
  window_days: windowDays,
  summary: z.looseObject({
    process_completed_rows: int,
    retried_rows: int,
    retried_pct: z.number(),
    retry_success_rows: int,
    retry_failure_rows: int,
    retry_success_pct: z.number(),
  }),
  by_attempt: z.array(z.looseObject({ attempt: int, rows: int, success: int, failed: int })),
  by_process: z.array(
    z.looseObject({
      process: z.string(),
      total_completed: int,
      retried: int,
      retried_pct: z.number(),
      retried_success: int,
      retried_failed: int,
      max_attempt: int,
    }),
  ),
});

const num = z.number().nullable();

export const ProcessResourcesByAttempt = z.looseObject({
  generated_at_utc: iso,
  window_days: windowDays,
  rows: z.array(
    z.looseObject({
      process: z.string(),
      attempt: int,
      rows: int,
      success: int,
      failed: int,
      avg_requested_cpus: num,
      avg_requested_memory_gb: num,
      avg_requested_time_min: num,
      avg_pct_cpu: num,
      p95_pct_cpu: num,
      avg_cpu_efficiency_pct: num,
      avg_pct_mem: num,
      p95_pct_mem: num,
      avg_memory_efficiency_pct: num,
      avg_peak_rss_gb: num,
      p95_peak_rss_gb: num,
      avg_read_gb: num,
      avg_write_gb: num,
    }),
  ),
});

export const ProcessFailures = z.looseObject({
  generated_at_utc: iso,
  window_days: windowDays,
  rows: z.array(
    z.looseObject({
      process: z.string(),
      total_completed: int,
      success: int,
      failed: int,
      failure_pct: z.number(),
      modal_failure_exit_code: z.string().nullable(),
      modal_error_action: z.string().nullable(),
    }),
  ),
});

export const ProcessFailureSignatures = z.looseObject({
  generated_at_utc: iso,
  window_days: windowDays,
  rows: z.array(
    z.looseObject({ process: z.string(), exit_code: z.string(), error_action: z.string().nullable(), failures: int }),
  ),
});

export const ProcessTasks = z.looseObject({
  generated_at_utc: iso,
  window_days: windowDays,
  total: int.describe("Matching rows before pagination"),
  limit: int,
  offset: int,
  rows: z.array(
    z.looseObject({
      telemetry_id: int.describe("Row position in this result's order; unique within the result, not a stored id"),
      run_name: z.string(),
      run_id: z.string().nullable(),
      sample_id: z.string().nullable(),
      workflow_id: z.string().nullable(),
      workflow_version: z.string().nullable(),
      utc_time: iso,
      process: z.string(),
      name: z.string().nullable(),
      status: z.string(),
      attempt: int,
      task_hash: z.string().nullable(),
      exit_code: z.string().nullable(),
      error_action: z.string().nullable(),
      realtime_ms: num,
      requested_cpus: num,
      requested_memory_gb: num,
      pct_cpu: num,
      pct_mem: num,
      peak_rss_gb: num,
      read_gb: num,
      write_gb: num,
    }),
  ),
});

export const ProcessTimeline = z.looseObject({
  generated_at_utc: iso,
  window_days: windowDays,
  bucket: z.string(),
  rows: z.array(
    z.looseObject({ bucket_start: iso, total: int, success: int, failed: int, failure_pct: z.number() }),
  ),
});

export const CohortFailures = z.looseObject({
  collection_id: z.string(),
  process: z.string(),
  total: int.describe("Matching rows before pagination, whatever the page"),
  limit: int,
  offset: int,
  rows: z.array(
    z.looseObject({
      telemetry_id: int,
      sample_id: z.string().nullable(),
      run_name: z.string(),
      utc_time: iso,
      task_name: z.string().nullable(),
      task_hash: z.string().nullable(),
      status: z.string(),
      exit_code: z.string().nullable(),
      attempt: int,
    }),
  ),
});

// ---------------------------------------------------------------- bulk, submissions, dead letters (#445)

export const BulkSampleRow = RegisterSampleRequest.extend({
  sample_id: z.string().min(1),
  ncbi_accession: z.string().min(1).refine((v) => normalizeRuns(v) !== "", "no accessions given"),
});

export const SubmissionRequest = z.object({
  accession: z.string().describe("Study or BioProject accession (PRJ…, SRP…, ERP…, DRP…)"),
  method: z.literal("ena_accession").default("ena_accession"),
  dry_run: z.boolean().default(false).describe("Preview only: counts, no writes, empty submission_id"),
});

/** Strict: `{}` requeues everything, so a misspelled filter must not be dropped. */
export const RequeueDeadLetterRequest = z.strictObject({
  workflow_pk: Int4.nullish(),
  collection: z.string().nullish(),
  job_ids: z.array(Int4).nullish(),
});

export const RerunCompletedRequest = z.strictObject({ job_ids: z.array(Int4).min(1) });

export const BulkRegistered = z.object({
  received: z.number().int(),
  samples_inserted: z.number().int(),
  samples_updated: z.number().int(),
  collections_created: z.number().int(),
  memberships_added: z.number().int(),
  readset_runs_added: z.number().int(),
});

export const SubmissionReceipt = z.looseObject({
  submission_id: z.string().describe("32 hex characters; empty on a dry run"),
  collection_id: z.string(),
  source: z.string(),
  type: z.string(),
  status: z.enum(["succeeded", "dry_run"]),
  samples_found: z.number().int(),
  samples_added: z.number().int(),
  samples_existing: z.number().int(),
  library_composition: z.record(z.string(), z.record(z.string(), z.number().int())).nullable(),
  warnings: z.array(z.string()),
  estimate: z
    .looseObject({
      samples: z.number().int(),
      gbp: z.number(),
      median_gbp: z.number(),
      core_h: z.number().int(),
      anvil_su: z.number().int(),
      peak_scratch_gb_per_sample: z.number(),
    })
    .nullable(),
});

export const Submission = z.looseObject({
  submission_id: z.string(),
  method: z.string(),
  accession: z.string().nullable(),
  collection_id: z.string().nullable(),
  source: z.string().nullable(),
  type: z.string().nullable(),
  submitted_by: z.string(),
  status: z.enum(["succeeded", "failed"]),
  samples_found: z.number().int().nullable(),
  samples_added: z.number().int().nullable(),
  samples_existing: z.number().int().nullable(),
  error: z.string().nullable(),
  metadata_: z.record(z.string(), z.unknown()).nullable(),
  created_at: iso,
  source_snapshot_source_id: z.string().nullable().describe("Metadata source snapshot this came from; the three source_snapshot_* are all set or all null"),
  source_snapshot_asset_id: z.string().nullable(),
  source_snapshot_version: z.string().nullable(),
});

export const DeadLetterItem = z.looseObject({
  id: z.number().int(),
  job_id: z.number().int(),
  workflow_pk: z.number().int(),
  workflow_id: z.string(),
  workflow_version: z.string(),
  sample_id: z.string(),
  readset_id: z.string().nullable(),
  collections: z.array(z.string()),
  run_name: z.string().nullable(),
  reason: z.string(),
  created_at: iso,
  resolved_at: isoNull,
  job_status: JobStatus,
  retry_count: z.number().int(),
});

export const DeadLetterList = z.object({
  items: z.array(DeadLetterItem),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const RequeuedDeadLetter = z.object({ requeued: z.number().int() });
export const RerunCompleted = z.object({ requeued: z.array(z.number().int()) });

export const OpenBreakerRequest = z.strictObject({ reason: z.string().nullish() });
/** Worker only, so not in contract/schemas.py: the Python service has no breaker (#560). */
export const Breaker = z.looseObject({
  cluster: z.string(),
  state: z.enum(["closed", "open", "held"]).describe("open: failed launches, probed until one launches; held: opened by an admin, who must close it"),
  failed_launches: z.number().int().describe("Failed launches in a row"),
  wait_seconds: z.number().int().nullable().describe("Current wait before a probe; doubles each time a probe doesn't launch"),
  opened_at: isoNull.describe("When it last opened, also after it has closed"),
  probe_at: isoNull.describe("When the next one-sample probe may be claimed"),
  probe_run: z.string().nullable().describe("The probe in flight"),
  reason: z.string().nullable().describe("Why it last opened"),
  updated_at: iso,
});
