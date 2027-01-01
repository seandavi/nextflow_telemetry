/**
 * ControlStore — the control plane's SQL, on Postgres through Hyperdrive (ADR-0014).
 *
 * This module is the ONE place that writes job and run `status`, as services/transitions.py
 * is on the Python side (the reference implementation, #373); the SQL here does what that
 * code does. Each public method that writes with more than one statement owns its
 * transaction; private helpers run inside the caller's. Reads don't open one: under READ
 * COMMITTED each statement sees its own snapshot anyway, so a page's `total` can disagree
 * with its items while rows are changing.
 *
 * The event routes, the sweep and close-run lock runs, then jobs, then dead_letter. Requeue,
 * reset-running and retire lock dead_letter before jobs. That can't cycle with a closing run,
 * which only takes the letters of in-flight jobs: none of the three waits for such a job
 * while holding its letter. The archive locks jobs first, so it can deadlock with a requeue
 * or reset of the same retired version; Postgres then aborts one, which rolls back whole.
 * A cluster's breaker row is locked last, except by a claim, which locks it first and then
 * takes only a new run and jobs nobody has locked.
 *
 * All stored timestamps come from SQL `now()` (the transaction start time). The Worker's
 * clock is only used to classify rows it has just read.
 */
import type { Client } from "pg";
import { COMPLETION_TIMELINE_SQL, completionTimeline, type TimelineGroup } from "./completion-timeline";
import { pgFloat, pgInt, pgJson, pgText, pgTime, tx } from "./db";
import { canonicalJson, normalizeRuns, readsetIdForRuns } from "./readset";
import type { Env } from "./types";
import { gzip, ndjson, uuidv7 } from "./util";

export type Row = Record<string, any>;

/** Run states that have already had their terminal write; closing again is a no-op. */
const RUN_TERMINAL = ["completed", "failed", "expired"];
/** Job states that are "in flight under a run" and therefore sweepable. */
const JOB_INFLIGHT = ["claimed", "submitted", "running"];
const SWEEP_REASON_DEFAULT = "run completed without MARK_COMPLETE";
/**
 * wrangler.jsonc `triggers.crons`: the deadline sweep and the daily retired-job archive (ADR-0014 §4).
 * They live here, not in index.ts: workerd rejects a non-handler export from the main module.
 */
export const SWEEP_CRON = "* * * * *";
export const ARCHIVE_CRON = "0 6 * * *";
const CLAIM_EXPIRED_REASON = "claim expired without submitted confirmation";
const BACKSTOP_REASON = "no wrapper activity within submit backstop";
const LIVENESS_REASON = "presumed dead: heartbeats stopped";
/** Runs one sweep takes at most; the rest wait for the next minute. */
const SWEEP_RUNS_MAX = 500;
/** Jobs per archive object, as v2. */
export const ARCHIVE_CHUNK = 5_000;
const RUN_FAILED_TASKS_MAX = 200;
const DAEMON_ACTIVE_SECONDS = 120;
const DAEMON_PRUNE_DAYS = 7;
const RUN_STALE_MS = 15 * 60_000;

/**
 * Circuit breaker per cluster (#560). A failed launch is a wrapper that exits non-zero this soon
 * after starting Nextflow, with no sign from Nextflow itself. The numbers are starting points.
 */
const LAUNCH_FAILURE_MAX_SECONDS = 10 * 60;
/** Failed launches one job gets back without using a retry. After that it pays, so a job that breaks launches ends in dead letter. */
const FREE_LAUNCH_FAILURES = 3;
const BREAKER_OPENS_AT = 2;
const BREAKER_WAIT_SECONDS = 30 * 60;
const BREAKER_WAIT_MAX_SECONDS = 4 * 60 * 60;

/** What the end of a run says about launching on its cluster. `unknown`: it ended without the wrapper or Nextflow telling us. */
type Launch = "launched" | "failed" | "unknown";

const BREAKER_COLUMNS = `cluster, state, failed_launches, wait_seconds, opened_at, probe_at, probe_run, reason, updated_at`;

const RUN_COLUMNS = `run_name, run_id, workflow_id, workflow_version, workflow_pk, revision,
  status, executor_job_id, claimed_at, submitted_at, started_at, completed_at,
  last_heartbeat_at, wait_seconds, wrapper_exit_code, last_known_slurm_state, slurm_reason,
  nextflow_log_uploaded_at, cluster, agent_id`;

const COLLECTIONS_OF = (x: string) =>
  `coalesce((select array_agg(cs.collection_id order by cs.collection_id) from collection_samples cs where cs.sample_id = ${x}), '{}')`;

const SAMPLE_COLUMNS = `s.id, s.sample_id, s.readset_id, s.ncbi_accession, s.biosample_id,
  s.metadata, ${COLLECTIONS_OF("s.sample_id")} as collections, s.created_at, s.updated_at`;

/** Python `_RECONCILE_SQL`, verbatim. */
const RECONCILE_SQL = `
  insert into jobs (sample_id, workflow_pk, workflow_id, workflow_version, status, retry_count)
  select s.sample_id, w.id, w.workflow_id, w.version, 'pending', 0
    from workflows w cross join samples s
   where w.status = 'active'
     and (w.collections is null or exists (
           select 1 from collection_samples cs
            where cs.sample_id = s.sample_id and cs.collection_id = any(w.collections)))
     and (w.sample_key = 'sample_id'
          or s.id in (select min(id) from samples where readset_id is not null group by readset_id))
  on conflict (sample_id, workflow_pk) do nothing`;

/** Python `_LEADERBOARD`. */
const LEADERBOARD_SQL = `
  with m as (
    select cs.collection_id, j.sample_id, j.status, j.completed_at
      from collection_samples cs
      join jobs j on j.sample_id = cs.sample_id
      join workflows w on w.id = j.workflow_pk and w.status = 'active')
  select c.collection_id, c.source, c.label,
         (select count(*) from collection_samples x where x.collection_id = c.collection_id) as sample_count,
         count(distinct m.sample_id) filter (where m.status = 'completed') as samples_completed,
         count(distinct m.sample_id) filter (where m.status = 'failed') as samples_failed,
         count(distinct m.sample_id) filter (where m.status in ('claimed','submitted','running')) as samples_running,
         max(m.completed_at) filter (where m.status = 'completed') as last_completed_at
    from collections c left join m on m.collection_id = c.collection_id
   group by c.collection_id`;

const RUNNING_PROCESSES_SQL = `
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
   order by process`;

/** Tables /admin/reset empties, with the row counts it reports. */
const RESET_TABLES = ["task_events", "dead_letter", "jobs", "runs", "collection_samples", "collections",
  "readset_runs", "samples", "workflows", "daemons", "submissions", "deadline_sweep", "cluster_breakers"];

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (part: number, whole: number) => (whole ? round2((100 * part) / whole) : 0);
const asObject = (v: unknown): Row => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});

const BULK_CHUNK_ROWS = 5_000;
const READSET_CONFLICTS_MAX = 20;

/** One sample registration: the POST /samples body, a bulk NDJSON row, or an ENA sample. */
export interface SampleRow {
  sample_id: string;
  ncbi_accession: string;
  biosample_id?: string | null;
  metadata?: Record<string, unknown> | null;
  collection?: string | null;
}

/** `collections.source` for a new collection id (one rule for every registration path). */
export function collectionSource(collectionId: string): "bioproject" | "sra_study" | "manual" {
  return collectionId.startsWith("PRJ") ? "bioproject" : /^[DES]RP\d+$/.test(collectionId) ? "sra_study" : "manual";
}

export interface BulkRegistered {
  received: number;
  samples_inserted: number;
  samples_updated: number;
  collections_created: number;
  memberships_added: number;
  readset_runs_added: number;
}
export interface SubmissionCounts {
  samples_found: number;
  samples_added: number;
  samples_existing: number;
}
export interface DeadLetterFilter {
  workflow_pk?: number | null;
  collection?: string | null;
  job_ids?: number[] | null;
}

interface PreparedRows {
  received: number;
  samples: Array<{ sample_id: string; readset_id: string | null; ncbi_accession: string; biosample_id: string | null; metadata: Record<string, unknown> }>;
  collections: string[];
  memberships: Array<{ collection_id: string; sample_id: string }>;
  readsetRuns: Array<{ run: string; readset_id: string }>;
}

function* chunks<T>(items: T[]): Generator<T[]> {
  for (let i = 0; i < items.length; i += BULK_CHUNK_ROWS) yield items.slice(i, i + BULK_CHUNK_ROWS);
}

export interface DeadlinePolicy {
  claimTtlSeconds: number;
  submitBackstopSeconds: number;
  livenessSeconds: number;
}

/** CLAIM_TTL_MINUTES×60 (default 5), SUBMIT_BACKSTOP_HOURS×3600 (default 48), LIVENESS_MINUTES×60 (default 10). */
export function deadlinePolicy(env: Env): DeadlinePolicy {
  const n = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && v !== undefined && v !== "" ? Number(v) : d);
  return {
    claimTtlSeconds: n(env.CLAIM_TTL_MINUTES, 5) * 60,
    submitBackstopSeconds: n(env.SUBMIT_BACKSTOP_HOURS, 48) * 3600,
    livenessSeconds: n(env.LIVENESS_MINUTES, 10) * 60,
  };
}

