/**
 * The historical tier's SQL over task_events (ADR-0014 §5, #446), ported from the Python
 * `services/process_metrics.py`. Reads only and keeps no session
 * state (see db.ts). Departures from the Python reference are listed in
 * docs/specs/446-pg-hyperdrive-historical-metrics-as-sql.md.
 */
import type { Client } from "pg";

export type Row = Record<string, any>;

/** A query parameter the route can't accept: 400 (conflicting windows) or 422 (malformed or out of range). */
export class QueryParamError extends Error {
  constructor(readonly status: 400 | 422, message: string) {
    super(message);
  }
}

/** The shared filter. Python `_normalize_window` and `_filter_clause`. */
export interface HistoryFilter {
  windowDays: number | null; // effective; 7 when no time field was given
  windowHours: number | null;
  since: string | null; // ISO, from new Date(v).toISOString()
  until: string | null;
  workflowId: string | null;
  workflowVersion: string | null;
  runName: string | null;
  sampleId: string | null;
}

const DEFAULT_WINDOW_DAYS = 7;

function optionalInt(q: Record<string, string>, name: string, min: number, max?: number): number | null {
  const v = q[name];
  if (v === undefined || v === "") return null;
  const n = Number(v);
  if (!/^[+-]?\d+$/.test(v.trim()) || !Number.isSafeInteger(n)) throw new QueryParamError(422, `${name} must be an integer`);
  if (n < min) throw new QueryParamError(422, `${name} must be >= ${min}`);
  if (max !== undefined && n > max) throw new QueryParamError(422, `${name} must be <= ${max}`);
  return n;
}

/** Integer query parameter: absent or "" → dflt; not an integer, < min or > max → QueryParamError(422). */
export function intParam(q: Record<string, string>, name: string, dflt: number, min: number, max?: number): number {
  return optionalInt(q, name, min, max) ?? dflt;
}

/** A string parameter; "" counts as absent. */
export function strParam(q: Record<string, string>, name: string): string | null {
  const v = q[name];
  return v === undefined || v === "" ? null : v;
}

function timeParam(q: Record<string, string>, name: string): string | null {
  const v = strParam(q, name);
  if (v === null) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new QueryParamError(422, `${name} must be an ISO-8601 timestamp`);
  return d.toISOString();
}

/**
 * window_days, window_hours (integers >= 1), since and until (anything Date.parse accepts),
 * workflow_id, workflow_version, run_name and sample_id (strings; "" counts as absent).
 * Both window_days and window_hours → QueryParamError(400, ...). No time field at all → windowDays = 7.
 */
export function historyFilter(q: Record<string, string>): HistoryFilter {
  const windowDays = optionalInt(q, "window_days", 1);
  const windowHours = optionalInt(q, "window_hours", 1);
  const since = timeParam(q, "since");
  const until = timeParam(q, "until");
  if (windowDays !== null && windowHours !== null) {
    throw new QueryParamError(400, "Provide only one of window_days or window_hours, not both.");
  }
  const noTime = windowDays === null && windowHours === null && since === null && until === null;
  return {
    windowDays: noTime ? DEFAULT_WINDOW_DAYS : windowDays,
    windowHours,
    since,
    until,
    workflowId: strParam(q, "workflow_id"),
    workflowVersion: strParam(q, "workflow_version"),
    runName: strParam(q, "run_name"),
    sampleId: strParam(q, "sample_id"),
  };
}

/** The expressions a filter applies to. A null `sampleId` makes a sample_id filter match nothing. */
interface FilterColumns {
  time: string;
  runName: string;
  sampleId: string | null;
  workflowId: string;
  workflowVersion: string;
}

const TASK_COLS: FilterColumns = {
  time: "te.utc_time",
  runName: "te.run_name",
  sampleId: "te.sample_id",
  workflowId: "r.workflow_id",
  workflowVersion: "r.workflow_version",
};

const RUN_COLS: FilterColumns = {
  time: "rl.utc_time",
  runName: "rl.run_name",
  sampleId: null,
  workflowId: "rl.workflow_id",
  workflowVersion: "rl.workflow_version",
};

const NO_FILTER: HistoryFilter = {
  windowDays: null, windowHours: null, since: null, until: null,
  workflowId: null, workflowVersion: null, runName: null, sampleId: null,
};

