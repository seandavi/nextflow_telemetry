# Spec #443: port the Worker's storage from Durable Objects to Postgres; events write directly

Issue: [#443](https://github.com/seandavi/nextflow_telemetry/issues/443). Parent:
[#381](https://github.com/seandavi/nextflow_telemetry/issues/381), plan of 2026-11-30. The
control plane stays in the Worker, on Hyperdrive and PlanetScale. Governing decision:
[ADR-0014](../adr/0014-control-plane-on-workers-hyperdrive-planetscale.md), which amends 0013.
Also: 0007 (readset identity), 0010 (registrations are bundles), 0012 (source values stay in
the lake; nothing here touches them). Data model: the "Data model spec (agreed 2026-11-30)"
comment on #442, built as the `planetscale` Alembic baseline `7f3c2a10` (#442, merged in
`fb84a98`). This issue is blocked only by #442, which is done. It blocks #444, #445 and #446.

**Reference implementation.** ADR-0014 §3 names the Python M3/M4 code as the reference:
`services/transitions.py`, `services/registry.py`, `services/control_reads.py` and
`services/fleet.py`. Spec #373 (`docs/specs/373-pg-migration-m3-control-endpoints-in-the.md`)
recorded where that code departs from v2 on purpose. Where this spec says "as Python", the
TypeScript does what that function does, with the same SQL semantics.

Checked while writing this spec, in throwaway files that were deleted afterwards:
- `pg@8.23.1` (installed) works in vitest-pool-workers 0.5.41 / miniflare 3.20241230 against
  a local `postgres:16-alpine` that was migrated with `alembic -n planetscale upgrade head`.
  The probe ran two clients in two concurrent transactions, `FOR UPDATE SKIP LOCKED` (3 jobs
  split 2/1), `$1::text[] is null` with a `null` parameter, `varchar[]` and `jsonb`
  parameters and results, `make_interval(secs => $1::float8)`,
  `types.setTypeParser(types.builtins.INT8, Number)` (so `count(*)` is a JS number), and
  `timestamptz` → `Date` → `JSON.stringify` → `"2026-12-01T00:38:34.625Z"`.
- `worker.fetch(req, { ...env, HYPERDRIVE: { connectionString: "postgresql://…@127.0.0.1:1/postgres" } }, ctx)`
  makes `pg` fail to connect, and `/health/db` answers 503 `{"database":"error"}`.
- Cloudflare's node-postgres guide says to create a new `Client` on each request.
  Hyperdrive pools in transaction mode: no SQL `PREPARE`/`DEALLOCATE`, no session advisory
  locks, no `LISTEN`/`NOTIFY`, and no per-session state. Statements with parameters and
  `BEGIN`/`COMMIT` are fine.
- `pg` (ESM) exports `Client`, `types` and `DatabaseError` by name.
- wrangler 3.114 reads `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>`. This spec
  doesn't use it; it sets `localConnectionString` instead.
- Port 55432 on onclappc02 is taken by another project's container (`regnext-pg`), so the
  Worker's local database here uses 55433.

## Goal

1. **Every Worker route that read or wrote `ControlDO`, `RunDO` or `SinkDO` runs SQL against
   the `7f3c2a10` schema through `HYPERDRIVE`.** The paths, methods, status codes and
   response fields stay the same, except for the departures listed below. The routes are:
   - dispatch: `/dispatch/batch` and `/dispatch/submitted`;
   - the events: `/telemetry` and `/runs/{run}/event`;
   - runs: `/runs` and `/runs/{run}`;
   - samples: `/samples` (POST and GET), `/samples/facets/collections`, `/samples/by-srr/*`,
     `/samples/by-biosample/*` and `/samples/{id}`;
   - workflows: `/workflows*`, including status, revision, job summary and jobs;
   - daemons: `/daemons*`;
   - cohorts: `/cohorts`, `/cohorts/leaderboard` and `/cohorts/{id}/summary`;
   - `/metrics/processes/running`;
   - admin: `/admin/{reconcile-jobs,reset-running,close-run,requeue-dead-letter,job-priority,reset,dispatchability,stats}`.
2. **The event routes write straight to Postgres, in one transaction per request.** They
   apply the transitions (`started`, `MARK_COMPLETE`, `completed`, and the wrapper events)
   and insert typed `task_events` rows. They keep the raw run-level `started`/`completed`
   events in `runs.started_payload`/`completed_payload`. Every event is idempotent, and a
   terminal state never flips. `/task-logs` bodies and run logs stay in R2.
3. **No fail-open.** A non-exempt write while `API_TOKEN` is unset answers 503 and writes
   nothing.
4. **Done when** (from the issue):
   - the M2 contract suite (`contract/`) passes against the staging Worker on
     `nf_telemetry_staging`, with the timer tier skipped until #444;
   - the `cf/test` lifecycle tests, ported to the SQL backend, pass locally and in CI.

## Non-goals

- **No deadline sweep and no Cron Trigger (#444).** The transitions here set and clear
  `claim_expires_at`, `submit_deadline` and `liveness_deadline` exactly as Python does. Until
  #444 lands, nothing expires a deadline. `/admin/archive-retired` and the daily `scheduled`
  handler are removed here, and #444 brings both back on Postgres (Departure 6).
- **No `/submissions`, `/samples/bulk`, or `GET`/`POST /admin/dead-letter` (#445).** #445's
  "Drop (no callers)" list isn't acted on here. Every Worker route that exists today stays,
  because the contract suite calls most of them.
- **No historical-tier SQL (#446).** The seven `/metrics/processes/*` routes and
  `/cohorts/{id}/failures` keep proxying to `CATALOG_URL`.
- **No Alembic migration and no Python service change.** The `7f3c2a10` baseline has every
  table and index this needs (Design §1). `control_db.py`, `db.py`, the `pg_main` chain,
  `v2_import`, `nf-etl`, `nf-meta` and `nf-client` don't change.
- **No Durable Object deletion (M10, #380).** `ControlDO`, `RunDO` and `SinkDO` stay exported
  and bound. Deleting a class needs a `deleted_classes` migration, which destroys its data,
  and that waits until after cutover. `POST /admin/export` keeps reading `ControlDO` and
  `SinkDO` (Departure 7).
- **No deploy by the implement stage.** That covers the staging Worker, the production
  Worker and any `wrangler` command that writes. See "Rollout".
- **No `compatibility_date` bump, no wrangler upgrade, no placement hint.** Smart Placement is
  M7's call (#377), once there's latency data.

### Departures from the issue and the design record

1. **Python's deliberate fixes to v2 come along** (spec #373, departures 3, 4, 5, 12 and 13,
   plus `fleet.py`). These are behavior changes to the Worker:
   - **Claim order.** The batch's workflow version comes from the pending job with the
     highest `priority`, then the oldest `created_at`, then the lowest `id`, across the
     requested workflows. v2 broke priority ties by `workflow_id`, then `workflow_version`.
   - **Dead letters.**
     - Dead-lettering a job that was requeued earlier resets its `dead_letter` row.
     - `requeue-dead-letter` moves a job back to `pending` only if it is still `failed`.
     - `reset-running` resolves the dead letters of the failed jobs it resets.
     - Retiring a version deletes the dead letters of the pending jobs it deletes.
   - **Started while claimed.** A weblog `started` on a `claimed` run replaces the claim
     deadline with the submit backstop.
   - **Readset conflict.** `POST /samples` answers 409 when one of its runs already belongs
     to another readset (the `readset_runs` primary key).
   - **`GET /samples/by-srr/{srr}` reads `readset_runs`.** A sample whose run list holds a
     non-run entry has no readset, so it isn't found there.
   - **Daemon heartbeats.**
     - `hostname` is required, and `status` must be `idle`, `running` or `stopped`.
       Anything else is a 422.
     - `started_at` resets after a stop or a gap of more than 2 minutes.
     - `is_active` also requires `status <> 'stopped'`.
     - `GET /daemons` prunes rows unseen for 7 days.
   - **No R2 run ledger.** Nothing reads `ledger/`.
   - **`GET /admin/stats` has no `storage` field.** That was Durable Object bytes. The
     contract's `Stats` already treats it as optional.
2. **Per-run task outcomes are derived from `task_events`.** `run_task_counts` and
   `run_failed_tasks` don't exist in the baseline (#442 data model, "Dropped").
   - `task_status_counts` and `failed_tasks` now count each `(run_name, task_id, event)` once.
     v2 counted duplicates.
   - A trace without `task_id` isn't stored and isn't counted. Its transition, such as
     `MARK_COMPLETE`, still applies. Nextflow always sends `task_id`.
   - The contract's `test_task_counts_and_failed_tasks` sends traces without `task_id`, so its
     two traces gain `"task_id": 1` and `"task_id": 2` (Design §8). The Python backend
     ignores the field, so the `pg-local` CI job still passes.
3. **`task_events` rows are written for any non-empty `run_name`,** whether or not the run
   exists. That matches the R2 archive the #446 backfill loads, and the table has no FK to
   `runs`. Python's `record_task` skipped unknown runs only because of its FKs.
4. **`/metrics/processes/running` reads `task_events` of the runs with `status = 'running'`.**
   v2 differenced SinkDO's cumulative counters, which leaked phantom tasks forever. The
   response shape doesn't change.
5. **Events received while Postgres is unreachable are lost.** That's ADR-0014's
   consequence. The routes answer 500, and reporters don't retry.
6. **`POST /admin/archive-retired` and the `scheduled` handler (with its `triggers.crons`)
   are removed until #444.** Both read and write `ControlDO`, which no longer gets writes.
   The route has no callers outside `cf/`, and #444 restores both on Postgres.
7. **`POST /admin/export` stays on `ControlDO`/`SinkDO`, unchanged.** It's the M8 migration
   source for `v2_import`. Keeping it lets the cutover (#378) export the frozen Durable
   Objects after the new Worker is deployed. M10 deletes it with the classes.
   For that to hold, `RunDO` is frozen in this change: its alarm only clears its own storage,
   and `arm`/`heartbeat`/`finalize` are gone. The ADR-0013 `alarm()` called `ControlDO`, and
   with nothing pushing the liveness alarms out, every running run in the frozen state would
   have been closed as failed about `LIVENESS_MINUTES` after deploy, and the export would
   have loaded those closures.
8. **`MODE` and sink-only mode are removed.** ADR-0014 §2 reverses 0013's edge sink, and
   SinkDO gets no writes now. `/admin/reset` no longer touches any Durable Object.
9. **The fail-closed answer is 503** `{"detail": "API_TOKEN is not configured; writes are refused"}`.
   It's 503 rather than 401 because no token could succeed: it's a server misconfiguration.

## Design

### 1. Schema used (no migration)

All tables are from `7f3c2a10`:
- the registry: `samples`, `readset_runs`, `collections` and `collection_samples`;
- dispatch: `workflows`, `jobs`, `runs` and `dead_letter`;
- `daemons` and `task_events`.

The indexes each query relies on:
- the claim take uses `ix_jobs_pending_claim (workflow_pk, priority DESC, created_at, id) WHERE status = 'pending'`;
- job summary uses `ix_jobs_workflow_pk_status`, and every run-scoped job query uses
  `ix_jobs_run_name`;
- the run-scoped `task_events` reads use `pk_task_events (run_name, task_id, event)`;
- by-SRR uses the primary key of `readset_runs`.

These tables aren't touched here: `studies`, `study_aliases`, `curation_decisions`,
`submissions` and `deadline_sweep`. #444 uses `deadline_sweep`, and #445 uses
`submissions`.

All stored timestamps come from SQL `now()`, the transaction start time. Nothing passes
Worker clock values into timestamp columns, except `task_events.utc_time`, which is the
event's own time.

### 2. Files

| File | Change |
|---|---|
| `cf/src/db.ts` | **new**: connection, transaction, and value coercion for Postgres |
| `cf/src/control-store.ts` | **new**: `ControlStore`, the only code that writes job and run status |
| `cf/src/index.ts` | routes call `ControlStore`; per-request client middleware; auth fails closed; `MODE`, `sinkOnly`, `runDo` calls, `/admin/archive-retired` and `scheduled` removed |
| `cf/src/types.ts` | drop `MODE` and the `runDo` helper; keep `control` and `sink` (used by `/admin/export`) |
| `cf/src/schemas.ts` | `Stats` loses `storage`; `DaemonHeartbeatRequest` requires `hostname` and enumerates `status`; describe strings that name `job_counts`/`run_task_counts`/SinkDO are corrected |
| `cf/src/readset.ts` | export `normalizeRuns` (moved from `control-do.ts`'s private `normalizeSrrs`) |
| `cf/src/control-do.ts` | imports `normalizeRuns` from `./readset` and `classifyRun` from `./control-store`; no other change |
| `cf/src/run-do.ts` | frozen: only `alarm()`, which clears the DO's own storage and never calls `ControlDO` (Departure 7) |
| `cf/package.json` | `deploy` targets `--env staging`; `deploy:production` refuses until M8 |
| `cf/docs/diagrams.md` | "Historical" banner (ADR-0013 design) |
| `cf/wrangler.jsonc` | `localConnectionString` → `…@127.0.0.1:55433/nf_telemetry`; remove `MODE` (top level and `env.staging`) and `triggers`; comments updated |
| `cf/vitest.config.ts` | Hyperdrive → `nf_cf_test` on 55433 (overridable); `API_TOKEN` binding |
| `cf/test/support.ts` | **new**: shared test helpers |
| `cf/test/events.test.ts` | **new**: idempotency, out-of-order events, `task_events` and payloads |
| `cf/test/lifecycle.test.ts`, `job-priority.test.ts`, `requeue-many.test.ts`, `export.test.ts`, `health-db.test.ts` | ported (§7) |
| `cf/test/sink-only.test.ts` | **deleted** |
| `justfile` | new `worker-db`; `v2-local` depends on it |
| `.github/workflows/contract.yml` | `v2-local` job gets a Postgres service, runs `npm test`, and skips the timer tier |
| `contract/test_lifecycle.py` | `task_id` on the two traces of `test_task_counts_and_failed_tasks` |
| `cf/README.md` | storage, dev loop, endpoint status (§9) |

### 3. `cf/src/db.ts`

```ts
import { Client, types } from "pg";
import type { Env } from "./types";

// count(*) and sum() come back as int8 strings; every count here fits in a double.
types.setTypeParser(types.builtins.INT8, (v: string) => Number(v));

/** One client per request (Cloudflare's Hyperdrive guidance); Hyperdrive owns the pool. */
export async function connect(env: Pick<Env, "HYPERDRIVE">): Promise<Client>;

/** BEGIN … COMMIT on `db`; ROLLBACK (errors swallowed) and rethrow on failure. */
export async function tx<T>(db: Client, fn: () => Promise<T>): Promise<T>;

/** Strings, and numbers (not booleans) as text, with NUL removed (Postgres text rejects it); else null. Python `_str`. */
export function pgText(v: unknown): string | null;
/** Finite numbers (not booleans, not strings) truncated toward zero, inside int4; else null. Python `_int`. */
export function pgInt(v: unknown): number | null;
/** Finite numbers, and non-empty numeric strings, as numbers; else null (event_archive's try_cast). */
export function pgFloat(v: unknown): number | null;
/** A string or number that `new Date()` parses, as `toISOString()`; else null. */
export function pgTime(v: unknown): string | null;
/** JSON text for a `$n::jsonb` parameter, with NUL removed from every string value (jsonb rejects \u0000). */
export function pgJson(v: unknown): string;   // JSON.stringify(v ?? null, (_k, x) => typeof x === "string" ? x.replaceAll("\x00", "") : x)
```

Rules for every query in `cf/src`:
- Parameters are positional (`$1`), with values passed to `client.query(text, values)`.
- Never pass `name` (no named prepared statements), and never send `PREPARE`, `SET`,
  advisory-lock, `LISTEN` or temp-table statements.
- `jsonb` parameters are always `pgJson(...)` strings with an explicit `$n::jsonb` cast. `pg`
  would turn a JS array into a Postgres array literal.
- Array parameters always get an explicit cast: `$n::text[]`, `$n::int[]` or
  `$n::varchar[]`.
- Numeric results never use `numeric`. Percentages are computed in JS with `round2`.

### 4. `cf/src/control-store.ts`

```ts
export interface DeadlinePolicy { claimTtlSeconds: number; submitBackstopSeconds: number; livenessSeconds: number }
/** CLAIM_TTL_MINUTES×60 (default 5), SUBMIT_BACKSTOP_HOURS×3600 (default 48), LIVENESS_MINUTES×60 (default 10). */
export function deadlinePolicy(env: Env): DeadlinePolicy;

export class ReadsetConflict extends Error { constructor(readonly runs: string[]) }

export type Row = Record<string, any>;
export function classifyRun(row: Row, now?: number): string;   // moved from control-do.ts; times via new Date(v).getTime()
export function withActivity(row: Row, now?: number): Row;     // Python fleet.with_activity

export class ControlStore {
  constructor(private readonly db: Client, private readonly policy: DeadlinePolicy);
  // ...methods below
}
```

Each public method that writes with more than one statement owns its transaction (`tx`).
Private helpers run inside their caller's transaction. Multi-statement reads don't open one.
Constants:
`RUN_TERMINAL = ['completed','failed','expired']`,
`JOB_INFLIGHT = ['claimed','submitted','running']`,
`SWEEP_REASON_DEFAULT = "run completed without MARK_COMPLETE"`,
`RUN_FAILED_TASKS_MAX = 200`, `DAEMON_ACTIVE_SECONDS = 120`, `DAEMON_PRUNE_DAYS = 7`,
`RUN_STALE_MS = 15 * 60_000`, and the three `RUN_COLUMNS`, `SAMPLE_COLUMNS` and
`COLLECTIONS_OF` SQL fragments below.

- `RUN_COLUMNS`: `run_name, run_id, workflow_id, workflow_version, workflow_pk, revision,
  status, executor_job_id, claimed_at, submitted_at, started_at, completed_at,
  last_heartbeat_at, wait_seconds, wrapper_exit_code, last_known_slurm_state, slurm_reason,
  nextflow_log_uploaded_at`. These are v2's columns. Responses never include the payloads
  or the deadline columns.
- `COLLECTIONS_OF(x)`:
  `coalesce((select array_agg(cs.collection_id order by cs.collection_id) from collection_samples cs where cs.sample_id = x), '{}')`.
- `SAMPLE_COLUMNS`: `s.id, s.sample_id, s.readset_id, s.ncbi_accession, s.biosample_id,
  s.metadata, COLLECTIONS_OF(s.sample_id) as collections, s.created_at, s.updated_at`.

#### Samples and workflows (Python `registry.py`)

| Method | SQL / behavior |
|---|---|
| `registerSample(req: { sample_id: string; ncbi_accession: string; biosample_id?: string \| null; metadata?: Record<string, unknown> \| null; collection?: string \| null }): Promise<Row>` | `acc = normalizeRuns(req.ncbi_accession)`, `rs = await readsetIdForRuns(acc)`, then one `tx`: (1) if `rs`: `select run_accession from readset_runs where run_accession = any($1::text[]) and readset_id <> $2 order by run_accession limit 20`; any row → throw `ReadsetConflict`. (2) `insert into samples (sample_id, readset_id, ncbi_accession, biosample_id, metadata) values ($1,$2,$3,$4,$5::jsonb) on conflict (sample_id) do update set readset_id = excluded.readset_id, ncbi_accession = excluded.ncbi_accession, biosample_id = excluded.biosample_id, metadata = excluded.metadata, updated_at = now()`, with metadata `pgJson(req.metadata ?? {})`. (3) If `collection`: `insert into collections (collection_id, source) values ($1,$2) on conflict (collection_id) do update set updated_at = now()`, where source is `bioproject` for `PRJ…`, `sra_study` for `^[DES]RP\d+$`, else `manual`; then `insert into collection_samples (collection_id, sample_id) values ($1,$2) on conflict do nothing`. (4) If `rs`: `insert into readset_runs (run_accession, readset_id) select unnest($1::text[]), $2 on conflict do nothing`. Returns `getSample(req.sample_id)`. |
| `getSample(id)` | `select SAMPLE_COLUMNS from samples s where s.{readset_id if id starts "RS." else sample_id} = $1 order by s.id limit 1` |
| `getSampleByRun(run)` | `… from samples s join readset_runs r on r.readset_id = s.readset_id where r.run_accession = $1 order by s.id limit 1` |
| `getSamplesByBiosample(id)` | `… where s.biosample_id = $1 order by s.created_at desc` |
| `listSamples({limit, offset, search, collection})` | Python `list_samples`. The `collection` filter joins `collection_samples`; `search` is `s.sample_id ilike $n or s.readset_id ilike $n` with `%search%`; `order by s.id`. Returns `{items, total}`. |
| `collectionFacets()` | `{total: count(samples), collections: select collection_id as collection, count(*) as count … group by 1 order by count desc, collection_id}` |
| `registerWorkflow(req)` → `{workflow, conflict}` | `tx`. Select the existing `(workflow_id, version)`. If it exists and `canonicalJson(existing.params) !== canonicalJson(req.params ?? {})` (`canonicalJson` from `readset.ts`), return it with `conflict: true` and write nothing. Otherwise: `insert into workflows (workflow_id, version, repository_url, revision, manifest_version, max_retries, description, params, collections, status, sample_key) values ($1..$7, $8::jsonb, $9::varchar[], 'active', 'readset_id') on conflict (workflow_id, version) do update set repository_url = excluded.repository_url, revision = excluded.revision, manifest_version = excluded.manifest_version, max_retries = excluded.max_retries, description = excluded.description, collections = case when $10::boolean then excluded.collections else workflows.collections end, updated_at = now() returning *`. `$9` is `req.collections ?? null`, and `$10` is `"collections" in req`. `max_retries` defaults to 3. |
| `listWorkflows(status)`, `getWorkflow(pk)` | `select * from workflows [where status = $1] order by workflow_id, version`, and `… where id = $1` |
| `updateWorkflowStatus(pk, status)` | `tx`: `update workflows set status = $2, updated_at = now() where id = $1 returning *`. No row → null. When `retired`: `delete from dead_letter where job_id in (select id from jobs where workflow_pk = $1 and status = 'pending')`, then `delete from jobs where workflow_pk = $1 and status = 'pending'`. |
| `updateWorkflowRevision(pk, revision)` | `update … set revision = $2, updated_at = now() where id = $1 returning *` |
| `jobSummary(pk)` | Python `job_summary`: `select status, count(*) from jobs where workflow_pk = $1 group by status`, and `dead_letter` = `count(*)` of `dead_letter join jobs` on that `workflow_pk` (resolved rows included, as before). |
| `listJobs(pk, {status, after, limit})` | Python `list_jobs`: `job_id`, `sample_key` (case on `w.sample_key`), `status`, `completed_at`, `s.sample_id`, `s.readset_id`, `s.ncbi_accession`, `COLLECTIONS_OF(j.sample_id) as collections`; `left join samples`; `j.id > $after`; `order by j.id limit $limit` |

#### Transitions (Python `transitions.py`)

| Method | SQL / behavior |
|---|---|
| `reconcileJobs(): Promise<number>` | Python `_RECONCILE_SQL`, verbatim, including `cs.collection_id = any(w.collections)`, the readset `min(id) … group by readset_id` set, and `on conflict (sample_id, workflow_pk) do nothing`. Returns `rowCount`. |
| `setJobPriority(collectionId, priority, workflowPk \| null): Promise<number \| null>` | Python `set_job_priority` |
| `claimBatch(limit, workflowIds: string[] \| null, workflowVersion: string \| null)` | `tx`. **Pick:** `select j.workflow_pk from jobs j join workflows w on w.id = j.workflow_pk where j.status = 'pending' and w.status = 'active' and ($1::text[] is null or j.workflow_id = any($1::text[])) and ($2::text is null or j.workflow_version = $2) order by j.priority desc, j.created_at, j.id limit 1 for update of j skip locked`. Pass `null` when `workflowIds` is null or empty. No row → null. **Take:** `select id, sample_id from jobs where status = 'pending' and workflow_pk = $1 order by priority desc, created_at, id limit $2 for update skip locked`. Then `select * from workflows where id = $1`. Mint `run_name = "r" + uuidv7()`. `insert into runs (run_name, workflow_id, workflow_version, workflow_pk, revision, status, claimed_at, claim_expires_at) values ($1,$2,$3,$4,$5,'claimed', now(), now() + make_interval(secs => $6::float8))`. `update jobs set status = 'claimed', run_name = $1 where id = any($2::int[])`. Read the samples with `sample_id = any($1::text[])`. Returns v2's `ClaimedBatch`, with the jobs in take order and `sample_id` set to the readset id when `sample_key = 'readset_id'`. |
| `markSubmitted(runName, executorJobId \| null): Promise<boolean>` | `tx` around the private `submit`: `update runs set status = 'submitted', submitted_at = now(), executor_job_id = $2, claim_expires_at = null, submit_deadline = case when liveness_deadline is null then now() + make_interval(secs => $3::float8) end where run_name = $1 and status = 'claimed'`. On zero rows, return false. Otherwise `update jobs set status = 'submitted' where run_name = $1 and status = 'claimed'`. |
| `applyWeblogEvent(body: Row): Promise<void>` | `tx`, Python `apply_weblog_event` plus history. `runName = pgText(body.runName ?? body.run_name) ?? ""`, and an empty name returns without SQL. `event`, `trace` (object or null), `sampleId = pgText(trace?.tag)?.split(":")[0] ?? null`. In order: **`started`**: private `markRunning(runName, pgText(body.runId ?? body.run_id))`, then `update runs set started_payload = $2::jsonb where run_name = $1`. **`process_completed` with `sampleId`, `process` ending `MARK_COMPLETE` and `status === "COMPLETED"`**: private `completeSample(runName, sampleId)`. **`process_submitted`/`process_started`/`process_completed` with a trace and `pgText(trace.task_id)` non-null**: private `insertTaskEvent` (below). **`completed`**: `update runs set completed_payload = $2::jsonb where run_name = $1`; then, if `body.metadata?.workflow?.success === false`, private `close(runName, "failed", why)` with `why` the first non-null `pgText` of `errorMessage` or `errorReport`, else `"nextflow reported success=false"`, sliced to 1000 characters. Otherwise `close(runName, "completed", null)`. Payloads are `pgJson(body)`, taken after the route's `stripZoneIds`. |
| `applyRunEvent(runName, ev: Row, opts: { nextflowLogUploaded: boolean }): Promise<void>` | `tx`. If `opts.nextflowLogUploaded`: `update runs set nextflow_log_uploaded_at = now() where run_name = $1`. Then Python `apply_run_event`. **`wrapper_started`**: `submit(runName, null)`, then `refreshLiveness`. **`heartbeat`**: `refreshLiveness`. **`pre_nextflow`**: `wait_seconds = pgInt(ev.wait_seconds)`, set when not null. **`slurm_state`**: `last_known_slurm_state = pgText(ev.state)` and `slurm_reason = pgText(ev.reason)`. **`wrapper_exited`**: `wrapper_exit_code = pgInt(ev.exit_code)`, then `close(runName, code === 0 ? "completed" : "failed", code === 0 ? null : \`wrapper exited ${code}\`)`. Any other type: no SQL. |
| `runExists(runName): Promise<boolean>` | `select 1 from runs where run_name = $1` |
| `closeRun(runName, terminal: "completed" \| "failed", reason: string \| null): Promise<{ already_closed: boolean; swept: number } \| null>` | `tx` around the private `close`, Python `close_run`: `select status from runs where run_name = $1 for update`. No row → null. If not terminal: `update runs set status = $2, completed_at = now(), slurm_reason = coalesce($3, slurm_reason), claim_expires_at = null, submit_deadline = null, liveness_deadline = null where run_name = $1`. Then `select j.id, j.retry_count, w.max_retries from jobs j join workflows w on w.id = j.workflow_pk where j.run_name = $1 and j.status in ('claimed','submitted','running') for update of j`. **Retry** (`retry_count < max_retries`): `update jobs set retry_count = retry_count + 1, status = 'pending', run_name = null, failed_at = null, failure_reason = null where id = any($1::int[])`. **Dead** (the rest, with `reason ?? SWEEP_REASON_DEFAULT`): `update jobs set retry_count = retry_count + 1, status = 'failed', failed_at = now(), failure_reason = $2 where id = any($1::int[])`, then `insert into dead_letter (job_id, run_name, sample_id, workflow_id, workflow_version, reason) select id, $2, sample_id, workflow_id, workflow_version, $3 from jobs where id = any($1::int[]) on conflict (job_id) do update set run_name = excluded.run_name, reason = excluded.reason, created_at = now(), resolved_at = null`. Returns `{already_closed, swept: inflight.length}`. |
| `requeueDeadLetter(): Promise<number>` | `tx`, Python `requeue_dead_letter` with no filters: `select id, job_id from dead_letter where resolved_at is null for update`; `update jobs set status = 'pending', retry_count = 0, run_name = null, failed_at = null, failure_reason = null where id = any($1::int[]) and status = 'failed'`; `update dead_letter set resolved_at = now() where id = any($1::int[])`. Returns the number of matched rows. |
| `resetJobsToPending(workflowPk): Promise<number>` | `tx`, Python `reset_jobs_to_pending` |

Private helpers, which run inside the caller's transaction:
- **`markRunning(runName, runId)`**: `update runs set status = 'running', run_id = $2,
  started_at = now(), claim_expires_at = null, submit_deadline = case when liveness_deadline
  is null then coalesce(submit_deadline, now() + make_interval(secs => $3::float8)) end where
  run_name = $1 and status in ('claimed','submitted')`. On one row, also
  `update jobs set status = 'running' where run_name = $1 and status in ('claimed','submitted')`.
- **`completeSample(runName, tag)`**: `update jobs set status = 'completed', completed_at =
  now() where run_name = $1 and status not in ('completed','failed') and (sample_id = $2 or
  sample_id in (select sample_id from samples where readset_id = $2))`.
- **`refreshLiveness(runName)`**: `update runs set last_heartbeat_at = now(),
  claim_expires_at = case when status in ('completed','failed','expired') then
  claim_expires_at end, submit_deadline = case when status in (…) then submit_deadline end,
  liveness_deadline = case when status in (…) then liveness_deadline else now() +
  make_interval(secs => $2::float8) end where run_name = $1`.
- **`insertTaskEvent(runName, body, trace, sampleId)`**: inserts into `task_events`, ending
  with `on conflict (run_name, task_id, event) do nothing`. The columns are filled like
  this:

  | Column | Value |
  |---|---|
  | `run_name` | `runName` |
  | `run_id` | `pgText(body.runId ?? body.run_id)` |
  | `sample_id` | `sampleId` |
  | `task_id` | `pgText(trace.task_id)` |
  | `task_hash` | `pgText(trace.hash)` |
  | `event` | the event |
  | `utc_time` | `coalesce($n::timestamptz, now())` with `pgTime(body.utcTime ?? body.timestamp)` |
  | `process` | `pgText(trace.process) ?? ""` |
  | `name` | `pgText(trace.name)` |
  | `status` | `pgText(trace.status) ?? ""` |
  | `attempt` | `pgInt(pgFloat(trace.attempt)) ?? 1` |
  | `exit_code` | `pgText(trace.exit)` |
  | `error_action` | `pgText(trace.error_action)` |
  | `realtime_ms`, `requested_cpus`, `requested_memory_bytes`, `requested_time_ms`, `pct_cpu`, `pct_mem`, `peak_rss`, `read_bytes`, `write_bytes`, `rchar`, `wchar` | `pgFloat` of `trace.realtime`, `cpus`, `memory`, `time`, `"%cpu"`, `"%mem"`, `peak_rss`, `read_bytes`, `write_bytes`, `rchar`, `wchar` (the `event_archive.py` mapping) |
  | `raw` | `pgJson(body)` with `::jsonb` |

  A duplicate is a no-op, and the transitions are idempotent on their own.

**Out-of-order and duplicate events** follow from the guards above:
- `started` only moves `claimed`/`submitted` forward;
- `close` never rewrites a terminal run, and sweeps only in-flight jobs;
- `completeSample` never touches a `completed`/`failed` job, or a job that a sweep has moved
  off the run (`run_name` cleared);
- `task_events` deduplicates on its primary key.

**Locking order** is always `runs` before `jobs` before `dead_letter`. It's the order Python
uses, and it avoids lock cycles among the event routes, claim and admin.

#### Reads, fleet and ops (Python `control_reads.py`, `fleet.py`)

| Method | SQL / behavior |
|---|---|
| `listRuns({status, workflow_id, limit, offset})` → `{total, runs}` | `select RUN_COLUMNS from runs [where …] order by claimed_at desc nulls last, run_name desc limit … offset …`. Each row gets `classification: classifyRun(row)`. |
| `getRun(runName): Promise<Row \| null>` | `RUN_COLUMNS` and `classification`, plus three more fields. `job_status_counts` from `select status, count(*) from jobs where run_name = $1 group by status`. `task_status_counts` from `select status, count(*) from task_events where run_name = $1 and event = 'process_completed' group by status`. `failed_tasks` from `select process, sample_id, exit_code, task_hash, attempt, error_action from task_events where run_name = $1 and event = 'process_completed' and status <> 'COMPLETED' order by utc_time desc, task_id desc limit 200`. The route adds the two R2 `*_log_available` flags, as now. |
| `runningProcesses()` | `active_nf_runs` = `count(*) from runs where status = 'running'`. `by_process` = the query after this table. Returns `{active_nf_runs, total_running, total_queued, by_process}`; the route adds `generated_at_utc`. |
| `listCohorts()`, `leaderboard()`, `cohortSummary(id, opts)` | Python `list_cohorts`, `_LEADERBOARD` with the JS sort, and `cohort_summary` |
| `stats()` | Python `stats`: `samples`, `workflows`, `jobs_by_status`, `jobs_by_status_active`, `runs_by_status`, `dead_letter_unresolved`. No `storage`. |
| `dispatchability()` | Python `dispatchability`: pending per active workflow; daemons with `status <> 'stopped' and last_seen_at > now() - interval '2 minutes'`. |
| `daemonHeartbeat(req): Promise<Row>` | `insert into daemons (agent_id, hostname, workflow_id, profile, nf_client_version, config_yaml, mode, batch_size, max_concurrent_runs, active_runs, status, last_seen_at, started_at) values ($1..$11, now(), now()) on conflict (agent_id) do update set` every request column, `last_seen_at = excluded.last_seen_at`, `started_at = case when daemons.status = 'stopped' or daemons.last_seen_at < now() - interval '2 minutes' then excluded.started_at else daemons.started_at end returning *`, passed through `withActivity`. Here `active_runs` is `req.active_runs ?? 0` and `status` is `req.status ?? 'idle'`. |
| `listDaemons(activeOnly)` | `tx`: `delete from daemons where last_seen_at < now() - interval '7 days'`, then `select * from daemons order by last_seen_at desc` through `withActivity`, filtered on `is_active` when asked. |
| `deleteDaemon(agentId): Promise<boolean>` | `delete … returning agent_id` |
| `reset(): Promise<Record<string, number>>` | `tx`: count, then `truncate task_events, dead_letter, jobs, runs, collection_samples, collections, readset_runs, samples, workflows, daemons` (one statement, no `RESTART IDENTITY`). Returns `{table: rowsBefore}`. |

The `by_process` query for `runningProcesses()`:

```sql
with t as (
  select te.process,
         bool_or(te.event = 'process_started')   as started,
         bool_or(te.event = 'process_completed') as completed
    from task_events te join runs r on r.run_name = te.run_name
   where r.status = 'running'
   group by te.run_name, te.task_id, te.process)
select process,
       count(*) filter (where started and not completed)     as running,
       count(*) filter (where not started and not completed) as queued
  from t group by process
 having count(*) filter (where not completed) > 0
 order by process
```

`withActivity(row, now)`:
- `is_active = row.status !== "stopped" && now - lastSeen < 120 s`;
- `status` reads `"stale"` when the daemon isn't active and isn't `stopped`.

### 5. `cf/src/index.ts`

**Client lifecycle.** The router type becomes `Hono<AppEnv>` with
`type AppEnv = { Bindings: Env; Variables: { pg?: Promise<Client> } }`. Two helpers:

```ts
/** The request's pg client, connected on first use. */
function db(c: Context<AppEnv>): Promise<Client>;          // memoized in c.var.pg via connect(c.env)
async function store(c: Context<AppEnv>): Promise<ControlStore>;  // new ControlStore(await db(c), deadlinePolicy(c.env))
```

`api.use("*", …)` runs `await next()` in a `try`. Its `finally` calls
`c.executionCtx.waitUntil(p.then((cl) => cl.end()).catch(() => {}))`, but only when
`c.get("pg")` was set. Routes that don't need the database (task logs, the historical
proxy, OpenAPI, `/health`) never connect. `/health/db` uses `db(c)` in place of its own
`Client`, and keeps its body and status codes.

**Routes.** Every `control(c.env).x(...)` call becomes `(await store(c)).x(...)`, with the
same argument and response mapping. Changes:
- **`/dispatch/batch`**: drop `runDo(...).arm`. Pass `workflowIds?.length ? workflowIds : null`.
- **`/dispatch/submitted`**: drop `runDo(...).arm`.
- **`/telemetry`**:
  1. `stripZoneIds(body?.metadata)`;
  2. `await (await store(c)).applyWeblogEvent(body)`;
  3. `return c.json(body)`.

  No SinkDO write, no `runDo`, and no `sinkOnly` branch.
- **`/runs/:run_name/event`**:
  - Validation, its order and the 422/404/413 answers are unchanged.
  - The 404 orphan check uses `runExists`.
  - The R2 puts are unchanged.
  - Then one `applyRunEvent(runName, ev, { nextflowLogUploaded: logUploaded })`.
  - No SinkDO write and no `runDo`.
  - The 201 body is unchanged.
- **`/runs/:run_name`**: `getRun` plus the R2 flags, as now.
- **`/samples` POST**: catch `ReadsetConflict` and answer 409
  `{"detail": "runs already belong to another readset: <runs joined by ', '>"}`.
- **`/workflows/:pk/jobs`**: `getWorkflow` and then `listJobs`, on one store.
- **`/daemons/heartbeat`**: `S.DaemonHeartbeatRequest.safeParse`. On failure, 422
  `{"detail": "agent_id and hostname are required; status is idle, running or stopped"}`.
- **`/metrics/processes/running`**: `{ generated_at_utc, ...(await store(c)).runningProcesses() }`.
- **`/admin/close-run`**: `closeRun(runName, "completed", null)`. Its response is unchanged,
  and there's no `runDo().finalize`.
- **`/admin/reset`**:
  - `resetAllowed` is unchanged.
  - Then `cleared = await store.reset()`, and the existing R2 prefix deletion.
  - Response: `{ cleared, r2_objects_deleted }`.
  - No Durable Object calls.
- **Removed:**
  - `/admin/archive-retired`;
  - the `scheduled` export (the default export becomes `{ fetch: app.fetch } satisfies ExportedHandler<Env>`);
  - `sinkOnly`, and the `SinkDO`/`TelemetryEnvelope` import that only it and `/telemetry`
    used. `SinkDO` is still imported for the class re-export and for `/admin/export`.
- **Unchanged:** `/admin/export` and the deprecated no-ops (`/dispatch/requeue-expired`,
  `/admin/expire-stale-runs`, `/admin/heartbeat-watchdog`). So are `/task-logs`, the
  historical tier, `/openapi.json`, `/docs` and `/health`.
- **The file header comment** says the routes run SQL against Postgres through Hyperdrive
  (ADR-0014), not Durable Objects.

**Auth middleware:**

```ts
app.use("*", async (c, next) => {
  if (authExempt(c.req.method, new URL(c.req.url).pathname)) return next();
  const token = c.env.API_TOKEN;
  if (!token) return c.json({ detail: "API_TOKEN is not configured; writes are refused" }, 503);
  …existing bearer check (401)…
});
```

`authExempt` doesn't change.

### 6. Config

**`cf/wrangler.jsonc`:**
- `hyperdrive[0].localConnectionString` becomes
  `"postgresql://postgres:postgres@127.0.0.1:55433/nf_telemetry"`. Its comment says that's
  `just worker-db`'s database.
- Delete `MODE` from `vars` and from `env.staging.vars`, and delete the top-level `triggers`
  block. #444 adds its crons.
- The `compatibility_flags` comment becomes: "`nodejs_compat`: `pg` and
  vitest-pool-workers need it".
- The `ALLOW_RESET` comment becomes: "truncates the control tables and the R2 prefixes".
- No other change. The Durable Object bindings and `migrations` stay.

**`cf/vitest.config.ts`:**
```ts
miniflare: {
  bindings: { ALLOW_RESET: "true", API_TOKEN: "test-token" },
  // just worker-db; CI points this at its service container the same way.
  hyperdrives: { HYPERDRIVE: process.env.CF_TEST_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:55433/nf_cf_test" },
},
```

`types.ts`:
- `Env` drops `MODE`;
- the `runDo` helper is deleted;
- the `HYPERDRIVE` doc comment stays.

No new env vars or secrets. Staging already has `API_TOKEN` (#442). Production keeps its
token, and with this change it must be set, or every write answers 503.

**`justfile`:**
```make
# Postgres for the Worker (#443): nf_telemetry (wrangler dev) and nf_cf_test (cf vitest),
# both at the planetscale head, on 127.0.0.1:55433. Recreated on every run.
worker-db:
	docker rm -f nf-worker-pg >/dev/null 2>&1 || true
	docker run -d --rm --name nf-worker-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55433:5432 postgres:16-alpine
	until docker exec nf-worker-pg pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do sleep 1; done
	for db in nf_telemetry nf_cf_test; do \
	  docker exec nf-worker-pg createdb -U postgres $db && \
	  SQLALCHEMY_URI=postgresql://postgres:postgres@127.0.0.1:55433/$db uv run alembic -n planetscale upgrade head; \
	done
```

- `v2-local` gets `worker-db` as a dependency (`v2-local: worker-db`), and its comment says
  the timer tier waits for #444.
- The `contract` recipe doesn't change. Run it as `just contract http://127.0.0.1:8787 contract-token ""` against
  v2-local until #444.

### 7. Tests (`cf/test`)

**`support.ts`** (new):
- `TOKEN = "test-token"`;
- `call(method, path, body?)`, which sends JSON with `authorization: Bearer ${TOKEN}`, and
  `post`, `put`, `patch` and `get` on top of it;
- `weblog(runName, event, extra)` and `runEvent(runName, ev, files?)`, which are
  unauthenticated, as the reporters are;
- `resetDb()`, which is `POST /api/admin/reset`;
- `sql<T>(text, values?)`, which opens a `pg` `Client` on `env.HYPERDRIVE.connectionString`,
  runs one query and ends it.

Every test file that writes calls `resetDb()` in `beforeAll`.

**`lifecycle.test.ts`**: ported onto `support.ts`. Remove the `job_counts` `afterEach`. Per
`describe`:
- **Kept as is** (same assertions), except where noted:
  - `catalog`, `happy path`, `wire compatibility`, `responses match the published
    contract`, `production hardening`, `workflow gate`, `run classification`;
  - `failed runs`: the task-count test's traces get distinct `task_id`s;
  - `registrations are bundles`: minus the DO-migration test;
  - `readset ids`: minus "backfills readset ids…" (DO migration).
- **`timers replace sweepers` becomes `deadline columns`.** Expiry moves to #444. Each step
  reads `runs` with `sql`:
  - a claim sets only `claim_expires_at`, within ±5 s of `now() + CLAIM_TTL`;
  - `submitted` sets only `submit_deadline`;
  - a `heartbeat` sets only `liveness_deadline`;
  - `completed` clears all three.
- **`retired-version archival`** is removed; it moves to #444 with the route.
- **`auth exemptions`**: add a test that calls `worker.fetch` with `{ ...env, API_TOKEN: undefined }`.
  `POST /api/admin/reconcile-jobs` and `PUT /api/daemons/heartbeat` must answer 503 with the
  detail above. `/telemetry` and `/runs/x/event` must answer something other than 503.
- **`reset`**:
  - The probe sends a claimed, started run's `process_started` with a `task_id`.
  - It asserts the `stats` and `running` emptiness as now, and `cleared.task_events > 0`.
  - The R2 check covers `task-logs/` and `nextflow-logs/` (`ledger/` and `telemetry/` are
    no longer written).
- **`reconcile at scale`**:
  - Seeds 6,000 samples and memberships with `sql` (`generate_series`), and the same three
    workflows (`collections` as `varchar[]`).
  - `POST /api/admin/reconcile-jobs` takes less than 5,000 ms, and its count equals
    `scoped + N`.
  - A second call returns 0. The per-workflow counts are as before.

**`events.test.ts`** (new; the issue's idempotency and ordering requirements):
- a duplicate `process_completed` (same `task_id`) leaves one `task_events` row and
  `task_status_counts` of 1;
- a retry (new `task_id`, `attempt: 2`) adds a row;
- the typed columns hold the trace values:
  - `realtime` → `realtime_ms`;
  - `"%cpu"` → `pct_cpu`;
  - `exit: 137` → `exit_code` `"137"`;
  - `raw` equals the posted body;
- a trace with no `task_id` stores nothing, and a `MARK_COMPLETE` trace with no `task_id`
  still completes its job;
- `started` sets `started_payload`, and `completed` sets `completed_payload`;
- a `completed` before `started` closes the run, and the late `started` leaves it `completed`
  with no `started_at`;
- a duplicate `completed` returns 200, leaves `status`/`completed_at` unchanged and sweeps
  nothing;
- `wrapper_exited 1` after a `completed` keeps the run `completed` (a terminal state never
  flips);
- a NUL byte in a trace string or in the metadata is stored without the NUL (no 500);
- `/metrics/processes/running` counts a task that is started and not completed as running,
  and one that is only submitted as queued. A task of a run that isn't `running` isn't
  counted.

**`job-priority.test.ts`**: ported to HTTP plus `sql` seeding (`update jobs set priority`/`created_at`):
- "claims a priority-0 job ahead of a priority -1 job created earlier": unchanged;
- "picks the version whose best pending job has the highest priority": unchanged;
- "breaks equal-priority ties by workflow id" becomes "breaks equal-priority ties by oldest
  `created_at` across workflows" (Departure 1);
- the `/admin/job-priority` tests stay;
- "adds jobs.priority to a jobs table created before it" (DO migration) is removed.

**`requeue-many.test.ts`**: seed 150 failed jobs with unresolved dead letters through `sql`.
`POST /api/admin/requeue-dead-letter` returns `{requeued: 150}`, and all 150 jobs are
`pending`.

**`export.test.ts`**: seed `ControlDO` with `runInDurableObject(controlStub(), (i) => …)`,
calling its own methods (`registerWorkflow`, `registerSample`, `reconcileJobs`,
`claimBatch`, `markSubmitted`, `markRunning`, `recordTask`, `daemonHeartbeat`). Don't use
HTTP for this, because the routes now write Postgres. Drop the `/admin/reset` call. The
assertions don't change. `authExempt`'s check sends the bearer.

**`health-db.test.ts`**:
- `/health/db` and `/api/health/db` return 200
  `{"database":"ok","alembic_revision":"7f3c2a10"}`;
- the 503 path calls `worker.fetch` with
  `HYPERDRIVE: { connectionString: "postgresql://postgres:postgres@127.0.0.1:1/postgres" }`
  and expects `{"database":"error"}` (verified, see the top);
- `/api/health` doesn't change.

**`openapi.test.ts`, `readset.test.ts`, `serialized.test.ts`, `historical-tier.test.ts`:**
no change, apart from the auth header if a test writes. `sink-only.test.ts` is deleted.

### 8. Contract suite and CI

**`contract/test_lifecycle.py::test_task_counts_and_failed_tasks`:** the FAILED trace gets
`"task_id": 1`, and the COMPLETED trace gets `"task_id": 2`. Nothing else in `contract/`
changes.

**`.github/workflows/contract.yml`, job `v2-local`:**
- Add `services.postgres`, the same as `pg-local`'s service but with `ports: ["55433:5432"]`.
- Before "Start local v2", add one step:
  ```bash
  for db in nf_telemetry nf_cf_test; do
    docker exec ${{ job.services.postgres.id }} createdb -U postgres $db
    SQLALCHEMY_URI=postgresql://postgres:postgres@127.0.0.1:55433/$db uv run alembic -n planetscale upgrade head
  done
  ```
- Then `npm test` in `cf`.
- In the contract step, remove `CONTRACT_FAST_CLOCK_SECONDS`, so the timer tier skips. Add
  the comment `# #444 restores CONTRACT_FAST_CLOCK_SECONDS once the cron sweep exists`.
- The `pg-local` job doesn't change.

### 9. Docs (`cf/README.md`)

- **Diagram and intro:** the Worker runs SQL on PlanetScale Postgres through Hyperdrive
  (ADR-0014). The Durable Objects are frozen until M10. R2 holds `nextflow-logs/`,
  `task-logs/` and `exports/`.
- **Commands / dev loop:**
  - `just worker-db`, then `cd cf && npm test`;
  - `just v2-local`;
  - `just contract http://127.0.0.1:8787 contract-token ""` until #444;
  - staging deploys use `npm run deploy` (`wrangler deploy --env staging`); `npm run
    deploy:production` refuses until M8; `fb84a98` is the production hotfix base;
  - `cf/docs/diagrams.md` gets a "Historical" banner, as the README's Durable Object section did.
- **Endpoint status:**
  - `/metrics/processes/running` reads `task_events`;
  - `/admin/archive-retired` returns with #444;
  - writes answer 503 while `API_TOKEN` is unset.
- **Delete "Sink-only mode (M5/M8)".** In "Export for the Postgres migration (M6)", say the
  export reads the frozen Durable Objects.
- **The `storage.pct_of_limit` sentence goes.**

### Callers

No caller's code changes. Here's what changes for each:
- **`nf-client`:**
  - same paths and bodies;
  - a readset conflict is now 409, which Python's backend already answers;
  - heartbeats already send `hostname` and a valid `status`.
- **Run wrapper and weblog reporter:** same paths. Responses don't change.
- **`etl/`** (`/workflows/{pk}/jobs`): same shape.
- **The frontend** never reads `storage`.
- **`health_report.py`**: reads `/admin/stats` (no `storage`) and `/runs`, with the same
  shapes.
- **Contract suite:** the one test edit in §8.

## Acceptance criteria

- [ ] `grep -nE "control\(c\.env\)|runDo\(|sink\(c\.env\)\.write|sinkOnly|MODE" cf/src/index.ts`
      finds only the `/admin/export` route's `control`/`sink` calls.
- [ ] No source under `cf/src` contains `PREPARE`, `pg_advisory_lock`, `LISTEN`, or a `name:`
      key on a `query` config.
- [ ] With `API_TOKEN` unset, a non-exempt write answers 503 and nothing is written. GETs
      and the three event routes still pass the middleware.
- [ ] The event routes write in one transaction per request:
      - a duplicate `process_completed` is stored and counted once;
      - a run that is already terminal never changes status;
      - a late `MARK_COMPLETE` never completes a closed or swept job;
      - `started_payload`/`completed_payload` hold the raw events.
- [ ] `task_events` rows carry the typed columns as mapped in §4, and `raw` holds the body
      without NUL characters.
- [ ] Transitions set at most one deadline column. Terminal runs have none
      (`ck_runs_one_deadline`, `ck_runs_terminal_closed`), and no 500 comes from either
      check.
- [ ] `GET /runs/{run}` returns `task_status_counts`/`failed_tasks` derived from
      `task_events`, and no payload or deadline columns.
- [ ] `/admin/archive-retired` and `scheduled`/`triggers` are gone. `/admin/export` is
      unchanged.
- [ ] `cd cf && npm run typecheck` and `npm test` pass against `just worker-db`.
- [ ] `uv run pytest` and `uv run mypy src/nextflow_telemetry` pass. No Python source
      changes.
- [ ] Against `just v2-local`, `just contract http://127.0.0.1:8787 contract-token ""` passes with the timer tier
      skipped. CI's `v2-local` and `pg-local` jobs pass.
- [ ] `npx wrangler deploy --dry-run --outdir <tmp>` and `--env staging` succeed, with no
      `triggers` and no `MODE`.
- [ ] `cf/README.md` is updated as in §9.
- [ ] Before merge (Rollout, not the implement stage): the contract suite passes against the
      staging Worker.

## Test plan

Implement stage, local only:
```bash
just worker-db
cd cf && npm ci && npm run typecheck && npm test && cd ..
just v2-local &      # in another terminal
just contract http://127.0.0.1:8787 contract-token ""
uv run pytest && uv run mypy src/nextflow_telemetry
d=$(mktemp -d) && (cd cf && npx wrangler deploy --dry-run --outdir "$d" && npx wrangler deploy --dry-run --env staging --outdir "$d")
uvx --from actionlint-py actionlint .github/workflows/contract.yml
```

The Python `pg-local` contract job proves that the `contract/test_lifecycle.py` edit still
holds against the Python backend:
```bash
just pg-local          # in another terminal
just contract http://127.0.0.1:8000
```

This needs 55432 to be free. On onclappc02 it isn't, so rely on CI for this one.

## Rollout (Sean, or an operator he approves; not the implement stage)

1. From the branch: `cd cf && npx wrangler deploy --env staging`. `nf_telemetry_staging` is
   already at `7f3c2a10`, and `API_TOKEN --env staging` is already set (#442).
2. Run the contract suite against staging:
   ```bash
   CONTRACT_BASE_URL=https://nf-telemetry-staging.seandavi.workers.dev \
   CONTRACT_DISPOSABLE_HOST=nf-telemetry-staging.seandavi.workers.dev CONTRACT_ALLOW_WRITES=1 \
   CONTRACT_TOKEN="$(gcloud secrets versions access latest --secret cdsci-nf-telemetry-staging-api-token --project cdsci-infra)" \
   uv run pytest contract -v
   ```
   Post the result on #443.
3. Merge. The production Worker isn't deployed until M8 (#378), after #444–#446. Deploying it
   earlier would switch production dispatch to an empty database.

## Risks

- **Production deploy before cutover.** A routine `wrangler deploy` from `main` after this
  merges would point production at `nf_telemetry`. That database is empty, so claims return
  204 and events for existing runs are dropped. Rollout step 3 says this, and so does
  `cf/README.md`. Nothing deploys `cf/` automatically: no workflow runs `wrangler deploy`.
  `npm run deploy` is `wrangler deploy --env staging` and `npm run deploy:production`
  refuses until M8. A bare `npx wrangler deploy` is still unguarded. `cf/README.md` records
  `fb84a98` as the base for hotfixing production before M8.
- **No deadline expiry until #444.** Staging runs that lose their wrapper stay open, and
  the claims they hold aren't released. That's acceptable on staging. #444 must land before
  M7.
- **Pending RunDO alarms at the eventual production deploy.** `RunDO.alarm()` only clears
  its own storage (Departure 7), so the frozen `ControlDO` keeps the state at deploy time
  and the export reads it. The classes are deleted at M10.
- **Unauthenticated history writes.** `/telemetry` inserts `task_events` for any run name.
  It was always open (ADR-0014 §10), and v2 archived the same events to R2. Postgres is the
  thing that fills now. Watch the table size during M7.
- **Connection cost per request.** Each request that touches the database opens one
  `Client` through Hyperdrive, and the heaviest event route runs one transaction of about 3–6
  statements. Latency from the Worker to `us-east` is measured in M7. Smart Placement is the
  lever, and it's out of scope here.
- **Python and TypeScript twins until M10.** The transition SQL now exists twice. The
  contract suite holds the two in step. A fix to one needs the other, or a recorded
  departure.
- **Local port.** `just worker-db` takes 127.0.0.1:55433. `CF_TEST_DATABASE_URL` overrides
  the test database. `wrangler dev` reads `localConnectionString`, or
  `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`.
