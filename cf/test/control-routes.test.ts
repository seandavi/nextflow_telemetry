/**
 * Follow-ups from the Worker port reviews (#450): dead-letter transitions, daemon heartbeats and
 * request values Postgres can't take, over HTTP on a real Postgres. Rows are checked with SQL.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { get, patch, post, put, resetDb, sql, weblog } from "./support";

let pk: number;

/** A workflow without retries and `samples` pending jobs. */
async function seed(samples = 1) {
  const wf = { workflow_id: "cr", version: "1", repository_url: "u", revision: "r", max_retries: 0 };
  pk = ((await (await post("/api/workflows", wf)).json()) as any).id;
  for (let i = 0; i < samples; i++) {
    await post("/api/samples", { sample_id: `cr${i}`, ncbi_accession: `SRR70000${i}`, collection: "CR" });
  }
  await post("/api/admin/reconcile-jobs", {});
}

/** Claim one job and start its run. */
async function startRun(): Promise<string> {
  const { run_name } = (await (await post("/api/dispatch/batch", { limit: 1 })).json()) as any;
  await weblog(run_name, "started");
  return run_name;
}

/** Claim one job and let its run end without MARK_COMPLETE, which dead-letters it. */
async function deadLetterOne(): Promise<string> {
  const name = await startRun();
  await weblog(name, "completed");
  return name;
}

const jobs = () => sql(`select status, run_name, failure_reason from jobs order by id`);
const letters = () => sql(`select run_name, reason, resolved_at from dead_letter order by id`);

beforeEach(resetDb);

describe("dead letters", () => {
  it("retiring a version deletes its pending jobs and their dead letters", async () => {
    await seed();
    await deadLetterOne();
    await post("/api/admin/requeue-dead-letter", {});
    expect(await letters()).toHaveLength(1);
    expect((await patch(`/api/workflows/${pk}/status`, { status: "retired" })).status).toBe(200);
    expect(await jobs()).toEqual([]);
    expect(await letters()).toEqual([]);
  });

  it("requeue resolves the letter of a job that is no longer failed, and leaves the job alone", async () => {
    await seed();
    await deadLetterOne();
    await sql(`update jobs set status = 'completed', completed_at = now()`);
    expect((await post("/api/admin/requeue-dead-letter", {})).status).toBe(200);
    expect((await jobs())[0].status).toBe("completed");
    expect((await letters())[0].resolved_at).not.toBeNull();
  });

  it("reset-running returns running and failed jobs to pending and resolves the failed ones' letters", async () => {
    await seed(2);
    await deadLetterOne();
    await startRun();
    expect((await jobs()).map((j) => j.status).sort()).toEqual(["failed", "running"]);
    expect(await (await post(`/api/admin/reset-running?workflow_pk=${pk}`, {})).json()).toEqual({ reset: 2 });
    expect((await jobs()).map((j) => j.status)).toEqual(["pending", "pending"]);
    expect((await letters()).map((l) => l.resolved_at !== null)).toEqual([true]);
  });

  it("dead-lettering a requeued job again reopens its letter under the new run", async () => {
    await seed();
    await deadLetterOne();
    await post("/api/admin/requeue-dead-letter", {});
    expect((await letters())[0].resolved_at).not.toBeNull();
    const second = await deadLetterOne();
    expect(await letters()).toMatchObject([{ run_name: second, resolved_at: null }]);
  });

  it("gives the default reason when nextflow's errorMessage is empty", async () => {
    await seed();
    const name = await startRun();
    await weblog(name, "completed", { metadata: { workflow: { success: false, errorMessage: "" } } });
    const reason = "run completed without MARK_COMPLETE";
    expect((await jobs())[0]).toMatchObject({ status: "failed", failure_reason: reason });
    expect((await letters())[0].reason).toBe(reason);
  });
});

describe("who claimed a run (#559)", () => {
  const claimAs = async (body: Record<string, unknown>) => {
    await seed();
    const res = await post("/api/dispatch/batch", { limit: 1, ...body });
    expect(res.status).toBe(200);
    const { run_name } = (await res.json()) as any;
    const listed = ((await (await get("/api/runs")).json()) as any).runs;
    const detail = (await (await get(`/api/runs/${run_name}`)).json()) as any;
    expect(listed).toMatchObject([{ run_name, cluster: detail.cluster, agent_id: detail.agent_id }]);
    return { cluster: detail.cluster, agent_id: detail.agent_id };
  };

  it("is stored at claim and returned by /runs and /runs/:run", async () => {
    expect(await claimAs({ cluster: "alpine", agent_id: "login07" })).toEqual({ cluster: "alpine", agent_id: "login07" });
  });

  it.each([
    ["missing", {}],
    ["null", { cluster: null, agent_id: null }],
    ["blank", { cluster: " ", agent_id: "" }],
    ["not text", { cluster: ["alpine"], agent_id: {} }],
  ])("is null, and the claim still works, when %s", async (_, body) => {
    expect(await claimAs(body)).toEqual({ cluster: null, agent_id: null });
  });
});

