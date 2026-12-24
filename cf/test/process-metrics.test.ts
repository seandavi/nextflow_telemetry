/**
 * The historical tier (ADR-0014 §5, #446): the eight routes are SQL over task_events, on a real
 * Postgres. The parity fixture is shared with tests/test_historical_parity.py, which pins the
 * Python (DuckDB) responses in historical-parity.expected.json.
 */
import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import expected from "./fixtures/historical-parity.expected.json";
import fixture from "./fixtures/historical-parity.json";
import { CohortFailures } from "../src/schemas";
import { get, resetDb, sql, weblog } from "./support";

const GB = 2 ** 30;
const DAY = 86_400_000;
const TIMESTAMPS = new Set(["utc_time", "bucket_start", "latest_process_completed_utc"]);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** scripts/compare_historical_metrics.py `normalize`, ported. */
function normalize(v: any): any {
  if (Array.isArray(v)) {
    const items = v.map(normalize);
    if (items.length && items.every(isObject)) items.sort((a, b) => (stable(a) < stable(b) ? -1 : 1));
    return items;
  }
  if (isObject(v)) {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => k !== "generated_at_utc" && k !== "telemetry_id")
        .map(([k, x]) => [k, TIMESTAMPS.has(k) && typeof x === "string" ? new Date(x).toISOString() : normalize(x)]),
    );
  }
  return typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 1e6) / 1e6 : v;
}

const body = async (path: string) => {
  const res = await get(path);
  return { status: res.status, json: (await res.json()) as any };
};

const trace = (task_id: number, process: string, extra: Record<string, unknown> = {}) => ({
  task_id, tag: "s1", process, hash: "ab/cdef12", status: "COMPLETED", ...extra,
});

/** One process_completed event, `at` ms from now. */
const done = (run: string, task_id: number, process: string, at = 0, extra: Record<string, unknown> = {}) =>
  weblog(run, "process_completed", { utcTime: new Date(Date.now() - at).toISOString(), trace: trace(task_id, process, extra) });

async function seedWorkflows() {
  await resetDb();
  for (const w of fixture.workflows) {
    await sql(
      `insert into workflows (workflow_id, version, repository_url, revision, status, sample_key)
       values ($1, $2, 'https://example.org/wf', 'main', $3, 'sample_id')`,
      [w.workflow_id, w.version, w.status],
    );
  }
}

async function seedRuns() {
  for (const r of fixture.runs) {
    await sql(
      `insert into runs (run_name, workflow_id, workflow_version, workflow_pk, status, completed_at)
       values ($1, $2::varchar, $3::varchar, (select id from workflows where workflow_id = $2 and version = $3), 'completed', now())`,
      [r.run_name, r.workflow_id, r.workflow_version],
    );
  }
}

async function seedCohorts() {
  for (const [id, samples] of Object.entries(fixture.collections)) {
    await sql(`insert into collections (collection_id) values ($1)`, [id]);
    for (const s of samples) {
      await sql(`insert into samples (sample_id) values ($1) on conflict do nothing`, [s]);
      await sql(`insert into collection_samples (collection_id, sample_id) values ($1, $2)`, [id, s]);
    }
  }
}