export interface SweepResult {
  skipped: boolean; // another sweep holds the deadline_sweep row
  gap_seconds: number | null; // since the previous sweep; null on the first
  shifted: number; // runs whose deadlines the outage grace pushed out
  expired_claims: number;
  backstop_failures: number;
  liveness_failures: number;
  errors: number; // runs whose transition threw; they keep their deadline
}

export interface ArchiveResult {
  workflows_archived: number;
  jobs_archived: number;
}

/** A registration that names a run already owned by another readset (the readset_runs primary key). */
export class ReadsetConflict extends Error {
  constructor(readonly runs: string[]) {
    super(runs.join(", "));
  }
}

/**
 * Derived run state. Ported verbatim from v1 routers/runs.py `_classify_run`
 * — the two shapes worth naming are a driver that exited non-zero
 * (`wrapper-failed`) and a run that ended without ever uploading its
 * .nextflow.log (`ended-no-log`, the signature of a hard-killed allocation).
 */
export function classifyRun(row: Row, now: number = Date.now()): string {
  const wec = row.wrapper_exit_code;
  if (wec != null && wec !== 0) return "wrapper-failed";
  if (JOB_INFLIGHT.includes(row.status as string)) {
    // No wrapper heartbeat yet: the batch is waiting in the scheduler queue,
    // which can take days. The submit backstop closes it if it never starts.
    if (row.status !== "running" && row.last_heartbeat_at == null) return "queued";
    const hb = row.last_heartbeat_at ?? row.submitted_at ?? row.claimed_at;
    if (hb && now - new Date(hb).getTime() > RUN_STALE_MS) return "stalled";
    return "active";
  }
  if (row.nextflow_log_uploaded_at == null) return "ended-no-log";
  return (row.status as string) ?? "unknown";
}

/** Python fleet.with_activity: `is_active`, and a silent daemon reads `stale` (never stored). */
export function withActivity(row: Row, now: number = Date.now()): Row {
  const stopped = row.status === "stopped";
  const is_active = !stopped && now - new Date(row.last_seen_at).getTime() < DAEMON_ACTIVE_SECONDS * 1000;
  return { ...row, is_active, status: is_active || stopped ? row.status : "stale" };
}

export class ControlStore {
  constructor(
    private readonly db: Client,
    private readonly policy: DeadlinePolicy,
  ) {}

  private async rows(text: string, values: unknown[] = []): Promise<Row[]> {
    return (await this.db.query(text, values)).rows as Row[];
  }
  private async first(text: string, values: unknown[] = []): Promise<Row | null> {
    return (await this.rows(text, values))[0] ?? null;
  }
  private async count(text: string, values: unknown[] = []): Promise<number> {
    return (await this.db.query(text, values)).rowCount ?? 0;
  }

  // ==================================================================
  // Samples (Python registry.py)
  // ==================================================================

  async registerSample(req: SampleRow): Promise<Row> {
    const acc = normalizeRuns(req.ncbi_accession);
    const rs = await readsetIdForRuns(acc);
    await tx(this.db, async () => {
      if (rs) {
        const clash = await this.rows(
          `select run_accession from readset_runs
            where run_accession = any($1::text[]) and readset_id <> $2 order by run_accession limit 20`,
          [acc.split(";"), rs],
        );
        if (clash.length) throw new ReadsetConflict(clash.map((r) => r.run_accession));
      }
      await this.db.query(
        `insert into samples (sample_id, readset_id, ncbi_accession, biosample_id, metadata)
         values ($1, $2, $3, $4, $5::jsonb)
         on conflict (sample_id) do update set
           readset_id = excluded.readset_id, ncbi_accession = excluded.ncbi_accession,
           biosample_id = excluded.biosample_id, metadata = excluded.metadata, updated_at = now()`,
        [req.sample_id, rs, acc, req.biosample_id ?? null, pgJson(req.metadata ?? {})],
      );
      if (req.collection) {
        // One membership write seam (ADR-0005): collection rows are the truth, never a metadata key.
        const source = collectionSource(req.collection);
        await this.db.query(
          `insert into collections (collection_id, source) values ($1, $2)
           on conflict (collection_id) do update set updated_at = now()`,
          [req.collection, source],
        );
        await this.db.query(
          `insert into collection_samples (collection_id, sample_id) values ($1, $2) on conflict do nothing`,
          [req.collection, req.sample_id],
        );
      }
      if (rs) {
        await this.db.query(
          `insert into readset_runs (run_accession, readset_id)
           select unnest($1::text[]), $2::text on conflict do nothing`,
          [acc.split(";"), rs],
        );
      }
    });
    return (await this.getSample(req.sample_id))!;
  }

  // ---- bulk and submission registration (#445): one core, run inside the caller's transaction ----

  /** Python's staging step: last row per sample_id wins; readset ids and readset_runs from the kept rows. */
  private static async prepare(rows: SampleRow[]): Promise<PreparedRows> {
    const last = new Map<string, SampleRow>();
    for (const r of rows) last.set(r.sample_id, r);
    const samples: PreparedRows["samples"] = [];
    const readsetRuns = new Map<string, { run: string; readset_id: string }>();
    for (const r of last.values()) {
      const acc = normalizeRuns(r.ncbi_accession);
      const readset_id = await readsetIdForRuns(acc);
      samples.push({ sample_id: r.sample_id, readset_id, ncbi_accession: acc, biosample_id: r.biosample_id ?? null, metadata: r.metadata ?? {} });
      if (readset_id) for (const run of acc.split(";")) readsetRuns.set(`${run}\0${readset_id}`, { run, readset_id });
    }
    const memberships = new Map<string, { collection_id: string; sample_id: string }>();
    for (const r of rows) if (r.collection) memberships.set(`${r.collection}\0${r.sample_id}`, { collection_id: r.collection, sample_id: r.sample_id });
    return {
      received: rows.length,
      samples,
      collections: [...new Set([...memberships.values()].map((m) => m.collection_id))],
      memberships: [...memberships.values()],
      readsetRuns: [...readsetRuns.values()],
    };
  }

  /** Runs that two readsets in the batch claim, or that the database already assigns to another readset. */
  private async readsetConflicts(p: PreparedRows): Promise<string[]> {
    const conflicts = new Set<string>();
    const seen = new Map<string, Set<string>>();
    for (const { run, readset_id } of p.readsetRuns) {
      const ids = seen.get(run) ?? new Set<string>();
      ids.add(readset_id);
      seen.set(run, ids);
      if (ids.size > 1) conflicts.add(run);
    }
    for (const chunk of chunks(p.readsetRuns)) {
      const clash = await this.rows(
        `select x.run_accession from readset_runs x
           join jsonb_to_recordset($1::jsonb) as s(run text, readset_id text) on x.run_accession = s.run
          where x.readset_id <> s.readset_id`,
        [pgJson(chunk)],
      );
      for (const r of clash) conflicts.add(r.run_accession);
    }
    return [...conflicts].sort().slice(0, READSET_CONFLICTS_MAX);
  }

  private async upsertPrepared(p: PreparedRows, keepExisting: boolean): Promise<BulkRegistered> {
    let inserted = 0;
    let updated = 0;
    for (const chunk of chunks(p.samples)) {
      const head = `insert into samples (sample_id, readset_id, ncbi_accession, biosample_id, metadata)
        select x.sample_id, x.readset_id, x.ncbi_accession, x.biosample_id, coalesce(x.metadata, '{}'::jsonb)
          from jsonb_to_recordset($1::jsonb)
            as x(sample_id text, readset_id text, ncbi_accession text, biosample_id text, metadata jsonb)`;
      if (keepExisting) {
        inserted += (await this.rows(`${head} on conflict (sample_id) do nothing returning sample_id`, [pgJson(chunk)])).length;
      } else {
        const res = await this.rows(
          `${head} on conflict (sample_id) do update set
             readset_id = excluded.readset_id, ncbi_accession = excluded.ncbi_accession,
             biosample_id = excluded.biosample_id, metadata = excluded.metadata, updated_at = now()
           returning (xmax = 0) as inserted`,
          [pgJson(chunk)],
        );
        const n = res.filter((r) => r.inserted).length;
        inserted += n;
        updated += res.length - n;
      }
    }
    let collections_created = 0;
    if (p.collections.length) {
      const res = await this.rows(
        `insert into collections (collection_id, source)
         select x.collection_id, x.source from jsonb_to_recordset($1::jsonb) as x(collection_id text, source text)
         on conflict (collection_id) do update set updated_at = now()
         returning (xmax = 0) as inserted`,
        [pgJson(p.collections.map((collection_id) => ({ collection_id, source: collectionSource(collection_id) })))],
      );
      collections_created = res.filter((r) => r.inserted).length;
    }
    let memberships_added = 0;
    for (const chunk of chunks(p.memberships)) {
      memberships_added += await this.count(
        `insert into collection_samples (collection_id, sample_id)
         select x.collection_id, x.sample_id from jsonb_to_recordset($1::jsonb) as x(collection_id text, sample_id text)
         on conflict do nothing`,
        [pgJson(chunk)],
      );
    }
    let readset_runs_added = 0;
    for (const chunk of chunks(p.readsetRuns)) {
      readset_runs_added += await this.count(
        `insert into readset_runs (run_accession, readset_id)
         select x.run, x.readset_id from jsonb_to_recordset($1::jsonb) as x(run text, readset_id text)
         on conflict do nothing`,
        [pgJson(chunk)],
      );
    }
    return { received: p.received, samples_inserted: inserted, samples_updated: updated, collections_created, memberships_added, readset_runs_added };
  }