/** Appends the filter's values to `params` and returns the " and …" fragments that use them. */
function filterSql(f: HistoryFilter, params: unknown[], cols: FilterColumns): string {
  const add = (v: unknown) => `$${params.push(v)}`;
  let sql = "";
  if (f.windowDays !== null) sql += ` and ${cols.time} >= now() - make_interval(days => ${add(f.windowDays)}::int)`;
  if (f.windowHours !== null) sql += ` and ${cols.time} >= now() - make_interval(hours => ${add(f.windowHours)}::int)`;
  if (f.since !== null) sql += ` and ${cols.time} >= ${add(f.since)}::timestamptz`;
  if (f.until !== null) sql += ` and ${cols.time} <= ${add(f.until)}::timestamptz`;
  if (f.workflowId !== null) sql += ` and ${cols.workflowId} = ${add(f.workflowId)}`;
  if (f.workflowVersion !== null) sql += ` and ${cols.workflowVersion} = ${add(f.workflowVersion)}`;
  if (f.runName !== null) sql += ` and ${cols.runName} = ${add(f.runName)}`;
  if (f.sampleId !== null) sql += cols.sampleId === null ? " and false" : ` and ${cols.sampleId} = ${add(f.sampleId)}`;
  return sql;
}

/**
 * Python's `task_executions`: one row per process_completed event, with the run's workflow.
 */
function taskRelation(f: HistoryFilter, params: unknown[], extra = (_params: unknown[]) => ""): string {
  const filter = filterSql(f, params, TASK_COLS);
  return `with x as (
    select te.run_name, te.run_id, te.sample_id, te.task_id, te.task_hash, te.utc_time,
           te.process, te.name, te.status, te.attempt, te.exit_code, te.error_action,
           te.realtime_ms, te.requested_cpus, te.requested_memory_bytes, te.requested_time_ms,
           te.pct_cpu, te.pct_mem, te.peak_rss, te.read_bytes, te.write_bytes, te.rchar, te.wchar,
           r.workflow_id, r.workflow_version
      from task_events te left join runs r on r.run_name = te.run_name
     where te.event = 'process_completed' ${filter}${extra(params)}
  )`;
}

const FAILED = "status in ('FAILED', 'ABORTED')";
/** round(expr, 2) as a float8, so no value comes back as a numeric string. */
const r2 = (expr: string) => `round((${expr})::numeric, 2)::float8`;
const generated = () => new Date().toISOString();

export class ProcessMetrics {
  constructor(private readonly db: Client) {}

  private async rows(sql: string, params: unknown[]): Promise<Row[]> {
    return (await this.db.query(sql, params)).rows;
  }

  /** Runs the statement `build` writes, binding the parameters it pushes. */
  private build(build: (params: unknown[]) => string): Promise<Row[]> {
    const params: unknown[] = [];
    const sql = build(params);
    return this.rows(sql, params);
  }