describe("historical routes over task_events", () => {
  beforeEach(seedWorkflows);

  it("matches the Python reference on the parity fixture", async () => {
    await seedRuns();
    await seedCohorts();
    // The #443 write path derives task_events and the runs payloads, so it is under test too.
    for (const e of fixture.events.filter((e) => e.source === "weblog")) {
      expect((await SELF.fetch("https://x/telemetry", { method: "POST", body: JSON.stringify(e.payload) })).status).toBe(200);
    }
    for (const path of fixture.requests) {
      const res = await body(path);
      expect(res.status, path).toBe(200);
      if (path.startsWith("/cohorts/")) {
        // Worker-only paging fields (#118); the Python reference, retired by #380, has none.
        expect(res.json).toMatchObject({ total: res.json.rows.length, limit: 1000, offset: 0 });
        for (const k of ["total", "limit", "offset"]) delete res.json[k];
      }
      expect(normalize(res.json), path).toEqual(normalize((expected as Record<string, unknown>)[path]));
    }
  });

  it("applies the default 7-day window and echoes window_days", async () => {
    await done("w1", 1, "P:RECENT", DAY);
    await done("w1", 2, "P:OLD", 30 * DAY);
    const seen = async (query: string) => {
      const res = (await body(`/api/metrics/processes/tasks?${query}`)).json;
      return { days: res.window_days, processes: res.rows.map((r: any) => r.process).sort() };
    };
    expect(await seen("")).toEqual({ days: 7, processes: ["P:RECENT"] });
    expect(await seen("window_days=60")).toEqual({ days: 60, processes: ["P:OLD", "P:RECENT"] });
    expect(await seen("window_hours=48")).toEqual({ days: null, processes: ["P:RECENT"] });
    expect((await seen(`since=${new Date(Date.now() - 2 * DAY).toISOString()}`)).days).toBeNull();
  });

  it("rejects conflicting and malformed parameters", async () => {
    const cases: [string, number][] = [
      ["/api/metrics/processes/summary?window_days=7&window_hours=24", 400],
      ["/api/metrics/processes/summary?window_days=0", 422],
      ["/api/metrics/processes/summary?window_days=abc", 422],
      ["/api/metrics/processes/summary?limit=201", 422],
      ["/api/metrics/processes/tasks?offset=-1", 422],
      ["/api/metrics/processes/failures?since=notadate", 422],
      ["/api/metrics/processes/timeline?bucket=month", 422],
      ["/api/cohorts/CohortX/failures", 422],
      ["/api/cohorts/CohortX/failures?process=P:X&offset=-1", 422],
    ];
    for (const [path, status] of cases) {
      const res = await body(path);
      expect(res.status, path).toBe(status);
      expect(typeof res.json.detail, path).toBe("string");
    }
    // The same routes answer under both prefixes.
    expect((await body("/metrics/processes/summary?window_days=7&window_hours=24")).status).toBe(400);
  });

  it("orders ranked lists with deterministic tie-breaks", async () => {
    // "Zeta" sorts before "alpha" in byte order (collate "C"), which is DuckDB's.
    for (const [i, p] of ["alpha", "Zeta", "mid"].entries()) await done("t1", i + 1, p, 0, { status: "FAILED", exit: "1" });
    const failures = (await body("/api/metrics/processes/failures?min_samples=1")).json;
    expect(failures.rows.map((r: any) => r.process)).toEqual(["Zeta", "alpha", "mid"]);
    const summary = (await body("/api/metrics/processes/summary?min_samples=1")).json;
    expect(summary.top_failures.map((r: any) => r.process)).toEqual(["Zeta", "alpha", "mid"]);
    const signatures = (await body("/api/metrics/processes/failure-signatures")).json;
    expect(signatures.rows.map((r: any) => r.process)).toEqual(["Zeta", "alpha", "mid"]);
  });

  it("pages tasks newest first", async () => {
    for (let i = 1; i <= 5; i++) await done("p1", i, "P:PAGE", i * 1000, { peak_rss: 2 * GB, rchar: GB / 2, wchar: GB, memory: 4 * GB });
    const pages = [];
    for (const offset of [0, 2, 4]) pages.push((await body(`/api/metrics/processes/tasks?limit=2&offset=${offset}`)).json);
    expect(pages.map((p) => [p.total, p.limit, p.offset, p.rows.length])).toEqual([[5, 2, 0, 2], [5, 2, 2, 2], [5, 2, 4, 1]]);
    const rows = pages.flatMap((p) => p.rows);
    expect(rows.map((r) => r.telemetry_id)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.map((r) => r.name ?? r.task_hash)).toHaveLength(5);
    const times = rows.map((r) => Date.parse(r.utc_time));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(rows[0]).toMatchObject({ peak_rss_gb: 2, read_gb: 0.5, write_gb: 1, requested_memory_gb: 4, run_name: "p1" });
    expect((await body("/api/metrics/processes/tasks?offset=50")).json).toMatchObject({ total: 0, rows: [] });
  });

  it("counts run-level events from runs payloads", async () => {
    await seedRuns();
    await weblog("run-a", "started");
    await weblog("run-a", "completed", { metadata: { workflow: { success: true } } });
    await done("run-a", 1, "P:X");
    const mix = async (query = "") =>
      Object.fromEntries(((await body(`/api/metrics/processes/summary?${query}`)).json.event_mix as any[]).map((r) => [r.event, r.rows]));
    expect(await mix()).toEqual({ started: 1, completed: 1, process_completed: 1 });
    expect(await mix("workflow_version=2.2.0")).toEqual({});
    expect(await mix("sample_id=s1")).toEqual({ process_completed: 1 });
  });

  it("matches cohort failures tagged with the readset id", async () => {
    await seedRuns();
    await seedCohorts();
    await sql(`insert into readset_runs (readset_id, run_accession) values ('RS.seven', 'SRR7')`).catch(() => {});
    await sql(`insert into samples (sample_id, readset_id) values ('s7', 'RS.seven')`);
    await sql(`insert into collection_samples (collection_id, sample_id) values ('CohortX', 's7')`);
    await done("run-a", 1, "P:X", 0, { tag: "RS.seven", status: "FAILED" });
    const res = await body("/api/cohorts/CohortX/failures?process=P:X");
    expect((res.json.rows as any[]).map((r) => r.sample_id)).toEqual(["RS.seven"]);
  });

  it("scopes cohort failures", async () => {
    await seedRuns();
    await seedCohorts();
    await done("run-a", 1, "P:X", 0, { tag: "s1", status: "FAILED" });
    await done("run-b", 1, "P:X", 0, { tag: "s2", status: "ABORTED" });
    await done("run-b", 2, "P:X", 0, { tag: "s9", status: "FAILED" }); // not in the cohort
    const runs = async (query = "") => {
      const res = await body(`/api/cohorts/CohortX/failures?process=P:X${query}`);
      expect(res.status).toBe(200);
      return (res.json.rows as any[]).map((r) => r.run_name).sort();
    };
    expect((await body("/api/cohorts/Nope/failures?process=P:X")).status).toBe(404);
    expect((await body("/api/cohorts/Nope/failures?process=P:X")).json.detail).toBe("Cohort 'Nope' not found.");
    expect(await runs()).toEqual(["run-a"]); // active versions only
    for (const v of ["true", "1", "True", "yes", "on"]) expect(await runs(`&all_workflows=${v}`), v).toEqual(["run-a", "run-b"]);
    expect(await runs("&all_workflows=0")).toEqual(["run-a"]);
    expect(await runs("&workflow_version=2.2.0")).toEqual(["run-b"]);
    expect((await body("/api/cohorts/CohortX/failures?process=P:X")).json).toMatchObject({ collection_id: "CohortX", process: "P:X" });
  });

  it("pages cohort failures newest first with the full total", async () => {
    await seedRuns();
    await seedCohorts();
    for (let i = 1; i <= 5; i++) await done("run-a", i, "P:X", i * 1000, { tag: "s1", status: "FAILED", hash: `aa/${i}` });
    await done("run-a", 6, "P:X", 0, { tag: "s1" }); // completed: not a failure
    const page = async (query: string) => (await body(`/api/cohorts/CohortX/failures?process=P:X${query}`)).json;
    const pages = [];
    for (const offset of [0, 2, 4]) pages.push(await page(`&limit=2&offset=${offset}`));
    expect(pages.map((p) => [p.total, p.limit, p.offset])).toEqual([[5, 2, 0], [5, 2, 2], [5, 2, 4]]);
    expect(pages.map((p) => p.rows.map((r: any) => r.task_hash))).toEqual([["aa/1", "aa/2"], ["aa/3", "aa/4"], ["aa/5"]]);
    expect(pages[0].rows[0]).not.toHaveProperty("total_count");
    // A page past the last row is empty but still counts every match.
    expect(await page("&limit=2&offset=5")).toMatchObject({ total: 5, limit: 2, offset: 5, rows: [] });
    expect((await body("/api/cohorts/CohortX/failures?process=NONE&offset=5")).json).toMatchObject({ total: 0, rows: [] });
    // Without paging parameters the route answers as before.
    expect(await page("")).toMatchObject({ total: 5, limit: 200, offset: 0, rows: { length: 5 } });
    CohortFailures.parse(pages[0]);
  });

});
