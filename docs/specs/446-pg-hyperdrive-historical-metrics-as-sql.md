# Spec #446: historical metrics as SQL in the Worker, the R2 history backfill, and `v2_import` on PlanetScale

Issue: [#446](https://github.com/seandavi/nextflow_telemetry/issues/446), including its
2026-11-30 "Scope added" comment. Parent:
[#381](https://github.com/seandavi/nextflow_telemetry/issues/381), plan of 2026-11-30: the
control plane stays in the Worker, on Hyperdrive and PlanetScale. Governing decision:
[ADR-0014](../adr/0014-control-plane-on-workers-hyperdrive-planetscale.md) §5 (history
moves into Postgres; the historical routes become SQL in the Worker; R2 history is
backfilled once) and §8 (batch and operator work stays in Python and runs from Actions).
Data model: the "Data model spec (agreed 2026-11-30)" comment on #442. Builds on
[#442](442-pg-hyperdrive-provision-planetscale.md) (the `planetscale` chain, `task_events`,
`ops.yml`) and [#443](443-pg-hyperdrive-port-worker-storage-from.md) (the Worker writes
`task_events` and `runs.started_payload`/`completed_payload`). Resolves #175.

Checked while writing this spec:
- `cf/src/index.ts` still proxies the eight routes to `CATALOG_URL` (`historicalTier()`).
- The reference implementation is `src/nextflow_telemetry/services/process_metrics.py`
  (DuckDB over the R2 log, through `services/event_archive.py`), with routers
  `routers/process_metrics.py` and `routers/cohorts.py` and response models in `models.py`.
- `v2_replay` imports `import_snapshot`, `read_snapshot` and `to_pg_rows` from `v2_import`
  and needs the BEFORE export's events cursor in `ingest_cursor`.
- On `postgres:16-alpine`: `date_trunc('week', ts, 'UTC')`, `pg_input_is_valid(text,
  'timestamptz')`, `round(x::numeric, 2)::float8`, `percentile_cont(0.95) within group (…)`
  and `float8 / 1073741824.0` (→ `double precision`) all behave as used below.
- `obstore.list(store, prefix=…, offset=…)` (obstore 0.12.1), SQLAlchemy 2.0.46 and
  asyncpg 0.31.0 are what `uv.lock` installs.
- Under vitest-pool-workers 0.5.x, a test can `import x from "./fixtures/x.json"`. Both
  vitest and `tsc --noEmit` accept it with the current `cf/tsconfig.json`.

## Goal

1. **The eight historical routes are SQL in the Worker, over `task_events`.** The routes
   are `GET /metrics/processes/{summary,retries,resources-by-attempt,failures,failure-signatures,tasks,timeline}`
   and `GET /cohorts/{id}/failures`, under both `/` and `/api`. They keep the query
   parameters, defaults, limits and response shapes of the Python routes. `CATALOG_URL`
   and the proxy go away.
2. **The R2 event log is backfilled once.** A Python batch job,
   `python -m nextflow_telemetry.history_backfill EVENTS_DIR`, loads a **local** copy of
   `telemetry/events/` into `task_events` and fills `runs.started_payload`/`completed_payload`.
   The copy keeps the R2 key layout. The job never talks to R2. In the `ops` Actions
   workflow, a separate fetch step copies the prefix down from R2 first. The job prints the
   row count and table size.
3. **`v2_import` targets the PlanetScale baseline.** It stops writing `run_task_counts`,
   `run_failed_tasks` and `ingest_cursor`. `ops.yml` gains a `v2-import` task: a fetch step
   copies `exports/<id>/` from R2 to a local directory, then a separate step imports it.
4. **Latency is measured and parity is checked.** A stdlib script compares the staging
   Worker with production on the same window and records the staging latency.

**Done when** (from the issue): every dashboard metrics page renders from staging with
numbers that match production on the same time window, and the size and latency figures
are posted on #446.

## Non-goals

- **No partitioning.** Measure first (issue, ADR-0014 §5). The rule that would call for it
  is in "Latency and the partitioning rule".
- **No change to the Python service.** `routers/process_metrics.py`, `routers/cohorts.py`,
  `services/process_metrics.py` and `services/event_archive.py` keep serving production
  through the production Worker's proxy until cutover (M8) and are deleted at M10.
- **No change to `v2_replay`'s behavior or to `tests/test_v2_replay.py`.** It stays on the
  `pg_main` chain (issue comment). Departure 8 has the few lines `v2_replay.py` needs so
  that `v2_import` can drop the cursor.
- **No change to `/metrics/processes/running`** (#443) or to any other Worker route.
- **No deploy, no production backfill and no production import by the implement stage.**
  See "Rollout".
- **No deletion of `telemetry/events/` on R2.** That happens at M10 (#380).
- **No callers change.** The default holds:
  - the frontend reads the same shapes (`frontend/src/types.ts`), and keeps using
    `telemetry_id` only as a React key and row id;
  - `.claude/skills/cmgd-triage/scripts/health_report.py` gets 200s instead of proxied
    200s, and its 501 fallback simply stops firing;
  - `nf-client`, `etl/` and `meta/` don't call these routes;
  - the contract suite (`contract/test_read.py::test_historical_tier`) already accepts 200,
    and `contract/schemas.py` doesn't change (Departure 11).

### Departures from the design record

1. **`event_mix` counts only five event types.** The three task events come from
   `task_events`. `started` and `completed` come from `runs.started_payload` and
   `runs.completed_payload`: one per run, timed by the payload's `utcTime` (or
   `timestamp`). Production counts every weblog line, including `error` events and repeated
   `started` events. Since #443, nothing stores those, so they can't be counted.
2. **`telemetry_id` is a row position, not a stored id.** `task_events` has no surrogate id
   (#442 data model). In `/tasks` and `/cohorts/{id}/failures`, `telemetry_id` is
   `row_number()` over the response's own order. It is unique within a response and across
   the pages of one result, and stable while the data doesn't change. The dashboard uses it
   only as a key.
3. **Deterministic order.** Every ranked `ORDER BY` gets the tie-breaks listed below, and
   text keys use `collate "C"` (DuckDB's byte order). Production's tie order was arbitrary.
4. **One more index, `ix_task_events_utc_time`.** The #442 data model lists `(process,
   utc_time)` and `(run_name)`. Every historical query filters on a time window without a
   process, so without it each request is a full scan of `task_events`. Migration
   `c2d9e4f1` adds it.
5. **4xx bodies are `{"detail": "<message>"}`**, as on every other Worker route. FastAPI
   answered 422 with a list. The status codes are kept: 400 for both `window_days` and
   `window_hours`, and 422 for a malformed or out-of-range parameter.
6. **History is per `(run_name, task_id, event)`.** A duplicate line in the R2 log collapses
   to one row (the primary key). A process event whose trace has no `task_id` is skipped, as
   the Worker skips it (#443). DuckDB counted both. The backfill report counts them, so a
   parity difference can be explained.
7. **Latency is measured on the shared `cdsci` cluster** (`PS_40_AWS_ARM`), not PS-5. That is
   where #442 provisioned `nf_telemetry`.
8. **`v2_replay.py` changes by a few lines, and `tests/test_v2_replay.py` doesn't change.**
   `import_snapshot` no longer writes the cursor. So `replay()` resets `ingest_cursor`
   itself, right after `import_snapshot`, and its report stays the same. With `replace`,
   `import_snapshot` also truncates whichever of `run_task_counts`/`run_failed_tasks` exist
   in the target (checked with `to_regclass`), because on `pg_main` they reference `runs`
   and TRUNCATE refuses without them. This keeps the comment's intent ("stay as they are on the `pg_main` chain") while
   breaking its letter.
9. **The backfill also fills `runs.started_payload`/`completed_payload`.** The issue says
   "load into `task_events`". The #442 data model keeps those payloads because "without the
   R2 log they'd otherwise be lost". Departure 1 needs them for history.
10. **The R2 fetch can't run until an operator grants access.** The issue says "download
    from R2 with the `cdsci-r2-*` credentials", and the fetch steps in `ops.yml` are written
    that way. But `nf-telemetry-gha` can read only the two database URL secrets today. The
    choice between the account-wide `cdsci-r2-*` keys and a scoped read-only R2 token hasn't
    been made (supervisor, 2026-11-30). Until it is, the `v2-import` and `history-backfill`
    tasks fail at their fetch step. The Python entrypoints take local directories, so only
    the fetch step changes whatever the operator decides.
11. **`contract/schemas.py` doesn't mirror the new Zod response schemas.** `schemas.ts` says
    to change both. The contract suite doesn't validate these shapes, and widening it is
    outside this issue.

## Design

### 1. Migration: `ix_task_events_utc_time` (`planetscale` chain)

New file `src/nextflow_telemetry/migrations_planetscale/versions/20261201_c2d9e4f1_task_events_utc_time_index.py`,
hand-written in the style of the baseline:

```python
"""task_events time index for the historical routes (ADR-0014 §5, #446).

Revision ID: c2d9e4f1
Revises: 7f3c2a10
"""
revision = "c2d9e4f1"
down_revision = "7f3c2a10"
branch_labels = None
depends_on = None

def upgrade() -> None:
    op.create_index("ix_task_events_utc_time", "task_events", ["utc_time"])

def downgrade() -> None:
    op.drop_index("ix_task_events_utc_time", table_name="task_events")
```

It's a plain (not `CONCURRENTLY`) index. Alembic runs it in a transaction, and `task_events`
is empty or small when it runs: the migration comes before the backfill in Rollout.
`pg_main` gets nothing, because `task_events` doesn't exist there.

### 2. Worker: `cf/src/process-metrics.ts` (new)

This module is the historical tier's SQL, named after the Python module it ports. It reads
only, never selects `raw`, and keeps no session state (see `db.ts`).

```ts
import type { Client } from "pg";
export type Row = Record<string, any>;

/** A query parameter the route can't accept: 400 (conflicting windows) or 422 (malformed or out of range). */
export class QueryParamError extends Error {
  constructor(readonly status: 400 | 422, message: string) { super(message); }
}

/** The shared filter. Python `_normalize_window` and `_filter_clause`. */
export interface HistoryFilter {
  windowDays: number | null;    // effective; 7 when no time field was given
  windowHours: number | null;
  since: string | null;         // ISO, from new Date(v).toISOString()
  until: string | null;
  workflowId: string | null;
  workflowVersion: string | null;
  runName: string | null;
  sampleId: string | null;
}

/** Integer query parameter: absent or "" → dflt; not an integer, < min or > max → QueryParamError(422). */
export function intParam(q: Record<string, string>, name: string, dflt: number, min: number, max?: number): number;

/**
 * window_days, window_hours (integers >= 1), since and until (anything Date.parse accepts),
 * workflow_id, workflow_version, run_name and sample_id (strings; "" counts as absent).
 * Both window_days and window_hours → QueryParamError(400, "Provide only one of window_days
 * or window_hours, not both."). No time field at all → windowDays = 7.
 */
export function historyFilter(q: Record<string, string>): HistoryFilter;

export class ProcessMetrics {
  constructor(private readonly db: Client) {}
  summary(f: HistoryFilter, minSamples: number, limit: number): Promise<Row>;
  retries(f: HistoryFilter, minSamples: number, limit: number): Promise<Row>;
  resourcesByAttempt(f: HistoryFilter, minSamples: number, limit: number): Promise<Row>;
  failures(f: HistoryFilter, minSamples: number, limit: number): Promise<Row>;
  failureSignatures(f: HistoryFilter, limit: number): Promise<Row>;
  tasks(f: HistoryFilter, opts: { process: string | null; status: string | null; limit: number; offset: number }): Promise<Row>;
  timeline(f: HistoryFilter, bucket: "hour" | "day" | "week", process: string | null): Promise<Row>;
  /** null when there is no such collection (404). */
  cohortFailures(collectionId: string, opts: {
    process: string; workflowId: string | null; workflowVersion: string | null; allWorkflows: boolean; limit: number;
  }): Promise<Row[] | null>;
}
```

Each method returns exactly what the Python method returns. That covers the same keys,
`generated_at_utc: new Date().toISOString()`, the effective `window_days` (null when
`window_hours`, `since` or `until` was used), and for `tasks` the
`total`/`limit`/`offset`/`rows` envelope with `total_count` removed from rows. Timestamps
come back from `pg` as `Date` and serialize as ISO through `c.json`. Counts are numbers
(`db.ts` parses int8). Every rounded value is cast to `float8`, so none is a numeric string.

**Filter SQL.** A private `filterSql(f, params, cols)` appends values to the positional
`params` array and returns `" and …"` fragments. The `cols` argument names the expressions
to filter: `{ time, runName, sampleId, workflowId, workflowVersion }`. If `sampleId` is
`null` and `f.sampleId` is set, the fragment is `" and false"`.

| Field | Fragment |
|---|---|
| windowDays | `${time} >= now() - make_interval(days => $n::int)` |
| windowHours | `${time} >= now() - make_interval(hours => $n::int)` |
| since / until | `${time} >= $n::timestamptz` / `${time} <= $n::timestamptz` |
| workflowId / workflowVersion | `${workflowId} = $n` / `${workflowVersion} = $n` |
| runName / sampleId | `${runName} = $n` / `${sampleId} = $n` |

**Task relation.** Every query that Python runs over `task_executions` runs over this CTE.
It lists explicit columns, never `te.*`, because a CTE referenced twice is materialized and
would detoast `raw`:

```sql
with x as (
  select te.run_name, te.run_id, te.sample_id, te.task_id, te.task_hash, te.utc_time,
         te.process, te.name, te.status, te.attempt, te.exit_code, te.error_action,
         te.realtime_ms, te.requested_cpus, te.requested_memory_bytes, te.requested_time_ms,
         te.pct_cpu, te.pct_mem, te.peak_rss, te.read_bytes, te.write_bytes, te.rchar, te.wchar,
         r.workflow_id, r.workflow_version
    from task_events te left join runs r on r.run_name = te.run_name
   where te.event = 'process_completed' ${filterSql(f, params, TASK_COLS)}
)
```

Here `TASK_COLS = { time: "te.utc_time", runName: "te.run_name", sampleId: "te.sample_id",
workflowId: "r.workflow_id", workflowVersion: "r.workflow_version" }`. Workflow attribution
comes from `runs`, as production's comes from v2 `GET /runs` (`event_archive._load_runs`).

**Translation rules.** Every other statement is the Python statement in
`services/process_metrics.py`, with these mechanical changes and nothing else:

1. `from task_executions t … where true {fc}` → `from x` (the filter is in the CTE). Column
   references drop the `t.` prefix. `distinct_processes` becomes `(select count(distinct
   process) from x where process not like '%MARK_COMPLETE' and process not like '%FINISHED')`.
2. `$name` → positional `$n`.
3. `round(expr, 2)` → `round((expr)::numeric, 2)::float8`. That includes every
   `round(100.0 * …)` and every `round(avg(…)/…, 2)`.
4. `date_trunc($bucket, t.utc_time)` → `date_trunc($n, utc_time, 'UTC')`, so buckets are
   UTC whatever the session time zone.
5. `where t.process is not null` is dropped. `process` is `NOT NULL`.
6. Tie-breaks, added at the end of each `ORDER BY` (Departure 3):
   - summary `top_failures` and `top_retries`, `retries.by_process`, and `failures`:
     `process collate "C"`;
   - `top_failure_exit_codes`: `order by failures desc, exit_code collate "C"`;
   - `failure_signatures`: `order by failures desc, process collate "C", exit_code collate
     "C", error_action collate "C" nulls last`;
   - `resources_by_attempt`: `order by rows desc, process collate "C", attempt`;
   - the `failures` window functions: `order by count(*) desc, exit_code collate "C"` and
     `… error_action collate "C"`.

   For `top_failure_exit_codes` and `failure_signatures`, take `coalesce(exit_code,
   '<null>') as exit_code` in a subquery and group the outer query by that alias. That
   keeps PG's GROUP BY name resolution out of the question.
7. `tasks`: `telemetry_id` is `row_number() over (order by utc_time desc, run_name collate
   "C", task_id collate "C")`. The query's `ORDER BY` is that same list. `requested_memory_gb`,
   `peak_rss_gb`, `read_gb` (`rchar`) and `write_gb` (`wchar`) keep Python's
   `/ 1073741824.0`. `process` and `status` filters append `and process = $n` and
   `and status = $n` inside the CTE.
8. `timeline`: the filter is built with `runName` and `sampleId` nulled, because Python's
   timeline ignores them. The `process` filter appends `and process = $n`.

**`event_mix`** (replaces the Python statement over `telemetry`; Departure 1):

```sql
with e as (
  select te.event
    from task_events te left join runs r on r.run_name = te.run_name
   where true ${filterSql(f, params, TASK_COLS)}
), rl as (
  select k.event, r.run_name, r.workflow_id, r.workflow_version,
         case when pg_input_is_valid(k.t, 'timestamptz') then k.t::timestamptz end as utc_time
    from runs r
    cross join lateral (values
      ('started',   coalesce(r.started_payload->>'utcTime',   r.started_payload->>'timestamp')),
      ('completed', coalesce(r.completed_payload->>'utcTime', r.completed_payload->>'timestamp'))) k(event, t)
   where k.t is not null
)
select event, count(*) as rows from (
  select event from e
  union all
  select event from rl where utc_time is not null ${filterSql(f, params, RUN_COLS)}
) u group by event order by rows desc, event collate "C"
```

Here `RUN_COLS = { time: "rl.utc_time", runName: "rl.run_name", sampleId: null, workflowId:
"rl.workflow_id", workflowVersion: "rl.workflow_version" }`. Run-level events carry no
sample, as in production. `pg_input_is_valid` needs PG 16 or later; PlanetScale runs 18,
and the tests use 16.

**`cohortFailures`.** It returns `null` when `select 1 from collections where collection_id
= $1` finds nothing. Otherwise it runs Python's statement over `x`, built with every
`HistoryFilter` field null (no default window: Python's drill-down has no time filter),
plus:
- `and sample_id in (select sample_id from collection_samples where collection_id = $n)`;
- `and status in ('FAILED','ABORTED') and process = $n`;
- scope: if `workflowId` or `workflowVersion` is set, `and workflow_id = $n` and/or
  `and workflow_version = $n`. Otherwise, unless `allWorkflows`, `and (workflow_id,
  workflow_version) in (select workflow_id, version from workflows where status =
  'active')`;
- `telemetry_id` as `row_number() over (order by utc_time desc, run_name collate "C",
  task_id collate "C")`, with the same `ORDER BY` and `limit $n`.

Columns are Python's: `telemetry_id, sample_id, run_name, utc_time, name as task_name,
task_hash, status, exit_code, attempt`. Python doesn't short-circuit an empty collection
with active versions, so neither does this: the SQL returns `[]` on its own.

### 3. Worker: routes (`cf/src/index.ts`)

- Delete `historicalTier()`, the `for (const p of [...])` proxy loop and the proxied
  `/cohorts/:id/failures` route. Add eight explicit routes in the same places. Each one has
  a `describeRoute` with a `summary`, `tags` (`["metrics"]` or `["cohorts"]`), a 200
  response that resolves the matching Zod schema, and 400 and 422 entries. The cohort
  route also has a 404.
- One private helper parses first, then queries:
  ```ts
  /** Parse with `parse` (QueryParamError → {detail} 400/422), then run `fn` on this request's pg client. */
  async function historical<P>(c: Context<AppEnv>, parse: (q: Record<string, string>) => P,
                               fn: (m: ProcessMetrics, p: P) => Promise<unknown>): Promise<Response>
  ```
- The parameters, defaults and limits are copied from `routers/process_metrics.py` and
  `routers/cohorts.py`:

| Route | Parameters (beyond `historyFilter`) |
|---|---|
| `summary` | `min_samples` 5 (≥1), `limit` 10 (1–200) |
| `retries` | `min_samples` 5, `limit` 50 (1–500) |
| `resources-by-attempt` | `min_samples` 5, `limit` 100 (1–1000) |
| `failures` | `min_samples` 5, `limit` 50 (1–500) |
| `failure-signatures` | `limit` 100 (1–1000) |
| `tasks` | `process`, `status`, `limit` 50 (1–500), `offset` 0 (≥0) |
| `timeline` | `bucket` `hour` (`hour`, `day` or `week`; else 422 `bucket must be 'hour', 'day', or 'week'`), `process`. `run_name` and `sample_id` are ignored. |
| `/cohorts/:id/failures` | no `historyFilter`. `process` required (else 422 `process is required`), `workflow_id`, `workflow_version`, `all_workflows` (`1`, `t`, `true`, `y`, `yes` or `on`, in any case, as FastAPI did and as on `/cohorts/:id/summary`), `limit` 200 (1–1000). Unknown collection → 404 `{"detail": "Cohort '<id>' not found."}`. Body: `{collection_id, process, rows}`. |

**`cf/src/schemas.ts`**: add `ProcessSummary`, `ProcessRetries`, `ProcessResourcesByAttempt`,
`ProcessFailures`, `ProcessFailureSignatures`, `ProcessTasks`, `ProcessTimeline` and
`CohortFailures`. Each is a `z.looseObject` whose fields are those of the Pydantic model
of the same role: `ProcessSummaryResponse`, `ProcessRetriesResponse`,
`ProcessResourcesByAttemptResponse`, `ProcessFailuresResponse`,
`ProcessFailureSignaturesResponse`, `TasksResponse` and `ProcessTimelineResponse` in
`models.py`, and `CohortFailuresResponse` in `routers/cohorts.py`. Nested rows are
`z.looseObject` too. Type mapping:
- `int` → `z.number().int()`;
- `float` → `z.number()`;
- `datetime` → `iso`;
- `Optional[…]` → `.nullable()`.

**`cf/src/types.ts`**: remove `CATALOG_URL` from `Env`.

### 4. Worker config, scripts and docs

- `cf/wrangler.jsonc`: remove `CATALOG_URL` and its comment from the top-level `vars` and
  from `env.staging.vars`.
- `justfile` (`v2-local`) and `.github/workflows/contract.yml` (`v2-local` job): drop
  `--var CATALOG_URL:`.
- `cf/README.md`:
  - in the endpoint status table, the historical row becomes "full (SQL over
    `task_events`, `src/process-metrics.ts`)";
  - the "Historical tier" section is rewritten in three sentences: SQL over `task_events`
    joined to `runs`; Departures 1–3 and 5; history before cutover comes from the one-time
    backfill (`history_backfill`, ADR-0014 §5).
- `CLAUDE.md` (the `cf/` bullet): drop "still backs the Worker's historical-tier routes via
  `CATALOG_URL`". Say instead that the v1 container serves the production Worker's
  historical tier until the M8 deploy, and that the Worker has the historical tier as SQL.
- ADR-0014 needs no edit. §5 already says what this issue does.

### 5. Python: `src/nextflow_telemetry/history_backfill.py` (new)

```python
"""One-time load of the R2 event log (telemetry/events/) into task_events and the runs
payloads (ADR-0014 §5, #446). Idempotent: rerunning inserts nothing new. Deleted at M10
with the R2 prefix.

    python -m nextflow_telemetry.history_backfill EVENTS_DIR [--after KEY]

EVENTS_DIR is a local directory laid out like the bucket:
EVENTS_DIR/telemetry/events/dt=YYYY-MM-DD/<hhmmss>-<seq>.ndjson.gz. This module never
talks to R2; ops.yml fetches the prefix in its own step.
"""
TASK_EVENTS = ("process_submitted", "process_started", "process_completed")
FLUSH_ROWS = 5_000
READ_CONCURRENCY = 64            # objects read at once (asyncio.gather per group)

task_events_tbl: sa.Table        # own MetaData; the 7f3c2a10 columns (the #442 spec says Python defines its own Table)

@dataclass
class BackfillResult:
    objects: int = 0
    lines: int = 0
    task_lines: int = 0          # lines that produced a task_events row (before ON CONFLICT)
    payload_lines: int = 0       # weblog started/completed lines
    skipped: Counter[str] = field(default_factory=Counter)  # malformed, not_weblog, other_event, no_trace, no_task_id, no_run_name
    last_key: str = ""

def task_event_row(envelope: dict[str, Any]) -> dict[str, Any] | None: ...
def run_payload(envelope: dict[str, Any]) -> tuple[str, str, dict[str, Any]] | None: ...
async def backfill(engine: AsyncEngine, store: ObjectStore, *, after: str = "") -> BackfillResult: ...
async def table_report(engine: AsyncEngine) -> dict[str, Any]: ...
def main(argv: list[str] | None = None) -> None: ...
```

**`task_event_row`** derives the row exactly as the Worker's
`ControlStore.applyWeblogEvent`/`insertTaskEvent` does (#443). That is also what
`event_archive._INSERT` derives, apart from Departure 6. `p = envelope["payload"]`, and
`trace = p["trace"]` must be a dict.
- `None` unless `envelope["source"] == "weblog"`, `p["event"]` is one of `TASK_EVENTS`,
  and the trace is a dict. `skipped` gets the reason.
- `run_name = _str(p["runName"] if not None else p["run_name"])`. A missing or empty value
  gives `None` (`no_run_name`).
- `task_id = _str(trace["task_id"])`. `None` gives `None` (`no_task_id`).
- `run_id = _str(p["runId"] if not None else p["run_id"])`.
- `sample_id = (_str(trace["tag"]) or "").split(":")[0] or None`.
- `task_hash = _str(trace["hash"])`. `process = _str(trace["process"])`, or `""` when that
  is `None`. Same for `status`. `name`, `exit_code` (`trace["exit"]`) and `error_action`
  use `_str`.
- `attempt = _int(_float(trace["attempt"]))`, or `1` when that is `None`.
- The metrics are `_float` of `realtime`, `cpus`, `memory`, `time`, `%cpu`, `%mem`,
  `peak_rss`, `read_bytes`, `write_bytes`, `rchar` and `wchar`, into the `task_events`
  columns of the same order.
- `utc_time = _time(p["utcTime"] if not None else p["timestamp"])`, or
  `datetime.fromisoformat(envelope["received_at"])` when that is `None`. The Worker uses
  `now()`, and the ingester used `received_at`.
- `raw = _strip_nul(p)`.

The helpers:
- `_str` and `_int` are imported from `services.transitions`. They are the Python
  `pgText`/`pgInt`.
- `_float(v)` is a new local helper, the Python `pgFloat`. It returns finite
  `int`/`float` values that aren't `bool`, and `float()` of a non-blank string that parses
  to a finite number. Anything else is `None`.
- `_time(v)` is the Python `pgTime`. For a `str`, it returns `datetime.fromisoformat(v)`
  (Python 3.11+ accepts `Z`), with naive values taken as UTC. For an `int`/`float`, it
  returns `datetime.fromtimestamp(v / 1000, UTC)`. Anything else, or a `ValueError`, gives
  `None`.
- `_strip_nul(v)` removes `\x00` from every string, recursively, because `jsonb` rejects
  it.

**`run_payload`** returns `("started" | "completed", run_name, _strip_nul(p))` for a weblog
`started`/`completed` line with a run name, and `None` otherwise.

**`backfill`**:
- Lists keys with `event_ingest.keys_after(store, after)`, which returns the sorted
  `.ndjson.gz` keys under `telemetry/events/` that sort after `after`.
- Reads them in groups of `READ_CONCURRENCY` with `event_ingest.read_lines`. `store` is a
  `LocalStore` in production use too; the signature takes any `ObjectStore` only because
  `keys_after` and `read_lines` do.
- `json.loads` each line. A non-dict, or a `JSONDecodeError`, counts as `malformed`.
- Collects rows. Whenever at least `FLUSH_ROWS` task rows are pending, and once at the
  end, it writes them in one `engine.begin()` transaction:
  - `con.execute(postgresql.insert(task_events_tbl).on_conflict_do_nothing(index_elements=["run_name", "task_id", "event"]), rows)`;
  - for each pending payload, `update runs set started_payload = coalesce(started_payload,
    cast(:payload as jsonb)) where run_name = :run_name`, with `json.dumps` text, executed
    as one executemany per column. The first payload wins, so a rerun or a live Worker
    payload is never overwritten.
- After each flush, it logs `history_backfill.flushed` with `last_key`, `objects` and
  `task_lines`. An operator can resume with `--after last_key`.
- Ends with `analyze task_events`.

**`table_report`** reads the table in one connection:
- `select count(*) as rows, min(utc_time) as first_utc, max(utc_time) as last_utc,
  pg_total_relation_size('task_events') as total_bytes, pg_relation_size('task_events') as
  heap_bytes, pg_table_size('task_events') - pg_relation_size('task_events') as toast_bytes,
  pg_indexes_size('task_events') as index_bytes from task_events`;
- `select to_char(date_trunc('month', utc_time, 'UTC'), 'YYYY-MM') as month, count(*) as
  rows from task_events group by 1 order by 1`;
- `select count(started_payload) as started_payloads, count(completed_payload) as
  completed_payloads from runs`.

**`main`**: argparse, with `events_dir` positional (`Path`) and `--after` defaulting to `""`.
- It requires `SQLALCHEMY_URI` in the environment (`postgresql://` or
  `postgresql+asyncpg://`), as `v2_import` does, and normalizes it with
  `config._normalize_sqlalchemy_uri`.
- It exits 2 with `history backfill: <dir> has no telemetry/events/ directory` unless
  `events_dir / "telemetry/events"` is a directory. Then it builds the store as
  `obstore.store.LocalStore(str(events_dir))`. It reads no `R2_*` setting.
- It records `task_events` `count(*)` before, runs `backfill`, then `table_report`.
- It prints one JSON report: `{result: asdict(BackfillResult), task_events_before,
  task_events_after, inserted: after - before, not_inserted: task_lines - inserted,
  table: table_report}`, and exits 0.
- `ValueError` and `ObstoreError` print `history backfill: <message>` to stderr and exit 2.
  `SQLAlchemyError` and `OSError` print the fixed `history backfill: database operation
  failed; check connectivity and migrations` and exit 2, never the exception text:
  asyncpg's connect errors are `OSError`s that name the host, and the repo is public (see
  Design §7). `v2_import.main` does the same; it reads the snapshot first, so a missing or
  bad export directory prints its own message (`ValueError`/`OSError` from local files),
  and `TargetNotEmpty` prints its text.
- `not_inserted` counts duplicates plus rows already present. It is the Departure 6 figure.

### 6. Python: `v2_import` on the PlanetScale baseline

`src/nextflow_telemetry/v2_import.py`:
- **Docstring:** the target is the PlanetScale schema (`alembic -n planetscale`, ADR-0014
  §8). The `pg_main` chain still accepts it, for `v2_replay`.
- `IMPORT_TABLES = ("samples", "collections", "collection_samples", "workflows", "runs",
  "jobs", "dead_letter", "daemons")` and `SERIAL_TABLES = ("samples", "workflows", "jobs",
  "dead_letter")`. `read_snapshot` then no longer requires `run_task_counts` or
  `run_failed_tasks`, and `to_pg_rows` ignores them when an export carries them.
- **`import_snapshot`:** remove step 3 (the cursor insert) and the `ingest_cursor` delete
  and check from step 1. Its docstring loses them too.
- **`verify`:** remove the `events_cursor` section, the report key and its two failures.
- Remove `from .services.event_ingest import EVENTS_STREAM` and every `ingest_cursor_tbl`
  use.
- **`main`:** the CLI stays `v2_import SNAPSHOT_DIR [--replace]`, where `SNAPSHOT_DIR` is a
  local directory. `v2_import` gains no R2 code. The one change: the URI is normalized
  with `config._normalize_sqlalchemy_uri`, replacing the `.replace("postgresql://", …)`, so
  the GSM URL's `sslmode`/`sslrootcert` work (#442).

`src/nextflow_telemetry/v2_replay.py`, in `replay()` (Departure 8): right after
`import_snapshot(engine, before, replace=True)`, add one `engine.begin()` block that resets the cursor:
- deletes the `ingest_cursor` row for `event_ingest.EVENTS_STREAM`;
- inserts `before.manifest["events_cursor"]` into `ingest_cursor` when it isn't `None`.

That is what `import_snapshot` used to do on that path. The two `pg_main`-only tables are
truncated inside `import_snapshot` itself (Departure 8). `AFTER`'s cursor check stays.

### 7. `.github/workflows/ops.yml`

New `workflow_dispatch` inputs, next to `target`:

```yaml
      task:
        description: Task
        type: choice
        options: [migrate, v2-import, history-backfill]
        default: migrate
      export_id:
        description: "v2-import: export id from POST /admin/export (e.g. 20261201T120000000Z)"
        type: string
        default: ""
      replace:
        description: "v2-import: truncate the control-plane tables first (refused on production)"
        type: boolean
        default: false
      after_key:
        description: "history-backfill: resume after this telemetry/events/ key"
        type: string
        default: ""
```

The job is renamed `ops`, with `name: ${{ inputs.task }} (${{ inputs.target }})` and
`timeout-minutes: 420`. Inputs reach `run` scripts only through `env`, never as
`${{ inputs.* }}` inside `run`. Fetching from R2 and loading into Postgres are separate
steps, so the fetch source can change (Departure 10) without touching the load. The steps:

1. `checkout`, `auth`, `db` and `setup-uv` / `uv sync --frozen`, as today.
2. `id: r2`, `if: inputs.task != 'migrate'`: `get-secretmanager-secrets@v3` with
   ```
   account_id:cdsci-infra/cdsci-r2-account-id
   access_key_id:cdsci-infra/cdsci-r2-access-key-id
   secret_access_key:cdsci-infra/cdsci-r2-secret-access-key
   ```
   This fails until the operator grant in Rollout 1 exists.
3. `alembic upgrade head`, `if: inputs.task == 'migrate'`, `timeout-minutes: 15`. The step
   is unchanged.
4. `fetch export`, `if: inputs.task == 'v2-import'`, `timeout-minutes: 10`.
   - env: `EXPORT_ID`, the R2 credentials as `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`,
     `R2_ACCOUNT_ID`, `AWS_DEFAULT_REGION: auto`, `AWS_REQUEST_CHECKSUM_CALCULATION:
     when_required` and `AWS_RESPONSE_CHECKSUM_VALIDATION: when_required`. The last two
     are the settings Cloudflare documents for aws-cli 2.23 and later.
   - run:
     ```bash
     [[ "$EXPORT_ID" =~ ^[0-9]{8}T[0-9]{9}Z$ ]] || { echo "export_id must look like 20261201T120000000Z" >&2; exit 2; }
     aws --version
     aws s3 cp --recursive --only-show-errors --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com" \
       "s3://nf-telemetry/exports/$EXPORT_ID/" "$RUNNER_TEMP/export/"
     test -f "$RUNNER_TEMP/export/manifest.json"
     ```
5. `v2 import`, `if: inputs.task == 'v2-import'`, `timeout-minutes: 30`. No R2 credentials
   are in this step's env.
   - env: `SQLALCHEMY_URI`, `PGSSLROOTCERT: /etc/ssl/certs/ca-certificates.crt`,
     `REPLACE` and `TARGET`;
   - run:
     ```bash
     if [ "$REPLACE" = true ] && [ "$TARGET" = production ]; then echo "refusing --replace on production" >&2; exit 2; fi
     uv run --frozen python -m nextflow_telemetry.v2_import "$RUNNER_TEMP/export" $([ "$REPLACE" = true ] && echo --replace)
     ```
6. `fetch events`, `if: inputs.task == 'history-backfill'`, `timeout-minutes: 90`.
   - env: the R2 variables of step 4;
   - run:
     ```bash
     aws --version
     aws s3 sync --only-show-errors --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com" \
       s3://nf-telemetry/telemetry/events/ "$RUNNER_TEMP/events/telemetry/events/"
     echo "objects: $(find "$RUNNER_TEMP/events" -name '*.ndjson.gz' | wc -l)"
     ```
7. `history backfill`, `if: inputs.task == 'history-backfill'`, `timeout-minutes: 300`. No R2
   credentials are in this step's env.
   - env: `SQLALCHEMY_URI`, `PGSSLROOTCERT` and `AFTER_KEY`;
   - run:
     ```bash
     [[ -z "$AFTER_KEY" || "$AFTER_KEY" =~ ^telemetry/events/dt=[0-9]{4}-[0-9]{2}-[0-9]{2}/[0-9]{6}-[0-9a-f]{8}\.ndjson\.gz$ ]] \
       || { echo "after_key must be a telemetry/events/ object key" >&2; exit 2; }
     uv run --frozen python -m nextflow_telemetry.history_backfill "$RUNNER_TEMP/events" ${AFTER_KEY:+--after "$AFTER_KEY"}
     ```

`aws` is assumed to be on the `ubuntu-latest` image, where the runner image's tool list
includes AWS CLI 2. That was not verified while writing this spec. `aws --version` makes a
missing CLI fail first, before any download.

The header comment changes too. It lists the three tasks and the prerequisite: the R2
fetch needs an operator grant (Rollout 1, Departure 10).

**Credentials and the public repo.** `seandavi/nextflow_telemetry` is public, so Actions
logs and workflow inputs are public.
- No input carries a credential or a URL that contains one. The inputs are `target`,
  `task`, `export_id`, `replace` and `after_key`, and steps 4 and 7 validate the two free
  strings against fixed patterns.
- Credentials come only from GSM through Workload Identity Federation.
  `get-secretmanager-secrets` masks every value it outputs, the R2 account id (part of the
  endpoint host) included. Secrets reach steps only through `env`. Each step gets only the
  secrets it uses: the fetch steps get the R2 keys and no database URL, and the load steps
  get the database URL and no R2 keys.
- No step uses `set -x`. `aws` runs with `--only-show-errors`.
- Neither `v2_import` nor `history_backfill` prints `SQLALCHEMY_URI` or an engine URL.
  Database errors print the fixed `… database operation failed` message (`v2_import`'s
  existing pattern), never the exception text, which can contain the host.
- The reports print counts, sizes, R2 keys and, from `v2_import`'s verify, up to 20 example
  sample ids, run names or collection ids per check. These are public accessions and run
  names, not credentials.

### 8. Latency and the partitioning rule

`scripts/compare_historical_metrics.py` (new; stdlib only: `argparse`, `urllib.request`,
`json`, `time`, `statistics`):

```
compare_historical_metrics.py --since ISO --until ISO
    [--reference https://nf-telemetry.cancerdatasci.org/api]
    [--candidate https://nf-telemetry-staging.seandavi.workers.dev/api]
    [--cohort ID ...] [--repeat 5]
```

- **Requests**, each with `since`, `until` and `min_samples=1` where accepted:
  - `summary?limit=200`, `retries?limit=500`, `resources-by-attempt?limit=1000`,
    `failures?limit=500`, `failure-signatures?limit=1000`;
  - `tasks?limit=1`, which compares `total`, and `tasks?status=FAILED&limit=500`;
  - `timeline?bucket=day` and `timeline?bucket=hour`;
  - for each `--cohort`, `/cohorts/{id}/failures?process=P&all_workflows=true&limit=1000`
    for the three processes with the most failures in the reference `failures`.
- **`normalize(body)`**, a public function that the parity test imports:
  - drops `generated_at_utc` and `telemetry_id` at any depth;
  - rewrites `utc_time`, `bucket_start` and `latest_process_completed_utc` as UTC ISO with
    milliseconds and `Z`;
  - rounds every float to 6 decimals;
  - sorts every list of objects by `json.dumps(item, sort_keys=True)`. Order is checked by
    the Worker unit tests, not here (Departure 3).
- **Comparison.** Equal after `normalize`. The one exception is `event_mix` rows for
  `started`, `completed` and `error`, which are reported under `informational`
  (Departure 1) and don't fail the comparison.
- **Latency.** Each candidate request runs `--repeat` times. The script records p50 and max
  in ms; the reference is timed once.
- **Output.** One JSON report: per request, the two statuses, `equal`, the first 5 differing
  JSON paths, `informational`, and the candidate's `p50_ms` and `max_ms`. It exits 1 if any
  request is unequal or isn't 200 on both sides.

**Partitioning rule.** Monthly partitioning is called for if, after the backfill and
`ix_task_events_utc_time`, any route's candidate p50 is over 2,000 ms for the default
window, or over 10,000 ms for the full-history window. The measurements go on #446, and
partitioning becomes a follow-up issue, not part of this PR.

### Tests that prove it

**`cf/test/fixtures/historical-parity.json`** (new) is the shared fixture. It has:
- `workflows`: `cmgd_nextflow` 2.2.1 (active) and 2.2.0 (retired);
- `runs`: `run-a` (2.2.1), `run-b` (2.2.0) and `run-c` (in no workflow and absent from
  `runs`);
- `collections`: `CohortX` with samples `s1` and `s2`;
- `events`: about 25 envelopes as SinkDO wrote them (`run_name`, `event`, `utc_time`,
  `source`, `run_id`, `sample_id`, `process`, `received_at`, `payload`), with fixed times
  from 2026-11-01 to 2026-11-04 UTC. As in SinkDO, each envelope's `utc_time` equals its
  `payload.utcTime` (millisecond precision), and its `sample_id` is the head of
  `payload.trace.tag`.

The events cover:
- COMPLETED, FAILED and ABORTED, at attempts 1, 2 and 3;
- exit codes `"0"`, `"1"`, `"137"` and a missing exit;
- `error_action` RETRY, FINISH and null;
- every metric, including numeric strings;
- a `*:MARK_COMPLETE` process;
- `process_submitted` and `process_started` for some tasks;
- one weblog `started` and one `completed` per run in `runs`;
- one `run_event` line;
- distinct `task_id`s per run.

The fixture also has `requests`: 11 paths with explicit `since`/`until`, one per route,
plus `failures?workflow_version=2.2.1`, `timeline?bucket=day` and the cohort route with
and without `all_workflows`.

**`cf/test/fixtures/historical-parity.expected.json`** (new, generated) maps each request to
its `normalize`d Python response.

**`tests/test_historical_parity.py`** (new):
- It writes the fixture's events as one `dt=…/…ndjson.gz` object and builds `EventArchive`
  and `ProcessMetricsService`. It monkeypatches `v2_api.run_workflows`, `active_workflows`
  and `collection_samples` from the fixture, as `test_historical_metrics.py` does.
- It mounts both routers on a `FastAPI()` and GETs every request.
- `test_python_reference_matches_expected` asserts `normalize(response) == expected[path]`.
  With `WRITE_PARITY_EXPECTED=1` it writes the expected file instead. That is how the
  implementer creates it.
- `normalize` is loaded from `scripts/compare_historical_metrics.py` with
  `importlib.util.spec_from_file_location`.

**`cf/test/process-metrics.test.ts`** (new; it replaces `cf/test/historical-tier.test.ts`,
which is deleted):
- `beforeEach`: `resetDb()`, then insert the fixture's workflows, the runs that exist
  (completed, with `completed_at`), samples, collections and memberships with `sql()`.
- `"matches the Python reference on the parity fixture"`:
  - POST every `weblog` envelope's `payload` to `/telemetry` in fixture order. That is the
    #443 write path, so the Worker's derivation is under test too;
  - GET every request and assert that the TS `normalize` (the same rules, ported) equals
    `expected[path]`.
- `"applies the default 7-day window and echoes window_days"`: one task 1 day old and one
  30 days old (posted with now-relative `utcTime`). The default sees one and gives
  `window_days: 7`. `window_days=60` sees both. `window_hours=48` gives
  `window_days: null`.
- `"rejects conflicting and malformed parameters"`:
  - 400 for `window_days` with `window_hours`;
  - 422 for `window_days=0`, `limit=201` on summary, `offset=-1`, `since=notadate`,
    `bucket=month`, and the cohort route without `process`;
  - every body is `{detail: string}`.
- `"orders ranked lists with deterministic tie-breaks"`: two processes with equal counts
  come back in `collate "C"` order in `failures` and `top_failures`.
- `"pages tasks newest first"`: `total` is right across `offset` pages, `telemetry_id`s are
  unique and contiguous across pages, and the GB fields equal bytes / 2^30.
- `"counts run-level events from runs payloads"`: `event_mix` has `started` and `completed`
  from the payloads, and has none of them with `sample_id` set.
- `"scopes cohort failures"`: 404 for an unknown collection, the active-only default,
  `all_workflows=true`, and an explicit `workflow_version`.
- `"never reads raw"`: after posting, `update task_events set raw = null`. Every route still
  answers 200 with the same numbers.

**`cf/test/health-db.test.ts`**: the expected `alembic_revision` becomes `"c2d9e4f1"`.

**`cf/test/openapi.test.ts`** already fails if a route has no summary. Its expectations
don't change.

**`tests/test_planetscale_migrations.py`**:
- `test_baseline_tables` asserts head `c2d9e4f1`;
- new `test_task_events_utc_time_index`: the index exists at head and is gone after
  `downgrade 7f3c2a10`;
- `test_round_trip` stays as is.

**`tests/test_history_backfill.py`** (new). It uses a scratch database at `-n planetscale
head` (helpers from `test_planetscale_migrations`) and a `LocalStore` tmp dir.
- `test_task_event_row_derivation`, parametrized:
  - numeric-string metrics;
  - float, string and missing `attempt`;
  - int `exit` → `"137"`;
  - missing `process` → `""`;
  - `tag` `"s1:run-a"` → `"s1"`;
  - missing `utcTime` → `received_at`;
  - epoch-ms `utcTime`;
  - NUL inside a payload string is stripped from `raw`;
  - `run_name` fallback;
  - `None` (with the right `skipped` reason) for a `run_event`, a `started` line, a missing
    trace, a missing `task_id` and a missing run name.
- `test_rows_match_event_archive`: load the parity fixture both through `EventArchive`
  and through `backfill`. Then the DuckDB `events` rows for `process_*` lines and the PG
  `task_events` rows are equal on every typed column, `utc_time` included.
- `test_backfill_is_idempotent_and_fills_payloads`:
  - the first run inserts every task row and sets both payloads of `run-a`;
  - a second run inserts 0 and leaves the payloads unchanged;
  - a pre-set `started_payload` isn't overwritten;
  - a duplicated line is counted in `not_inserted`.
- `test_after_skips_earlier_keys`.
- `test_main_reports_size`: `main([str(tmp_dir)])` with env `SQLALCHEMY_URI` prints a
  report with `inserted`, `table.rows`, `table.total_bytes > 0` and a `months` list.
- `test_main_rejects_dir_without_events_prefix`: a directory with no `telemetry/events/`
  exits 2.
- `test_main_hides_database_url`: with an unreachable `SQLALCHEMY_URI` that has a password,
  `main` exits 2, and neither stdout nor stderr contains the host or the password.

**`tests/test_v2_import.py`**:
- `test_import_is_clean_and_keeps_ids_and_timestamps` loses its cursor assertions.
- `test_missing_events_cursor_imports_but_is_not_clean` becomes
  `test_import_ignores_events_cursor`: the import is clean with or without a cursor, and
  writes no `ingest_cursor` row.
- New `test_import_into_planetscale_chain`: a scratch database at `-n planetscale head`,
  with `import_snapshot` + `verify` clean on `v2_tables()`. That fixture still carries
  `run_task_counts`/`run_failed_tasks`, which are ignored.
- New `test_main_normalizes_planetscale_url`: `SQLALCHEMY_URI` with
  `?sslmode=disable&sslrootcert=system` imports cleanly against the test container.
- `CURSOR`, `ZELLER_RS`, `v2_tables`, `with_engine` and `write_export` keep their names
  and behavior, because `test_v2_replay.py` imports them.

**`tests/test_v2_replay.py`** doesn't change, and it must pass.

## Acceptance criteria

- [ ] `alembic -n planetscale upgrade head` reaches `c2d9e4f1`, which has
      `ix_task_events_utc_time`. The downgrade to `7f3c2a10` removes it.
- [ ] The eight routes answer from `task_events` in the Worker. `CATALOG_URL` appears
      nowhere in `cf/`, the `justfile` or `.github/`. `historicalTier` is gone.
- [ ] On the parity fixture, the Worker's normalized responses equal the Python reference's
      (`process-metrics.test.ts` and `test_historical_parity.py` both pass).
- [ ] Defaults, limits and validation match the table in Design §3, with 400 and 422
      `{detail}` bodies. The default window is 7 days and is echoed.
- [ ] `/tasks` and `/cohorts/{id}/failures` return unique `telemetry_id`s. Ranked lists
      have the documented tie-breaks.
- [ ] No route reads `task_events.raw`: the "never reads raw" test passes.
- [ ] `history_backfill` derives rows equal to `EventArchive`'s, is idempotent, fills the
      payloads first-wins, resumes with `--after`, and prints counts, sizes and per-month
      rows.
- [ ] `v2_import` imports cleanly into a `planetscale`-chain database and writes no
      `run_task_counts`, `run_failed_tasks` or `ingest_cursor` rows. It and
      `history_backfill` read only local directories; neither module imports `blob_store`
      or reads an `R2_*` setting. `tests/test_v2_replay.py` passes unchanged.
- [ ] `ops.yml` has the `task`, `export_id`, `replace` and `after_key` inputs, validates
      `export_id` and `after_key`, refuses `replace` on production, fetches from R2 in
      steps separate from the loads, passes inputs and secrets only through `env` (R2 keys
      only to fetch steps, the database URL only to load steps), uses no `set -x`, and
      passes actionlint.
- [ ] `/openapi.json` documents the eight routes with response schemas.
- [ ] `uv run pytest`, `uv run mypy src/nextflow_telemetry`, `cd cf && npm run typecheck`
      and `cd cf && npm test` pass.
- [ ] Post-merge (Rollout, not the implement stage):
      - the staging backfill report (rows, total/heap/toast/index bytes, per-month rows,
        `not_inserted`) is posted on #446;
      - `compare_historical_metrics.py` exits 0 against production for the full history
        and for the last 7 days before the export;
      - the p50/max latencies are posted with the partitioning verdict;
      - the dashboard's Overview, Metrics and Cohorts pages render against the staging
        Worker.

## Test plan

Implement stage, local only (`just worker-db` provides `nf_cf_test` at the new head):

```bash
uv run pytest tests/test_planetscale_migrations.py tests/test_history_backfill.py \
  tests/test_historical_parity.py tests/test_v2_import.py tests/test_v2_replay.py -v
uv run pytest
uv run mypy src/nextflow_telemetry
just worker-db && cd cf && npm ci && npm run typecheck && npm test
uvx --from actionlint-py actionlint .github/workflows/ops.yml .github/workflows/contract.yml
uv run python scripts/compare_historical_metrics.py --help
```

Optional local end to end, with nothing deployed:
- run `just v2-local`;
- POST the parity fixture's weblog payloads to `:8787/telemetry`;
- run `compare_historical_metrics.py --reference <a local uvicorn on the fixture archive>
  --candidate http://127.0.0.1:8787/api` on the fixture window.

## Rollout (Sean; not the implement stage)

1. **Operator decision and grant (open; it blocks steps 3 and 4, not the merge).**
   `nf-telemetry-gha` can read only the two database URL secrets. Choose one:
   - `secretAccessor` on `cdsci-r2-account-id`, `cdsci-r2-access-key-id` and
     `cdsci-r2-secret-access-key`, per secret, in monode `apps/github_actions`; this is what
     `ops.yml` is written for;
   - or a read-only R2 token scoped to the `nf-telemetry` bucket, in new GSM secrets. Then
     only the `r2` step's secret names change.

   Then `tofu apply`. Until this is done, `migrate` works and the other two tasks fail at
   their `r2` step. Fallback without the grant: an operator copies the prefixes down
   (`rclone copy r2:nf-telemetry/exports/<id> …`, as in `just v2-export`) and runs the same
   entrypoints from Cloud Shell, which can reach PlanetScale.
2. After merge, `gh workflow run ops.yml -f target=staging -f task=migrate`. The log shows
   `c2d9e4f1 (head)`.
3. Take a production export: `POST /api/admin/export` on the production Worker, as in
   `just v2-export`, and note the `export_id` and the time. Then
   `gh workflow run ops.yml -f target=staging -f task=v2-import -f export_id=<id> -f replace=true`.
   The report must say `clean: true`.
4. `gh workflow run ops.yml -f target=staging -f task=history-backfill`. If the step times
   out, rerun it with `-f after_key=<last logged key>`. Post the JSON report on #446.
5. `cd cf && npm run deploy` (the staging Worker).
6. Run `scripts/compare_historical_metrics.py`:
   - with `--since 2026-08-01T00:00:00Z --until <export time>`;
   - again for the 7 days before the export time;
   - with `--cohort` for two studies.

   Post both reports, with the latencies and the partitioning verdict.
7. Point a local dashboard at staging (`VITE_API_URL=https://nf-telemetry-staging.seandavi.workers.dev`)
   and check the Overview, Metrics and Cohorts pages.
8. **M8 (#378):** run `migrate`, `v2-import` and `history-backfill` against production, in
   that order. The backfill catches up on any events written to R2 after the staging run,
   because the load is idempotent.

## Risks

- **Backfill duration and volume.** The log holds about 4 M events, 1.0 GB gzipped and about
  9 GB of JSON. Parsing in Python, plus the `raw` upload from an Actions runner, may take an
  hour or more. The mitigations are the 300-minute step, `--after` resume and idempotent
  inserts. If one flush transaction of 5,000 rows proves too slow over direct TLS from
  Actions, lower `FLUSH_ROWS`. The constant is the knob.
- **Query latency on the shared cluster.** A full-history request scans all of `task_events`
  through the index range. The other apps on `cdsci` share its memory. The partitioning rule
  is in Design §8. A slow full-history query costs a slow page, not a Worker failure,
  because Workers have no wall-clock limit while the client waits.
- **Parity at the edges.** Departures 1 and 6 can show up as `event_mix` informational
  differences and as `not_inserted > 0`. A run archived from v2 before the export has no
  `runs` row, so its `started`/`completed` aren't counted. Production attributes the same
  runs to no workflow, so the workflow-filtered numbers still agree.
- **`pg_input_is_valid` needs PG 16 or later.** PlanetScale runs 18 and CI runs 16. An older
  local Postgres would fail the summary route.
- **R2 access for Actions is undecided** (Departure 10, Rollout 1). The `cdsci-r2-*` keys are
  the shared account keys (ADR-0008), not read-only on one bucket. A scoped token is
  narrower but has to be minted. Either way, only the `r2` step and the two fetch steps
  change.
- **Public logs.** A credential leak in a public Actions log can't be taken back. The
  controls are in Design §7 ("Credentials and the public repo"), and
  `test_main_hides_database_url` pins the Python side.
- **Runner disk.** The events fetch is about 1.0 GB in 70k files under `$RUNNER_TEMP`, well
  within the `ubuntu-latest` free disk.
- **`telemetry_id` changes meaning.** Anything that stored a `telemetry_id` across requests
  would break. Nothing does: the frontend uses it per render, and `health_report.py` doesn't
  read it.