  async summary(f: HistoryFilter, minSamples: number, limit: number): Promise<Row> {
        const cards = this.build((p) => `${taskRelation(f, p)}
      select
        count(*) as process_completed_rows,
        count(distinct run_id) as distinct_runs,
        (select count(distinct process) from x
          where process not like '%MARK_COMPLETE' and process not like '%FINISHED') as distinct_processes,
        count(*) filter (where status = 'COMPLETED') as success_rows,
        count(*) filter (where ${FAILED}) as failure_rows,
        coalesce(${r2(`100.0 * count(*) filter (where ${FAILED}) / nullif(count(*), 0)`)}, 0) as failure_pct,
        count(*) filter (where attempt > 1) as retried_rows,
        coalesce(${r2("100.0 * count(*) filter (where attempt > 1) / nullif(count(*), 0)")}, 0) as retry_pct,
        coalesce(${r2(`100.0 * count(*) filter (where attempt > 1 and status = 'COMPLETED') /
              nullif(count(*) filter (where attempt > 1), 0)`)}, 0) as retry_success_pct,
        coalesce(${r2(`100.0 * avg(peak_rss / nullif(requested_memory_bytes, 0))
              filter (where peak_rss is not null and requested_memory_bytes is not null and requested_memory_bytes > 0)`)}, 0)
          as memory_efficiency_pct,
        max(utc_time) as latest_process_completed_utc
      from x`);

    const topFailures = this.build((p) => `${taskRelation(f, p)}
      select process,
             count(*) as total_completed,
             count(*) filter (where ${FAILED}) as failed,
             ${r2(`100.0 * count(*) filter (where ${FAILED}) / nullif(count(*), 0)`)} as failure_pct
        from x group by process
      having count(*) >= $${p.push(minSamples)}
       order by failed desc, failure_pct desc, total_completed desc, process collate "C"
       limit $${p.push(limit)}`);

    const topRetries = this.build((p) => `${taskRelation(f, p)}
      select process,
             count(*) as total_completed,
             count(*) filter (where attempt > 1) as retried,
             ${r2("100.0 * count(*) filter (where attempt > 1) / nullif(count(*), 0)")} as retried_pct,
             count(*) filter (where attempt > 1 and status = 'COMPLETED') as retried_success,
             count(*) filter (where attempt > 1 and ${FAILED}) as retried_failed
        from x group by process
      having count(*) >= $${p.push(minSamples)}
       order by retried desc, retried_pct desc, total_completed desc, process collate "C"
       limit $${p.push(limit)}`);

    const topExitCodes = this.build((p) => `${taskRelation(f, p)}
      select exit_code, count(*) as failures
        from (select coalesce(exit_code, '<null>') as exit_code from x where ${FAILED}) failed_tasks
       group by exit_code
       order by failures desc, exit_code collate "C"
       limit $${p.push(limit)}`);

    // Departure 1: the three task events come from task_events, started/completed from the runs payloads.
    const eventMix = this.build((p) => {
      const taskFilter = filterSql(f, p, TASK_COLS);
      const runFilter = filterSql(f, p, RUN_COLS);
      return `with e as (
          select te.event
            from task_events te left join runs r on r.run_name = te.run_name
           where true ${taskFilter}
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
          select event from rl where utc_time is not null ${runFilter}
        ) u group by event order by rows desc, event collate "C"`;
    });

    const [c, tf, tr, ec, em] = await Promise.all([cards, topFailures, topRetries, topExitCodes, eventMix]);
    return {
      generated_at_utc: generated(),
      window_days: f.windowDays,
      cards: c[0],
      event_mix: em,
      top_failures: tf,
      top_retries: tr,
      top_failure_exit_codes: ec,
    };
  }

  async retries(f: HistoryFilter, minSamples: number, limit: number): Promise<Row> {
        const summary = this.build((p) => `${taskRelation(f, p)}
      select
        count(*) as process_completed_rows,
        count(*) filter (where attempt > 1) as retried_rows,
        coalesce(${r2("100.0 * count(*) filter (where attempt > 1) / nullif(count(*), 0)")}, 0) as retried_pct,
        count(*) filter (where attempt > 1 and status = 'COMPLETED') as retry_success_rows,
        count(*) filter (where attempt > 1 and ${FAILED}) as retry_failure_rows,
        coalesce(${r2(`100.0 * count(*) filter (where attempt > 1 and status = 'COMPLETED') /
              nullif(count(*) filter (where attempt > 1), 0)`)}, 0) as retry_success_pct
      from x`);

    const byProcess = this.build((p) => `${taskRelation(f, p)}
      select process,
             count(*) as total_completed,
             count(*) filter (where attempt > 1) as retried,
             ${r2("100.0 * count(*) filter (where attempt > 1) / nullif(count(*), 0)")} as retried_pct,
             count(*) filter (where attempt > 1 and status = 'COMPLETED') as retried_success,
             count(*) filter (where attempt > 1 and ${FAILED}) as retried_failed,
             max(attempt) as max_attempt
        from x group by process
      having count(*) >= $${p.push(minSamples)}
       order by retried desc, retried_pct desc, total_completed desc, process collate "C"
       limit $${p.push(limit)}`);

    const byAttempt = this.build((p) => `${taskRelation(f, p)}
      select attempt,
             count(*) as rows,
             count(*) filter (where status = 'COMPLETED') as success,
             count(*) filter (where ${FAILED}) as failed
        from x group by attempt order by attempt`);

    const [s, bp, ba] = await Promise.all([summary, byProcess, byAttempt]);
    return { generated_at_utc: generated(), window_days: f.windowDays, summary: s[0], by_attempt: ba, by_process: bp };
  }