  /** POST /samples/bulk: all rows in one transaction, or none (a readset conflict throws ReadsetConflict). */
  async registerSamples(rows: SampleRow[]): Promise<BulkRegistered> {
    const p = await ControlStore.prepare(rows);
    return tx(this.db, async () => {
      const conflicts = await this.readsetConflicts(p);
      if (conflicts.length) throw new ReadsetConflict(conflicts);
      return this.upsertPrepared(p, false);
    });
  }

  /** Dry-run counts for a submission: read only, and the readset conflicts a real run would hit. */
  async previewSubmission(rows: SampleRow[]): Promise<SubmissionCounts & { conflicts: string[] }> {
    const p = await ControlStore.prepare(rows);
    const existing = (await this.first(`select count(*) as n from samples where sample_id = any($1::text[])`, [
      p.samples.map((s) => s.sample_id),
    ]))!.n as number;
    const found = p.samples.length;
    return { samples_found: found, samples_added: found - existing, samples_existing: existing, conflicts: await this.readsetConflicts(p) };
  }

  /** A real submission: the samples, collection, memberships, readset runs and the `succeeded` row, in one transaction. Existing samples keep their rows. */
  async createSubmission(
    sub: { submission_id: string; accession: string; collection_id: string; source: string; submitted_by: string },
    rows: SampleRow[],
  ): Promise<SubmissionCounts> {
    const p = await ControlStore.prepare(rows);
    return tx(this.db, async () => {
      const conflicts = await this.readsetConflicts(p);
      if (conflicts.length) throw new ReadsetConflict(conflicts);
      const r = await this.upsertPrepared(p, true);
      const found = p.samples.length;
      await this.db.query(
        `insert into submissions (submission_id, method, accession, collection_id, source, type, submitted_by, status,
                                  samples_found, samples_added, samples_existing, error, metadata_, created_at)
         values ($1, 'ena_accession', $2, $3, $4, 'project', $5, 'succeeded', $6, $7, $8, null, null, now())`,
        [sub.submission_id, sub.accession, sub.collection_id, sub.source, sub.submitted_by, found, r.samples_inserted, found - r.samples_inserted],
      );
      return { samples_found: found, samples_added: r.samples_inserted, samples_existing: found - r.samples_inserted };
    });
  }

  /** Python `_record_failure`: a failed attempt is still on record. Runs outside any transaction. */
  async recordFailedSubmission(sub: { submission_id: string; accession: string; collection_id: string; submitted_by: string; error: string }): Promise<void> {
    await this.db.query(
      `insert into submissions (submission_id, method, accession, collection_id, source, type, submitted_by, status,
                                samples_found, samples_added, samples_existing, error, metadata_, created_at)
       values ($1, 'ena_accession', $2, $3, null, null, $4, 'failed', null, null, null, $5, null, now())`,
      [sub.submission_id, sub.accession, sub.collection_id, sub.submitted_by, sub.error],
    );
  }

  async getSubmission(id: string): Promise<Row | null> {
    return this.first(`select * from submissions where submission_id = $1`, [id]);
  }

  /** By either id: the md5 `sample_id` or the readset id (ADR-0007). */
  async getSample(id: string): Promise<Row | null> {
    const col = id.startsWith("RS.") ? "readset_id" : "sample_id";
    return this.first(`select ${SAMPLE_COLUMNS} from samples s where s.${col} = $1 order by s.id limit 1`, [id]);
  }

  async getSampleByRun(run: string): Promise<Row | null> {
    return this.first(
      `select ${SAMPLE_COLUMNS} from samples s join readset_runs r on r.readset_id = s.readset_id
        where r.run_accession = $1 order by s.id limit 1`,
      [run],
    );
  }

  async getSamplesByBiosample(id: string): Promise<Row[]> {
    return this.rows(`select ${SAMPLE_COLUMNS} from samples s where s.biosample_id = $1 order by s.created_at desc`, [id]);
  }