describe("daemon heartbeats", () => {
  const beat = (body: Record<string, unknown> = {}) => put("/api/daemons/heartbeat", { agent_id: "d", hostname: "h", ...body });
  /** Age the daemon: started an hour ago, last seen `seen` ago. */
  const age = (seen: string, status = "idle") =>
    sql(`update daemons set started_at = now() - interval '1 hour', last_seen_at = now() - $1::interval, status = $2`, [seen, status]);
  const uptimeSeconds = async () =>
    (await sql(`select extract(epoch from now() - started_at)::float8 as s from daemons`))[0].s as number;

  it("answers 422 without a hostname or with an unknown status, and stores nothing", async () => {
    expect((await put("/api/daemons/heartbeat", { agent_id: "d" })).status).toBe(422);
    expect((await beat({ status: "stale" })).status).toBe(422);
    expect(await sql(`select 1 from daemons`)).toEqual([]);
  });

  it("stores why a daemon is blocked, and clears it on the next clean heartbeat", async () => {
    expect(await (await beat({ blocked_reason: "no token" })).json()).toMatchObject({ blocked_reason: "no token" });
    expect(await (await get("/api/daemons")).json()).toMatchObject([{ blocked_reason: "no token" }]);
    expect(await (await beat()).json()).toMatchObject({ blocked_reason: null });
  });

  it("resets started_at after a stop or a 2-minute gap, and only then", async () => {
    await beat();
    await age("1 minute");
    await beat();
    expect(await uptimeSeconds()).toBeGreaterThan(3000);
    await age("1 minute", "stopped");
    await beat();
    expect(await uptimeSeconds()).toBeLessThan(60);
    await age("3 minutes");
    await beat();
    expect(await uptimeSeconds()).toBeLessThan(60);
  });

  it("lists a silent daemon as stale, and prunes it after 7 days", async () => {
    await beat();
    await age("3 minutes");
    expect(await (await get("/api/daemons")).json()).toMatchObject([{ agent_id: "d", status: "stale", is_active: false }]);
    await age("8 days");
    expect(await (await get("/api/daemons")).json()).toEqual([]);
    expect(await sql(`select 1 from daemons`)).toEqual([]);
  });
});

describe("request values", () => {
  it("claims any version when workflow_version is empty", async () => {
    await seed();
    expect((await post("/api/dispatch/batch", { limit: 1, workflow_version: "" })).status).toBe(200);
  });

  it("reads run_name when a weblog event's runName is empty", async () => {
    await seed();
    const { run_name } = (await (await post("/api/dispatch/batch", { limit: 1 })).json()) as any;
    await weblog("", "started", { run_name });
    expect((await sql(`select status from runs`))[0].status).toBe("running");
  });

  it("answers 404 for a workflow pk outside int4, and touches no workflow, not even one with id 0", async () => {
    await seed(0);
    await sql(`update workflows set id = 0 where id = $1`, [pk]);
    const before = await sql(`select * from workflows`);
    const path = "/api/workflows/2147483648";
    for (const res of [
      await get(path),
      await get(`${path}/job-summary`),
      await get(`${path}/jobs`),
      await patch(`${path}/status`, { status: "paused" }),
      await patch(`${path}/revision`, { revision: "x" }),
    ]) {
      expect(res.status, res.url).toBe(404);
      expect(await res.json()).toEqual({ detail: "Workflow 2147483648 not found" });
    }
    expect(await sql(`select * from workflows`)).toEqual(before);
  });

  it("truncates and clamps the jobs cursor and the list offsets", async () => {
    await seed();
    for (const [after, used] of [["1.5", 1], ["99999999999", 2147483647], ["-1", 0]] as const) {
      const res = await get(`/api/workflows/${pk}/jobs?after=${after}`);
      expect(res.status, after).toBe(200);
      expect(((await res.json()) as any).after).toBe(used);
    }
    for (const path of ["/api/runs", "/api/samples", "/api/admin/dead-letter"]) {
      const res = await get(`${path}?offset=1.5`);
      expect(res.status, path).toBe(200);
      expect(((await res.json()) as any).offset, path).toBe(1);
    }
  });

  it("answers 422 for an admin workflow_pk that is missing or not an int4, and resets nothing", async () => {
    await seed();
    await startRun();
    for (const q of ["", "?workflow_pk=", `?workflow_pk=${pk}.5`, "?workflow_pk=2147483648"]) {
      expect((await post(`/api/admin/reset-running${q}`, {})).status, q).toBe(422);
    }
    expect((await jobs())[0].status).toBe("running");
    for (const v of ["2147483648", "-1"]) {
      expect((await post(`/api/admin/archive-retired?workflow_pk=${v}`, {})).status, v).toBe(422);
    }
  });

  it("reads all_workflows on the cohort summary the way FastAPI did", async () => {
    await seed();
    await patch(`/api/workflows/${pk}/status`, { status: "paused" });
    const total = async (q: string) => ((await (await get(`/api/cohorts/CR/summary${q}`)).json()) as any).total_jobs;
    for (const q of ["", "?all_workflows=0", "?all_workflows=false"]) expect(await total(q), q).toBe(0);
    for (const v of ["true", "1", "True", "yes", "on"]) expect(await total(`?all_workflows=${v}`), v).toBe(1);
  });
});