  async resourcesByAttempt(f: HistoryFilter, minSamples: number, limit: number): Promise<Row> {
    const params: unknown[] = [];
    const GB = "(1024*1024*1024)";
    const rows = await this.rows(
      `${taskRelation(f, params)}
      select process, attempt,
             count(*) as rows,
             count(*) filter (where status = 'COMPLETED') as success,
             count(*) filter (where ${FAILED}) as failed,
             ${r2("avg(requested_cpus)")} as avg_requested_cpus,
             ${r2(`avg(requested_memory_bytes) / ${GB}`)} as avg_requested_memory_gb,
             ${r2("avg(requested_time_ms) / (1000*60)")} as avg_requested_time_min,
             ${r2("avg(pct_cpu)")} as avg_pct_cpu,
             ${r2("percentile_cont(0.95) within group (order by pct_cpu)")} as p95_pct_cpu,
             ${r2("avg(pct_cpu / nullif(requested_cpus * 100, 0)) * 100")} as avg_cpu_efficiency_pct,
             ${r2("avg(pct_mem)")} as avg_pct_mem,
             ${r2("percentile_cont(0.95) within group (order by pct_mem)")} as p95_pct_mem,
             ${r2("avg(peak_rss / nullif(requested_memory_bytes, 0)) * 100")} as avg_memory_efficiency_pct,
             ${r2(`avg(peak_rss) / ${GB}`)} as avg_peak_rss_gb,
             ${r2(`percentile_cont(0.95) within group (order by peak_rss) / ${GB}`)} as p95_peak_rss_gb,
             ${r2(`avg(read_bytes) / ${GB}`)} as avg_read_gb,
             ${r2(`avg(write_bytes) / ${GB}`)} as avg_write_gb
        from x group by process, attempt
      having count(*) >= $${params.push(minSamples)}
       order by rows desc, process collate "C", attempt
       limit $${params.push(limit)}`,
      params,
    );
    return { generated_at_utc: generated(), window_days: f.windowDays, rows };
  }

  async failures(f: HistoryFilter, minSamples: number, limit: number): Promise<Row> {
    const params: unknown[] = [];
    const rows = await this.rows(
      `${taskRelation(f, params)},
      grouped as (
        select process,
               count(*) as total_completed,
               count(*) filter (where status = 'COMPLETED') as success,
               count(*) filter (where ${FAILED}) as failed
          from x group by process
        having count(*) >= $${params.push(minSamples)}
      ),
      fail_exit as (
        select process, exit_code,
               row_number() over (partition by process order by count(*) desc, exit_code collate "C") as rn
          from x where ${FAILED}
         group by process, exit_code
      ),
      fail_action as (
        select process, error_action,
               row_number() over (partition by process order by count(*) desc, error_action collate "C") as rn
          from x where ${FAILED} and error_action is not null
         group by process, error_action
      )
      select g.process, g.total_completed, g.success, g.failed,
             ${r2("100.0 * g.failed / nullif(g.total_completed, 0)")} as failure_pct,
             fe.exit_code as modal_failure_exit_code,
             fa.error_action as modal_error_action
        from grouped g
        left join fail_exit fe on fe.process = g.process and fe.rn = 1
        left join fail_action fa on fa.process = g.process and fa.rn = 1
       order by g.failed desc, failure_pct desc, g.total_completed desc, g.process collate "C"
       limit $${params.push(limit)}`,
      params,
    );
    return { generated_at_utc: generated(), window_days: f.windowDays, rows };
  }

  async failureSignatures(f: HistoryFilter, limit: number): Promise<Row> {
    const params: unknown[] = [];
    const rows = await this.rows(
      `${taskRelation(f, params)}
      select process, exit_code, error_action, count(*) as failures
        from (select process, coalesce(exit_code, '<null>') as exit_code, error_action
                from x where ${FAILED}) failed_tasks
       group by process, exit_code, error_action
       order by failures desc, process collate "C", exit_code collate "C", error_action collate "C" nulls last
       limit $${params.push(limit)}`,
      params,
    );
    return { generated_at_utc: generated(), window_days: f.windowDays, rows };
  }