  async listSamples(opts: { limit: number; offset: number; search?: string | null; collection?: string | null }) {
    const where: string[] = [];
    const args: unknown[] = [];
    let from = "samples s";
    if (opts.collection) {
      from += " join collection_samples cs on cs.sample_id = s.sample_id";
      args.push(opts.collection);
      where.push(`cs.collection_id = $${args.length}`);
    }
    if (opts.search) {
      args.push(`%${opts.search}%`);
      where.push(`(s.sample_id ilike $${args.length} or s.readset_id ilike $${args.length})`);
    }
    const w = where.length ? `where ${where.join(" and ")}` : "";
    const total = (await this.first(`select count(*) as n from ${from} ${w}`, args))!.n as number;
    const items = await this.rows(
      `select ${SAMPLE_COLUMNS} from ${from} ${w} order by s.id limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, opts.limit, opts.offset],
    );
    return { items, total };
  }

  async collectionFacets() {
    const total = (await this.first(`select count(*) as n from samples`))!.n as number;
    const collections = await this.rows(
      `select collection_id as collection, count(*) as count
         from collection_samples group by 1 order by count desc, collection_id`,
    );
    return { total, collections };
  }

  // ==================================================================
  // Workflows (Python registry.py)
  // ==================================================================

  async registerWorkflow(req: {
    workflow_id: string;
    version: string;
    repository_url: string;
    revision: string;
    manifest_version?: string | null;
    max_retries?: number;
    description?: string | null;
    params?: Record<string, string | number | boolean>;
    collections?: string[] | null;
  }): Promise<{ workflow: Row; conflict: boolean }> {
    return tx(this.db, async () => {
      const existing = await this.first(`select * from workflows where workflow_id = $1 and version = $2`, [
        req.workflow_id,
        req.version,
      ]);
      // Params are the output contract (ADR-0004, ADR-0010): a registered version keeps its params.
      if (existing && canonicalJson(existing.params) !== canonicalJson(req.params ?? {})) {
        return { workflow: existing, conflict: true };
      }
      const workflow = (await this.first(
        // New registrations are readset-keyed (ADR-0007). sample_key and params are never
        // updated on conflict: they name the output folders. Omitted collections keep the
        // registration's scope; an explicit null means all samples.
        `insert into workflows (workflow_id, version, repository_url, revision, manifest_version,
                                max_retries, description, params, collections, status, sample_key)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::varchar[], 'active', 'readset_id')
         on conflict (workflow_id, version) do update set
           repository_url = excluded.repository_url, revision = excluded.revision,
           manifest_version = excluded.manifest_version, max_retries = excluded.max_retries,
           description = excluded.description,
           collections = case when $10::boolean then excluded.collections else workflows.collections end,
           updated_at = now()
         returning *`,
        [
          req.workflow_id,
          req.version,
          req.repository_url,
          req.revision,
          req.manifest_version ?? null,
          req.max_retries ?? 3,
          req.description ?? null,
          pgJson(req.params ?? {}),
          req.collections ?? null,
          "collections" in req,
        ],
      ))!;
      return { workflow, conflict: false };
    });
  }

  async listWorkflows(status: string | null): Promise<Row[]> {
    return status
      ? this.rows(`select * from workflows where status = $1 order by workflow_id, version`, [status])
      : this.rows(`select * from workflows order by workflow_id, version`);
  }

  async getWorkflow(pk: number): Promise<Row | null> {
    return this.first(`select * from workflows where id = $1`, [pk]);
  }

  /** Retiring deletes the version's still-pending jobs (and their dead letters); in-flight jobs finish. */
  async updateWorkflowStatus(pk: number, status: string): Promise<Row | null> {
    return tx(this.db, async () => {
      const row = await this.first(`update workflows set status = $2, updated_at = now() where id = $1 returning *`, [pk, status]);
      if (row && status === "retired") {
        await this.db.query(
          `delete from dead_letter where job_id in (select id from jobs where workflow_pk = $1 and status = 'pending')`,
          [pk],
        );
        await this.db.query(`delete from jobs where workflow_pk = $1 and status = 'pending'`, [pk]);
      }
      return row;
    });
  }

  async updateWorkflowRevision(pk: number, revision: string): Promise<Row | null> {
    return this.first(`update workflows set revision = $2, updated_at = now() where id = $1 returning *`, [pk, revision]);
  }

  async jobSummary(pk: number): Promise<Row | null> {
    const wf = await this.getWorkflow(pk);
    if (!wf) return null;
    const counts: Row = {};
    for (const r of await this.rows(`select status, count(*) as n from jobs where workflow_pk = $1 group by status`, [pk])) {
      counts[r.status] = r.n;
    }
    const dead = (await this.first(
      `select count(*) as n from dead_letter dl join jobs j on j.id = dl.job_id where j.workflow_pk = $1`,
      [pk],
    ))!.n as number;
    const g = (k: string) => (counts[k] as number) ?? 0;
    const total = Object.values(counts).reduce((a: number, b: any) => a + b, 0);
    return {
      workflow_pk: pk,
      workflow_id: wf.workflow_id,
      version: wf.version,
      total,
      pending: g("pending"),
      claimed: g("claimed"),
      submitted: g("submitted"),
      running: g("running"),
      completed: g("completed"),
      failed: g("failed"),
      dead_letter: dead,
      completion_pct: pct(g("completed"), total),
    };
  }

  /**
   * One registration's jobs in id order, keyset-paged on the job id (`after`). The output
   * ETL reads every completed job per registration through this (#228). `sample_key` is the
   * id the job was dispatched (and published) under; the left join keeps a job listed if its
   * sample row is gone.
   */
  async listJobs(pk: number, opts: { status?: string | null; after: number; limit: number }): Promise<Row[]> {
    const args: unknown[] = [pk, opts.after];
    let statusFilter = "";
    if (opts.status) {
      args.push(opts.status);
      statusFilter = `and j.status = $3`;
    }
    args.push(opts.limit);
    return this.rows(
      `select j.id as job_id,
              case when w.sample_key = 'readset_id' then s.readset_id else j.sample_id end as sample_key,
              j.status, j.completed_at, j.failure_reason, s.sample_id, s.readset_id, s.ncbi_accession,
              ${COLLECTIONS_OF("j.sample_id")} as collections
         from jobs j join workflows w on w.id = j.workflow_pk
              left join samples s on s.sample_id = j.sample_id
        where j.workflow_pk = $1 and j.id > $2 ${statusFilter}
        order by j.id limit $${args.length}`,
      args,
    );
  }

  // ==================================================================
  // Transitions (Python transitions.py)
  // ==================================================================

  /** One pending job per (sample or readset) x active workflow; returns the rows created. */
  async reconcileJobs(): Promise<number> {
    return this.count(RECONCILE_SQL);
  }

  /**
   * Operator priority (#420): every pending job whose sample is in the collection, optionally of
   * one registration. Returns the jobs matched, or null for an unknown collection or workflow.
   */
  async setJobPriority(collectionId: string, priority: number, workflowPk: number | null): Promise<number | null> {
    if (!(await this.first(`select 1 from collections where collection_id = $1`, [collectionId]))) return null;
    if (workflowPk !== null && !(await this.first(`select 1 from workflows where id = $1`, [workflowPk]))) return null;
    return this.count(
      `update jobs set priority = $1
        where status = 'pending' and ($2::int is null or workflow_pk = $2::int)
          and sample_id in (select sample_id from collection_samples where collection_id = $3)`,
      [priority, workflowPk, collectionId],
    );
  }

  /**
   * Claim up to `limit` pending jobs of ONE workflow version and mint a run. The version comes
   * from the pending job with the highest priority, then the oldest created_at, then the
   * lowest id, across the requested workflows (#373 departure 3). `claimant` is stored on the
   * run (#559); daemons older than that send neither field.
   *
   * A cluster whose breaker is open gets no batch and the reason in `refused` (#560). When its
   * wait is over it gets one job as a probe: the one with the fewest failed launches, so a job
   * that breaks launches itself can't keep the breaker open.
   */
  async claimBatch(
    limit: number,
    workflowIds: string[] | null,
    workflowVersion: string | null,
    claimant: { cluster: string | null; agent_id: string | null },
  ) {
    return tx(this.db, async () => {
      const gate = claimant.cluster === null ? { refused: null, probe: false } : await this.breakerGate(claimant.cluster);
      if (gate.refused !== null) return { batch: null, refused: gate.refused };
      const none = { batch: null, refused: null };
      const probeOrder = gate.probe ? "j.launch_failures, " : "";
      const pick = await this.first(
        `select j.workflow_pk from jobs j join workflows w on w.id = j.workflow_pk
          where j.status = 'pending' and w.status = 'active'
            and ($1::text[] is null or j.workflow_id = any($1::text[]))
            and ($2::text is null or j.workflow_version = $2)
          order by ${probeOrder}j.priority desc, j.created_at, j.id
          limit 1 for update of j skip locked`,
        [workflowIds?.length ? workflowIds : null, workflowVersion],
      );
      if (!pick) return none;
      const workflowPk = pick.workflow_pk as number;
      const taken = await this.rows(
        `select j.id, j.sample_id from jobs j where j.status = 'pending' and j.workflow_pk = $1
          order by ${probeOrder}j.priority desc, j.created_at, j.id limit $2 for update skip locked`,
        [workflowPk, gate.probe ? 1 : limit],
      );
      if (!taken.length) return none;
      const wf = (await this.first(`select * from workflows where id = $1`, [workflowPk]))!;

      const runName = "r" + uuidv7();
      await this.db.query(
        `insert into runs (run_name, workflow_id, workflow_version, workflow_pk, revision, status, claimed_at, claim_expires_at, cluster, agent_id)
         values ($1, $2, $3, $4, $5, 'claimed', now(), now() + make_interval(secs => $6::float8), $7, $8)`,
        [runName, wf.workflow_id, wf.version, workflowPk, wf.revision, this.policy.claimTtlSeconds, claimant.cluster, claimant.agent_id],
      );
      await this.db.query(`update jobs set status = 'claimed', run_name = $1 where id = any($2::int[])`, [
        runName,
        taken.map((t) => t.id),
      ]);
      if (gate.probe) {
        await this.db.query(`update cluster_breakers set probe_run = $2, updated_at = now() where cluster = $1`, [claimant.cluster, runName]);
      }
      const samples = new Map(
        (
          await this.rows(
            `select sample_id, readset_id, ncbi_accession, metadata from samples where sample_id = any($1::text[])`,
            [taken.map((t) => t.sample_id)],
          )
        ).map((s) => [s.sample_id as string, s]),
      );
      const key = wf.sample_key === "readset_id" ? "readset_id" : "sample_id";
      const batch = {
        run_name: runName,
        workflow_id: wf.workflow_id,
        workflow_version: wf.version,
        workflow_pk: workflowPk,
        repository_url: wf.repository_url,
        revision: wf.revision,
        params: wf.params,
        // `sample_id` is the key the pipeline gets (metadata.tsv -> meta.sample -> output folder
        // -> MARK_COMPLETE tag): the registration's sample_key.
        jobs: taken.map((t) => ({
          sample_id: samples.get(t.sample_id)?.[key],
          ncbi_accession: samples.get(t.sample_id)?.ncbi_accession ?? null,
          metadata: samples.get(t.sample_id)?.metadata ?? {},
        })),
      };
      return { batch, refused: null };
    });
  }

  /** claimed -> submitted. Returns false when the run is unknown or already past `claimed`. */
  async markSubmitted(runName: string, executorJobId: string | null): Promise<boolean> {
    return tx(this.db, () => this.submit(runName, executorJobId));
  }

  async runExists(runName: string): Promise<boolean> {
    return (await this.first(`select 1 from runs where run_name = $1`, [runName])) !== null;
  }

  /** Python `apply_weblog_event`, plus the raw run payloads and the typed task history. */
  async applyWeblogEvent(body: Row): Promise<void> {
    const runName = pgText(body.runName || body.run_name) ?? "";
    if (!runName) return;
    const event = pgText(body.event) ?? "";
    const trace = body.trace !== null && typeof body.trace === "object" && !Array.isArray(body.trace) ? (body.trace as Row) : null;
    // The pipeline tags every process with a bare "${meta.sample}"; the historical
    // "sample_id:run_name" form is tolerated by taking the head.
    const sampleId = pgText(trace?.tag)?.split(":")[0] || null;
    const taskId =
      trace && (event === "process_submitted" || event === "process_started" || event === "process_completed")
        ? pgText(trace.task_id)
        : null;
    const completes =
      event === "process_completed" &&
      (pgText(trace?.process) ?? "").endsWith("MARK_COMPLETE") &&
      trace?.status === "COMPLETED"
        ? sampleId
        : null;
    await tx(this.db, async () => {
      // Asked before completeSample: this can lock the run, and runs lock before jobs.
      const firstSign = (taskId !== null || completes !== null) && (await this.launchIsNews(runName));
      if (event === "started") {
        await this.markRunning(runName, pgText(body.runId ?? body.run_id));
        await this.db.query(`update runs set started_payload = $2::jsonb where run_name = $1`, [runName, pgJson(body)]);
      } else if (completes !== null) {
        // Marked complete the moment the sentinel lands, not at run close, so dashboards move in real time.
        const accepted = await this.completeSample(runName, completes);
        if (firstSign && accepted && taskId === null) {
          // nf-client's shutdown watchdog replays it without a task_id, so that the original can still
          // land. With no task row to show the launch, started_at does; a late `started` overwrites it.
          await this.db.query(`update runs set started_at = now() where run_name = $1`, [runName]);
          await this.launched(runName);
        }
      }
      if (trace && taskId !== null) {
        await this.insertTaskEvent(runName, event, body, trace, sampleId, taskId);
        if (firstSign) await this.launched(runName); // `started` was lost, or is late
      }
      if (event === "completed") {
        await this.db.query(`update runs set completed_payload = $2::jsonb where run_name = $1`, [runName, pgJson(body)]);
        // Nextflow sends `completed` for failed runs too; success and the reason are in metadata.workflow.
        const wf = asObject(asObject(body.metadata).workflow);
        if (wf.success === false) {
          const why =
            [wf.errorMessage, wf.errorReport].map(pgText).find((s) => s !== null) ?? "nextflow reported success=false";
          await this.close(runName, "failed", why.slice(0, 1000), "launched");
        } else {
          await this.close(runName, "completed", null, "launched");
        }
      }
    });
  }

  /** Python `apply_run_event`: the state changes of one wrapper or daemon event. */
  async applyRunEvent(runName: string, ev: Row, opts: { nextflowLogUploaded: boolean }): Promise<void> {
    await tx(this.db, async () => {
      if (opts.nextflowLogUploaded) {
        await this.db.query(`update runs set nextflow_log_uploaded_at = now() where run_name = $1`, [runName]);
      }
      switch (ev.type) {
        case "wrapper_started":
          await this.submit(runName, null);
          await this.refreshLiveness(runName);
          break;
        case "heartbeat":
          await this.refreshLiveness(runName);
          break;
        case "pre_nextflow": {
          const wait = pgInt(ev.wait_seconds);
          if (wait !== null) await this.db.query(`update runs set wait_seconds = $2 where run_name = $1`, [runName, wait]);
          break;
        }
        case "slurm_state":
          await this.db.query(`update runs set last_known_slurm_state = $2, slurm_reason = $3 where run_name = $1`, [
            runName,
            pgText(ev.state),
            pgText(ev.reason),
          ]);
          break;
        case "wrapper_exited": {
          const code = pgInt(ev.exit_code);
          await this.db.query(`update runs set wrapper_exit_code = $2 where run_name = $1`, [runName, code]);
          const launch = code === 0 ? "launched" : await this.failedWrapperLaunch(runName, pgInt(ev.duration_seconds));
          await this.close(runName, code === 0 ? "completed" : "failed", code === 0 ? null : `wrapper exited ${code}`, launch);
          break;
        }
      }
    });
  }

  /** Close the run (if open) and sweep its in-flight jobs. Returns null for an unknown run. */
  async closeRun(
    runName: string,
    terminal: "completed" | "failed",
    reason: string | null,
  ): Promise<{ already_closed: boolean; swept: number } | null> {
    return tx(this.db, () => this.close(runName, terminal, reason, "unknown"));
  }

  /** Dead letters, newest first, with the job, readset and collections they belong to (Python `list_dead_letter`). */
  async listDeadLetter(f: { workflow_pk: number | null; collection: string | null; resolved: boolean | null; limit: number; offset: number }): Promise<{ items: Row[]; total: number }> {
    const from = `from dead_letter d join jobs j on j.id = d.job_id left join samples s on s.sample_id = d.sample_id
      where ($1::int is null or j.workflow_pk = $1)
        and ($2::text is null or exists (select 1 from collection_samples cs where cs.sample_id = d.sample_id and cs.collection_id = $2))
        and ($3::boolean is null or (d.resolved_at is not null) = $3)`;
    const filters = [f.workflow_pk, f.collection, f.resolved];
    const total = (await this.first(`select count(*) as n ${from}`, filters))!.n as number;
    const items = await this.rows(
      `select d.id, d.job_id, j.workflow_pk, d.workflow_id, d.workflow_version, d.sample_id, s.readset_id,
              ${COLLECTIONS_OF("d.sample_id")} as collections, d.run_name, d.reason, d.created_at, d.resolved_at,
              j.status as job_status, j.retry_count
         ${from} order by d.created_at desc, d.id desc limit $4 offset $5`,
      [...filters, f.limit, f.offset],
    );
    return { items, total };
  }

  /** Resolve the matching unresolved dead letters and return their still-failed jobs to pending. No filters: all of them. */
  async requeueDeadLetter(f: DeadLetterFilter = {}): Promise<number> {
    return tx(this.db, async () => {
      const matched = await this.rows(
        `select d.id, d.job_id from dead_letter d join jobs j on j.id = d.job_id
          where d.resolved_at is null
            and ($1::int is null or j.workflow_pk = $1)
            and ($2::text is null or exists (select 1 from collection_samples cs where cs.sample_id = d.sample_id and cs.collection_id = $2))
            and ($3::int[] is null or d.job_id = any($3::int[]))
            for update of d`,
        [f.workflow_pk ?? null, f.collection ?? null, f.job_ids ?? null],
      );
      if (!matched.length) return 0;
      await this.db.query(
        `update jobs set status = 'pending', retry_count = 0, launch_failures = 0, run_name = null, failed_at = null, failure_reason = null
          where id = any($1::int[]) and status = 'failed'`,
        [matched.map((m) => m.job_id)],
      );
      await this.db.query(`update dead_letter set resolved_at = now() where id = any($1::int[])`, [matched.map((m) => m.id)]);
      return matched.length;
    });
  }

  /**
   * Return completed jobs to pending, for samples whose results turned out wrong. The published
   * files and lake rows of the old run are the caller's to clear (`nf-etl rerun`).
   */
  async rerunCompleted(jobIds: number[]): Promise<number[]> {
    const rows = await this.rows(
      `update jobs set status = 'pending', retry_count = 0, launch_failures = 0, run_name = null, completed_at = null
        where id = any($1::int[]) and status = 'completed' returning id`,
      [jobIds],
    );
    return rows.map((r) => r.id as number).sort((a, b) => a - b);
  }

  /** Return a workflow's running and failed jobs to pending, resolving the dead letters of the failed ones. */
  async resetJobsToPending(workflowPk: number): Promise<number> {
    return tx(this.db, async () => {
      await this.db.query(
        `update dead_letter set resolved_at = now()
          where resolved_at is null
            and job_id in (select id from jobs where workflow_pk = $1 and status = 'failed')`,
        [workflowPk],
      );
      return this.count(
        `update jobs set status = 'pending', run_name = null, retry_count = 0, launch_failures = 0, failed_at = null, failure_reason = null
          where workflow_pk = $1 and status in ('running', 'failed')`,
        [workflowPk],
      );
    });
  }

  // ==================================================================
  // Deadline sweep and retired-job archive (Python deadlines.py, retired_archive.py; #444)
  // ==================================================================

  /**
   * Expire the due claim, submit and liveness deadlines (Cron Trigger, every minute). Runs its
   * own transactions: a short tick (grace shift, `last_swept_at`, the due runs), then one
   * transaction per due run, so no transaction is long under Hyperdrive's pooling.
   */
  async sweepDeadlines(limit: number = SWEEP_RUNS_MAX): Promise<SweepResult> {
    const result: SweepResult = {
      skipped: false,
      gap_seconds: null,
      shifted: 0,
      expired_claims: 0,
      backstop_failures: 0,
      liveness_failures: 0,
      errors: 0,
    };
    const due = await tx(this.db, async () => {
      await this.db.query(`insert into deadline_sweep (id) values (1) on conflict (id) do nothing`);
      const gap = await this.first(
        `select extract(epoch from now() - last_swept_at)::float8 as gap_seconds,
                coalesce(now() - last_swept_at > make_interval(secs => $1::float8), false) as outage
           from deadline_sweep where id = 1 for update skip locked`,
        [this.policy.livenessSeconds],
      );
      if (!gap) return null;
      result.gap_seconds = gap.gap_seconds;
      if (gap.outage) {
        // The grace: every open run keeps exactly the time it had left at the previous sweep.
        result.shifted = await this.count(
          `update runs r
              set claim_expires_at  = r.claim_expires_at  + (now() - d.last_swept_at),
                  submit_deadline   = r.submit_deadline   + (now() - d.last_swept_at),
                  liveness_deadline = r.liveness_deadline + (now() - d.last_swept_at)
             from deadline_sweep d
            where d.id = 1 and num_nonnulls(r.claim_expires_at, r.submit_deadline, r.liveness_deadline) > 0`,
        );
      }
      await this.db.query(`update deadline_sweep set last_swept_at = now() where id = 1`);
      return this.rows(
        `select run_name from runs
          where claim_expires_at <= now() or submit_deadline <= now() or liveness_deadline <= now()
          order by run_name limit $1`,
        [limit],
      );
    });
    if (due === null) return { ...result, skipped: true };

    for (const { run_name: runName } of due) {
      try {
        await tx(this.db, async () => {
          const d = await this.first(
            `select claim_expires_at <= now() as claim_due, submit_deadline <= now() as submit_due,
                    liveness_deadline <= now() as liveness_due
               from runs
              where run_name = $1
                and (claim_expires_at <= now() or submit_deadline <= now() or liveness_deadline <= now())
              for update skip locked`,
            [runName],
          );
          // Locked elsewhere, or a heartbeat moved the deadline since the tick: the next sweep sees it again.
          if (!d) return;
          // ck_runs_one_deadline: at most one deadline is set, so exactly one is due.
          if (d.claim_due) {
            await this.expireClaim(runName);
            result.expired_claims += 1;
          } else if (d.submit_due) {
            await this.close(runName, "failed", BACKSTOP_REASON, "unknown");
            result.backstop_failures += 1;
          } else {
            await this.close(runName, "failed", LIVENESS_REASON, "unknown");
            result.liveness_failures += 1;
          }
          // Disarm, so a no-op transition can't leave the row due on every sweep.
          await this.db.query(
            `update runs set claim_expires_at = null, submit_deadline = null, liveness_deadline = null where run_name = $1`,
            [runName],
          );
        });
      } catch (err) {
        console.error("deadline.sweep.transition_failed", runName, err);
        result.errors += 1;
      }
    }
    return result;
  }

  /** claimed -> expired, its jobs back to pending without using a retry. False when the run isn't `claimed`. */
  private async expireClaim(runName: string): Promise<boolean> {
    const run = await this.first(
      `update runs set status = 'expired', completed_at = now(), slurm_reason = $2,
              claim_expires_at = null, submit_deadline = null, liveness_deadline = null
        where run_name = $1 and status = 'claimed' returning cluster`,
      [runName, CLAIM_EXPIRED_REASON],
    );
    if (!run) return false;
    await this.db.query(`update jobs set status = 'pending', run_name = null where run_name = $1 and status = 'claimed'`, [runName]);
    await this.settleLaunch(runName, run.cluster, "unknown", CLAIM_EXPIRED_REASON);
    return true;
  }

  /**
   * Write each retired version's jobs and their dead letters to R2 as gzipped NDJSON, then
   * delete them, `chunk` jobs at a time. R2 first: a failed put rolls the chunk back. A
   * version with a job in flight waits for the next run. `workflowPk` null means every retired version.
   */
  async archiveRetiredJobs(
    bucket: Pick<R2Bucket, "put">,
    workflowPk: number | null,
    chunk: number = ARCHIVE_CHUNK,
  ): Promise<ArchiveResult> {
    const result: ArchiveResult = { workflows_archived: 0, jobs_archived: 0 };
    const targets = await this.rows(
      `select id from workflows where status = 'retired' and ($1::int is null or id = $1) order by id`,
      [workflowPk],
    );
    for (const { id: pk } of targets) {
      let n = 0;
      for (;;) {
        const archived = await tx(this.db, async () => {
          // The lock makes a concurrent status change wait for the chunk; no row means re-activated.
          if (!(await this.first(`select id from workflows where id = $1 and status = 'retired' for update`, [pk]))) return 0;
          const busy = await this.first(
            `select exists(select 1 from jobs where workflow_pk = $1 and status = any($2::text[])) as busy`,
            [pk, JOB_INFLIGHT],
          );
          if (busy!.busy) return 0;
          const jobs = await this.rows(`select * from jobs where workflow_pk = $1 order by id limit $2 for update`, [pk, chunk]);
          if (!jobs.length) return 0;
          const ids = jobs.map((j) => j.id);
          const deadLetters = await this.rows(`select * from dead_letter where job_id = any($1::int[])`, [ids]);
          const key = `archive/jobs/${pk}/${new Date().toISOString().replace(/[:.]/g, "")}-${n}.ndjson.gz`;
          await bucket.put(key, await gzip(ndjson([...jobs, ...deadLetters])));
          await this.db.query(`delete from dead_letter where job_id = any($1::int[])`, [ids]);
          await this.db.query(`delete from jobs where id = any($1::int[])`, [ids]);
          return jobs.length;
        });
        if (!archived) break;
        n += archived;
      }
      if (n > 0) {
        result.workflows_archived += 1;
        result.jobs_archived += n;
      }
    }
    return result;
  }

  // ---- private transition helpers: they run inside the caller's transaction ----

  private async submit(runName: string, executorJobId: string | null): Promise<boolean> {
    const n = await this.count(
      `update runs set status = 'submitted', submitted_at = now(), executor_job_id = $2, claim_expires_at = null,
              submit_deadline = case when liveness_deadline is null then now() + make_interval(secs => $3::float8) end
        where run_name = $1 and status = 'claimed'`,
      [runName, executorJobId, this.policy.submitBackstopSeconds],
    );
    if (!n) return false;
    await this.db.query(`update jobs set status = 'submitted' where run_name = $1 and status = 'claimed'`, [runName]);
    return true;
  }

  /** claimed or submitted -> running. Only moves forward, so a late duplicate can't resurrect a closed run. */
  private async markRunning(runName: string, runId: string | null): Promise<void> {
    const first = await this.launchIsNews(runName);
    const n = await this.count(
      `update runs set status = 'running', run_id = $2, started_at = now(), claim_expires_at = null,
              submit_deadline = case when liveness_deadline is null
                then coalesce(submit_deadline, now() + make_interval(secs => $3::float8)) end
        where run_name = $1 and status in ('claimed', 'submitted')`,
      [runName, runId, this.policy.submitBackstopSeconds],
    );
    if (n) {
      await this.db.query(
        `update jobs set status = 'running' where run_name = $1 and status in ('claimed', 'submitted')`,
        [runName],
      );
      if (first) await this.launched(runName);
    }
  }

  /**
   * MARK_COMPLETE sentinel. Never flips an already-terminal job or one a sweep moved off the run.
   * The tag is whichever key the run was handed, md5 or readset id; the run scopes the match.
   * False when it completed nothing.
   */
  private async completeSample(runName: string, tag: string): Promise<boolean> {
    const n = await this.count(
      `update jobs set status = 'completed', completed_at = now()
        where run_name = $1 and status not in ('completed', 'failed')
          and (sample_id = $2 or sample_id in (select sample_id from samples where readset_id = $2))`,
      [runName, tag],
    );
    return n > 0;
  }

  /** Any wrapper sign of life: stamp the heartbeat and, on an open run, make liveness the only deadline. */
  private async refreshLiveness(runName: string): Promise<void> {
    await this.db.query(
      `update runs set last_heartbeat_at = now(),
              claim_expires_at = case when status in ('completed', 'failed', 'expired') then claim_expires_at end,
              submit_deadline = case when status in ('completed', 'failed', 'expired') then submit_deadline end,
              liveness_deadline = case when status in ('completed', 'failed', 'expired') then liveness_deadline
                else now() + make_interval(secs => $2::float8) end
        where run_name = $1`,
      [runName, this.policy.livenessSeconds],
    );
  }

  private async insertTaskEvent(
    runName: string,
    event: string,
    body: Row,
    trace: Row,
    sampleId: string | null,
    taskId: string,
  ): Promise<void> {
    await this.db.query(
      `insert into task_events (run_name, run_id, sample_id, task_id, task_hash, event, utc_time, process, name, status,
                                attempt, exit_code, error_action, realtime_ms, requested_cpus, requested_memory_bytes,
                                requested_time_ms, pct_cpu, pct_mem, peak_rss, read_bytes, write_bytes, rchar, wchar)
       values ($1, $2, $3, $4, $5, $6, coalesce($7::timestamptz, now()), $8, $9, $10, $11, $12, $13, $14, $15, $16,
               $17, $18, $19, $20, $21, $22, $23, $24)
       on conflict (run_name, task_id, event) do nothing`,
      [
        runName,
        pgText(body.runId ?? body.run_id),
        sampleId,
        taskId,
        pgText(trace.hash),
        event,
        pgTime(body.utcTime ?? body.timestamp),
        pgText(trace.process) ?? "",
        pgText(trace.name),
        pgText(trace.status) ?? "",
        pgInt(pgFloat(trace.attempt)) ?? 1,
        pgText(trace.exit),
        pgText(trace.error_action),
        pgFloat(trace.realtime),
        pgFloat(trace.cpus),
        pgFloat(trace.memory),
        pgFloat(trace.time),
        pgFloat(trace["%cpu"]),
        pgFloat(trace["%mem"]),
        pgFloat(trace.peak_rss),
        pgFloat(trace.read_bytes),
        pgFloat(trace.write_bytes),
        pgFloat(trace.rchar),
        pgFloat(trace.wchar),
      ],
    );
  }

  /**
   * Terminal write for a run: close it (if not already closed) and sweep any job still in flight
   * under it — retry within budget, else fail to the dead-letter queue. Every close path (weblog
   * `completed`, wrapper exit, admin) funnels here. The sweep runs even when the run was already
   * closed, so a duplicate close sweeps nothing and never rewrites a terminal run.
   *
   * A failed launch on a named cluster returns each job up to FREE_LAUNCH_FAILURES times without
   * using a retry. Runs with no cluster pay as before: no breaker stops them from looping (#560).
   */
  private async close(
    runName: string,
    terminal: "completed" | "failed",
    reason: string | null,
    launch: Launch,
  ): Promise<{ already_closed: boolean; swept: number } | null> {
    const run = await this.first(`select status, cluster from runs where run_name = $1 for update`, [runName]);
    if (!run) return null;
    const already_closed = RUN_TERMINAL.includes(run.status);
    const first = launch === "launched" && (await this.launchIsNews(runName));
    if (!already_closed) {
      await this.db.query(
        `update runs set status = $2, completed_at = now(), slurm_reason = coalesce($3, slurm_reason),
                claim_expires_at = null, submit_deadline = null, liveness_deadline = null
          where run_name = $1`,
        [runName, terminal, reason],
      );
    }
    const inflight = await this.rows(
      `select j.id, j.retry_count, j.launch_failures, w.max_retries
         from jobs j join workflows w on w.id = j.workflow_pk
        where j.run_name = $1 and j.status in ('claimed', 'submitted', 'running')
        for update of j`,
      [runName],
    );
    const refund = launch === "failed" && run.cluster !== null && !already_closed;
    const isFree = (j: Row) => refund && j.launch_failures < FREE_LAUNCH_FAILURES;
    const free = inflight.filter(isFree).map((j) => j.id);
    const charged = inflight.filter((j) => !isFree(j));
    const retry = charged.filter((j) => j.retry_count < j.max_retries).map((j) => j.id);
    const dead = charged.filter((j) => j.retry_count >= j.max_retries).map((j) => j.id);
    if (free.length) {
      await this.db.query(
        `update jobs set launch_failures = launch_failures + 1, status = 'pending', run_name = null,
                failed_at = null, failure_reason = null
          where id = any($1::int[])`,
        [free],
      );
    }
    if (retry.length) {
      await this.db.query(
        `update jobs set retry_count = retry_count + 1, status = 'pending', run_name = null,
                failed_at = null, failure_reason = null
          where id = any($1::int[])`,
        [retry],
      );
    }
    if (dead.length) {
      const why = reason || SWEEP_REASON_DEFAULT; // an empty errorMessage is no reason
      await this.db.query(
        `update jobs set retry_count = retry_count + 1, status = 'failed', failed_at = now(), failure_reason = $2
          where id = any($1::int[])`,
        [dead, why],
      );
      await this.db.query(
        `insert into dead_letter (job_id, run_name, sample_id, workflow_id, workflow_version, reason)
         select id, $2::text, sample_id, workflow_id, workflow_version, $3::text from jobs where id = any($1::int[])
         on conflict (job_id) do update set run_name = excluded.run_name, reason = excluded.reason,
                created_at = now(), resolved_at = null`,
        [dead, runName, why],
      );
    }
    if (first) await this.launched(runName);
    else if (!already_closed && launch !== "launched") await this.settleLaunch(runName, run.cluster, launch, reason ?? "run closed");
    return { already_closed, swept: inflight.length };
  }

  // ---- circuit breaker (#560) ----

  /** Whether `cluster` may claim. Locks its breaker row, creating it on the cluster's first claim. */
  private async breakerGate(cluster: string): Promise<{ refused: string | null; probe: boolean }> {
    await this.db.query(`insert into cluster_breakers (cluster) values ($1) on conflict (cluster) do nothing`, [cluster]);
    const b = (await this.first(
      `select state, probe_run, probe_at, probe_at > now() as waiting from cluster_breakers where cluster = $1 for update`,
      [cluster],
    ))!;
    if (b.state === "closed") return { refused: null, probe: false };
    // These go out in a header: ASCII only, so no stored text.
    if (b.state === "held") return { refused: "circuit breaker held open by an admin", probe: false };
    if (b.probe_run !== null) {
      // Not locked: a close locks the run first and then waits for this breaker row, so its run still reads as open here.
      const run = await this.first(`select status from runs where run_name = $1`, [b.probe_run]);
      if (run && !RUN_TERMINAL.includes(run.status)) {
        return { refused: `circuit breaker open: waiting for probe ${b.probe_run}`, probe: false };
      }
      // A Worker without breakers (a rollback) closed the probe, so nothing else will clear it.
      await this.db.query(`update cluster_breakers set probe_run = null, updated_at = now() where cluster = $1`, [cluster]);
    }
    if (b.waiting) return { refused: `circuit breaker open: next probe at ${b.probe_at.toISOString()}`, probe: false };
    return { refused: null, probe: true };
  }

  /**
   * What a wrapper that exited non-zero says about the launch. Without a word from Nextflow, a
   * long run or no duration means we can't tell.
   */
  private async failedWrapperLaunch(runName: string, durationSeconds: number | null): Promise<Launch> {
    const run = await this.first(
      `select started_at is not null or exists (select 1 from task_events where run_name = $1) as started
         from runs where run_name = $1`,
      [runName],
    );
    if (run?.started) return "launched";
    return durationSeconds !== null && durationSeconds <= LAUNCH_FAILURE_MAX_SECONDS ? "failed" : "unknown";
  }

  /**
   * Whether evidence of a launch arriving now is the run's first. Ask before storing the evidence.
   * Later evidence says nothing about the cluster now, so it must not clear a newer count or breaker.
   *
   * True leaves the run locked, so of two overlapping events only one is first. The second look is
   * its own statement: only a new snapshot sees what the previous holder of the lock committed.
   * Once false it stays false, so the task events after the first take no lock.
   */
  private async launchIsNews(runName: string): Promise<boolean> {
    const look = async () =>
      (
        await this.first(
          `select status <> all($2::text[]) and started_at is null
                  and not exists (select 1 from task_events where run_name = $1) as news
             from runs where run_name = $1`,
          [runName, RUN_TERMINAL],
        )
      )?.news === true;
    if (!(await look())) return false;
    await this.db.query(`select 1 from runs where run_name = $1 for update`, [runName]);
    return look();
  }

  /** A launch closes the breaker of the run's cluster and resets its count. A held one stays: only an admin closes that. */
  private async launched(runName: string): Promise<void> {
    await this.db.query(
      `update cluster_breakers b
          set state = 'closed', failed_launches = 0, wait_seconds = null, probe_at = null, probe_run = null, updated_at = now()
         from runs r
        where r.run_name = $1 and b.cluster = r.cluster and b.state <> 'held'
          and (b.state = 'open' or b.failed_launches > 0)`,
      [runName],
    );
  }

  /**
   * Apply a run that closed without a launch to its cluster's breaker. A second failed launch in
   * a row opens it. A probe that ends this way doubles the wait. Other runs that fail while it is
   * open were claimed before it opened, so they are only counted.
   */
  private async settleLaunch(runName: string, cluster: string | null, launch: Exclude<Launch, "launched">, why: string): Promise<void> {
    if (cluster === null) return;
    const failed = launch === "failed";
    // The run may have been claimed before the breaker table existed.
    if (failed) await this.db.query(`insert into cluster_breakers (cluster) values ($1) on conflict (cluster) do nothing`, [cluster]);
    const b = await this.first(
      `select state, failed_launches, wait_seconds, probe_run from cluster_breakers where cluster = $1 for update`,
      [cluster],
    );
    if (!b || b.state === "held") return;
    const probe = b.probe_run === runName;
    if (!failed && !probe) return;
    const failures = b.failed_launches + (failed ? 1 : 0);
    if (!probe && (b.state === "open" || failures < BREAKER_OPENS_AT)) {
      await this.db.query(`update cluster_breakers set failed_launches = $2, updated_at = now() where cluster = $1`, [cluster, failures]);
      return;
    }
    const wait = probe ? Math.min(b.wait_seconds * 2, BREAKER_WAIT_MAX_SECONDS) : BREAKER_WAIT_SECONDS;
    await this.db.query(
      `update cluster_breakers
          set opened_at = case when state = 'open' then opened_at else now() end,
              state = 'open', failed_launches = $2, wait_seconds = $3, probe_run = null, reason = $4,
              probe_at = now() + make_interval(secs => $3::int), updated_at = now()
        where cluster = $1`,
      [cluster, failures, wait, `${probe ? "probe" : "run"} ${runName}: ${why}`],
    );
  }

  /** One row per cluster that has claimed by name. */
  async listBreakers(): Promise<Row[]> {
    return this.rows(`select ${BREAKER_COLUMNS} from cluster_breakers order by cluster`);
  }

  /** Stop the cluster's claims until an admin closes the breaker: no probes, and no launch closes it. Null: unknown cluster. */
  async holdBreaker(cluster: string, reason: string | null): Promise<Row | null> {
    return this.first(
      `update cluster_breakers
          set opened_at = case when state = 'closed' then now() else opened_at end,
              state = 'held', wait_seconds = null, probe_at = null, probe_run = null, reason = $2, updated_at = now()
        where cluster = $1 returning ${BREAKER_COLUMNS}`,
      [cluster, reason ?? "opened by an admin"],
    );
  }

  /** Let the cluster claim again, from a count of zero. Null: unknown cluster. */
  async closeBreaker(cluster: string): Promise<Row | null> {
    return this.first(
      `update cluster_breakers
          set state = 'closed', failed_launches = 0, wait_seconds = null, probe_at = null, probe_run = null, updated_at = now()
        where cluster = $1 returning ${BREAKER_COLUMNS}`,
      [cluster],
    );
  }

  // ==================================================================
  // Reads, fleet and ops (Python control_reads.py, fleet.py)
  // ==================================================================

  async listRuns(opts: { status?: string | null; workflow_id?: string | null; limit: number; offset: number }) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.status) {
      args.push(opts.status);
      where.push(`status = $${args.length}`);
    }
    if (opts.workflow_id) {
      args.push(opts.workflow_id);
      where.push(`workflow_id = $${args.length}`);
    }
    const w = where.length ? `where ${where.join(" and ")}` : "";
    const now = Date.now();
    // Count every matching run by classification. Each group is one combination of the facts
    // classifyRun reads, so classifying a representative row classifies the whole group.
    const groups = await this.rows(
      `select status, wrapper_exit_code, max(nextflow_log_uploaded_at) as nextflow_log_uploaded_at,
              max(last_heartbeat_at) as last_heartbeat_at, max(coalesce(submitted_at, claimed_at)) as submitted_at,
              count(*) as n
         from runs ${w}
        group by status, wrapper_exit_code, nextflow_log_uploaded_at is null, last_heartbeat_at is null,
                 coalesce(last_heartbeat_at, submitted_at, claimed_at) < $${args.length + 1}::timestamptz`,
      [...args, new Date(now - RUN_STALE_MS).toISOString()],
    );
    const classification_counts: Record<string, number> = {};
    let total = 0;
    for (const g of groups) {
      const c = classifyRun(g, now);
      classification_counts[c] = (classification_counts[c] ?? 0) + g.n;
      total += g.n;
    }
    const rows = await this.rows(
      `select ${RUN_COLUMNS} from runs ${w} order by claimed_at desc nulls last, run_name desc
        limit $${args.length + 1} offset $${args.length + 2}`,
      [...args, opts.limit, opts.offset],
    );
    return { total, classification_counts, runs: rows.map((r) => ({ ...r, classification: classifyRun(r, now) })) };
  }

  async getRun(runName: string): Promise<Row | null> {
    const row = await this.first(`select ${RUN_COLUMNS} from runs where run_name = $1`, [runName]);
    if (!row) return null;
    const jobs = await this.rows(`select status, count(*) as n from jobs where run_name = $1 group by status`, [runName]);
    const tasks = await this.rows(
      `select status, count(*) as n from task_events where run_name = $1 and event = 'process_completed' group by status`,
      [runName],
    );
    const failed_tasks = await this.rows(
      `select process, sample_id, exit_code, task_hash, attempt, error_action from task_events
        where run_name = $1 and event = 'process_completed' and status <> 'COMPLETED'
        order by utc_time desc, task_id desc limit ${RUN_FAILED_TASKS_MAX}`,
      [runName],
    );
    return {
      ...row,
      classification: classifyRun(row),
      job_status_counts: Object.fromEntries(jobs.map((r) => [r.status, r.n])),
      task_status_counts: Object.fromEntries(tasks.map((r) => [r.status, r.n])),
      failed_tasks,
    };
  }

  /** Task counts by process for the runs that are running, from task_events (#443 departure 4). */
  async runningProcesses() {
    const active = (await this.first(`select count(*) as n from runs where status = 'running'`))!.n as number;
    const by_process = await this.rows(RUNNING_PROCESSES_SQL);
    return {
      active_nf_runs: active,
      total_running: by_process.reduce((a, r) => a + (r.running as number), 0),
      total_queued: by_process.reduce((a, r) => a + (r.queued as number), 0),
      by_process,
    };
  }

  async listCohorts(): Promise<Row[]> {
    return this.rows(
      `select c.collection_id, c.source, c.label,
              (select count(*) from collection_samples cs where cs.collection_id = c.collection_id) as sample_count,
              c.created_at, c.updated_at
         from collections c order by c.created_at desc`,
    );
  }

  /** Per-cohort completion under the ACTIVE workflow versions (v1 default scope). */
  async leaderboard(): Promise<Row[]> {
    return (await this.rows(LEADERBOARD_SQL))
      .map((r): Row => ({
        ...r,
        samples_remaining: r.sample_count - r.samples_completed - r.samples_failed,
        completion_pct: pct(r.samples_completed, r.sample_count),
      }))
      .sort((a, b) => a.completion_pct - b.completion_pct || b.sample_count - a.sample_count);
  }

  async cohortSummary(
    id: string,
    opts: { workflow_id?: string | null; workflow_version?: string | null; all_workflows?: boolean },
  ) {
    const cohort = await this.first(`select * from collections where collection_id = $1`, [id]);
    if (!cohort) return null;
    const where = [`cs.collection_id = $1`];
    const args: unknown[] = [id];
    if (!opts.all_workflows && !opts.workflow_id) where.push(`w.status = 'active'`);
    if (opts.workflow_id) {
      args.push(opts.workflow_id);
      where.push(`j.workflow_id = $${args.length}`);
    }
    if (opts.workflow_version) {
      args.push(opts.workflow_version);
      where.push(`j.workflow_version = $${args.length}`);
    }
    const scope = `from jobs j join collection_samples cs on cs.sample_id = j.sample_id
                   join workflows w on w.id = j.workflow_pk where ${where.join(" and ")}`;
    const counts: Row = Object.fromEntries(
      (await this.rows(`select j.status, count(*) as n ${scope} group by j.status`, args)).map((r) => [r.status, r.n]),
    );
    const completed = (await this.first(
      `select count(distinct j.sample_id) as n ${scope} and j.status = 'completed'`,
      args,
    ))!.n as number;
    const sample_count = (await this.first(`select count(*) as n from collection_samples where collection_id = $1`, [id]))!.n as number;
    const g = (k: string) => (counts[k] as number) ?? 0;
    return {
      collection_id: id,
      source: cohort.source,
      label: cohort.label,
      workflow_id: opts.workflow_id ?? null,
      workflow_version: opts.workflow_version ?? null,
      sample_count,
      samples_completed: completed,
      total_jobs: Object.values(counts).reduce((a: number, b: any) => a + b, 0),
      job_status_counts: {
        pending: g("pending"),
        claimed: g("claimed"),
        submitted: g("submitted"),
        running: g("running"),
        completed: g("completed"),
        failed: g("failed"),
      },
      completion_pct: pct(completed, sample_count),
      // Needs per-task telemetry: the historical tier, not this one.
      failure_by_process: [],
      generated_at_utc: new Date().toISOString(),
    };
  }

  async stats(): Promise<Row> {
    const byStatus = async (text: string) => Object.fromEntries((await this.rows(text)).map((r) => [r.status, r.n]));
    return {
      samples: (await this.first(`select count(*) as n from samples`))!.n,
      workflows: (await this.first(`select count(*) as n from workflows`))!.n,
      jobs_by_status: await byStatus(`select status, count(*) as n from jobs group by status`),
      jobs_by_status_active: await byStatus(
        `select j.status, count(*) as n from jobs j join workflows w on w.id = j.workflow_pk
          where w.status = 'active' group by j.status`,
      ),
      runs_by_status: await byStatus(`select status, count(*) as n from runs group by status`),
      dead_letter_unresolved: (await this.first(`select count(*) as n from dead_letter where resolved_at is null`))!.n,
    };
  }

  /** Jobs completed and jobs left per UTC day under the active workflow versions (#117). */
  async completionTimeline(windowDays: number) {
    const now = new Date();
    const groups = await this.rows(COMPLETION_TIMELINE_SQL, [now.toISOString(), windowDays]);
    return completionTimeline(groups as TimelineGroup[], now, windowDays);
  }

  /** Pending work on active workflows that no live daemon is configured to claim. */
  async dispatchability(): Promise<Row> {
    const pending = await this.rows(
      `select j.workflow_pk, w.workflow_id, count(*) as pending
         from jobs j join workflows w on w.id = j.workflow_pk
        where j.status = 'pending' and w.status = 'active'
        group by j.workflow_pk, w.workflow_id order by j.workflow_pk`,
    );
    const daemons = await this.rows(
      `select workflow_id from daemons where status <> 'stopped' and last_seen_at > now() - interval '2 minutes'`,
    );
    // null means the daemon claims every workflow.
    const filters = daemons.map((d) => {
      const wf = ((d.workflow_id as string | null) ?? "").trim();
      return wf ? new Set(wf.split(",").map((x) => x.trim()).filter(Boolean)) : null;
    });
    const stuck = pending
      .filter((p) => !filters.some((f) => f === null || f.has(p.workflow_id as string)))
      .map((p): Row => ({ ...p, reason: "no active daemon claims this workflow" }));
    return {
      checked_at: new Date().toISOString(),
      active_daemons: filters.length,
      stuck,
      stuck_pending_total: stuck.reduce((a, s) => a + (s.pending as number), 0),
    };
  }

  /** Upsert the daemon. `started_at` resets when it comes back after a stop or a gap. */
  async daemonHeartbeat(req: Row): Promise<Row> {
    const row = (await this.first(
      `insert into daemons (agent_id, hostname, workflow_id, profile, nf_client_version, config_yaml, mode,
                            batch_size, max_concurrent_runs, active_runs, status, blocked_reason, last_seen_at, started_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), now())
       on conflict (agent_id) do update set
         hostname = excluded.hostname, workflow_id = excluded.workflow_id, profile = excluded.profile,
         nf_client_version = excluded.nf_client_version, config_yaml = excluded.config_yaml, mode = excluded.mode,
         batch_size = excluded.batch_size, max_concurrent_runs = excluded.max_concurrent_runs,
         active_runs = excluded.active_runs, status = excluded.status, blocked_reason = excluded.blocked_reason,
         last_seen_at = excluded.last_seen_at,
         started_at = case when daemons.status = 'stopped' or daemons.last_seen_at < now() - interval '2 minutes'
                           then excluded.started_at else daemons.started_at end
       returning *`,
      [
        req.agent_id,
        req.hostname,
        req.workflow_id ?? null,
        req.profile ?? null,
        req.nf_client_version ?? null,
        req.config_yaml ?? null,
        req.mode ?? null,
        req.batch_size ?? null,
        req.max_concurrent_runs ?? null,
        req.active_runs ?? 0,
        req.status ?? "idle",
        req.blocked_reason ?? null,
      ],
    ))!;
    return withActivity(row);
  }

  /** Newest first. Rows unseen for a week are deleted first. */
  async listDaemons(activeOnly: boolean): Promise<Row[]> {
    return tx(this.db, async () => {
      await this.db.query(`delete from daemons where last_seen_at < now() - make_interval(days => $1::int)`, [DAEMON_PRUNE_DAYS]);
      const now = Date.now();
      const listed = (await this.rows(`select * from daemons order by last_seen_at desc`)).map((r) => withActivity(r, now));
      return activeOnly ? listed.filter((d) => d.is_active) : listed;
    });
  }

  async deleteDaemon(agentId: string): Promise<boolean> {
    return (await this.count(`delete from daemons where agent_id = $1 returning agent_id`, [agentId])) > 0;
  }

  /** Empty every control table (the teardown half of the dev loop); returns the rows each held. */
  async reset(): Promise<Record<string, number>> {
    return tx(this.db, async () => {
      const cleared: Record<string, number> = {};
      for (const t of RESET_TABLES) cleared[t] = (await this.first(`select count(*) as n from ${t}`))!.n;
      await this.db.query(`truncate ${RESET_TABLES.join(", ")}`);
      return cleared;
    });
  }
}