  async tasks(
    f: HistoryFilter,
    opts: { process: string | null; status: string | null; limit: number; offset: number },
  ): Promise<Row> {
    const params: unknown[] = [];
    const GB = "1073741824.0";
    const order = `utc_time desc, run_name collate "C", task_id collate "C"`;
    const result = await this.rows(
      `${taskRelation(f, params, (p) =>
        (opts.process === null ? "" : ` and te.process = $${p.push(opts.process)}`) +
        (opts.status === null ? "" : ` and te.status = $${p.push(opts.status)}`))}
      select row_number() over (order by ${order}) as telemetry_id,
             run_name, run_id, sample_id, workflow_id, workflow_version, utc_time, process, name, status,
             attempt, task_hash, exit_code, error_action, realtime_ms, requested_cpus,
             requested_memory_bytes / ${GB} as requested_memory_gb,
             pct_cpu, pct_mem,
             peak_rss / ${GB} as peak_rss_gb,
             rchar / ${GB} as read_gb,
             wchar / ${GB} as write_gb,
             count(*) over () as total_count
        from x
       order by ${order}
       limit $${params.push(opts.limit)} offset $${params.push(opts.offset)}`,
      params,
    );
    const total = result.length ? result[0].total_count : 0;
    const rows = result.map(({ total_count: _total, ...row }) => row);
    return { generated_at_utc: generated(), window_days: f.windowDays, total, limit: opts.limit, offset: opts.offset, rows };
  }

  async timeline(f: HistoryFilter, bucket: "hour" | "day" | "week", process: string | null): Promise<Row> {
    const params: unknown[] = [];
    // Python's timeline takes no run_name or sample_id.
    const rows = await this.rows(
      `${taskRelation({ ...f, runName: null, sampleId: null }, params, (p) =>
        process === null ? "" : ` and te.process = $${p.push(process)}`)}
      select date_trunc($${params.push(bucket)}, utc_time, 'UTC') as bucket_start,
             count(*) as total,
             count(*) filter (where status = 'COMPLETED') as success,
             count(*) filter (where ${FAILED}) as failed,
             coalesce(${r2(`100.0 * count(*) filter (where ${FAILED}) / nullif(count(*), 0)`)}, 0) as failure_pct
        from x group by bucket_start order by bucket_start`,
      params,
    );
    return { generated_at_utc: generated(), window_days: f.windowDays, bucket, rows };
  }

  /** null when there is no such collection (404). */
  async cohortFailures(
    collectionId: string,
    opts: { process: string; workflowId: string | null; workflowVersion: string | null; allWorkflows: boolean; limit: number; offset: number },
  ): Promise<Row | null> {
    const known = await this.db.query("select 1 from collections where collection_id = $1", [collectionId]);
    if (known.rowCount === 0) return null;

    // No default window: the drill-down has no time filter.
    const params: unknown[] = [];
    let scope = "";
    if (opts.workflowId !== null) scope += ` and workflow_id = $${params.push(opts.workflowId)}`;
    if (opts.workflowVersion !== null) scope += ` and workflow_version = $${params.push(opts.workflowVersion)}`;
    if (opts.workflowId === null && opts.workflowVersion === null && !opts.allWorkflows) {
      scope = " and (workflow_id, workflow_version) in (select workflow_id, version from workflows where status = 'active')";
    }
    const order = `utc_time desc, run_name collate "C", task_id collate "C"`;
    const cid = params.push(collectionId);
    const proc = params.push(opts.process);
    const relation = taskRelation(NO_FILTER, params);
    const matching = `from x
       where sample_id in (
               -- A task's tag carries the sample_id, or the readset_id for readset-keyed workflows.
               select cs.sample_id from collection_samples cs where cs.collection_id = $${cid}
               union all
               select s.readset_id from collection_samples cs join samples s using (sample_id)
                where cs.collection_id = $${cid} and s.readset_id is not null)
         and ${FAILED} and process = $${proc}${scope}`;
    const matchingParams = [...params];
    const result = await this.rows(
      `${relation}
      select row_number() over (order by ${order}) as telemetry_id,
             sample_id, run_name, utc_time, name as task_name, task_hash, status, exit_code, attempt,
             count(*) over () as total_count
        ${matching}
       order by ${order}
       limit $${params.push(opts.limit)} offset $${params.push(opts.offset)}`,
      params,
    );
    // A page past the last row carries no window count: ask for it alone.
    const total = result.length || opts.offset === 0
      ? (result[0]?.total_count ?? 0)
      : (await this.rows(`${relation} select count(*) as total_count ${matching}`, matchingParams))[0].total_count;
    const rows = result.map(({ total_count: _total, ...row }) => row);
    return { total, limit: opts.limit, offset: opts.offset, rows };
  }
}
