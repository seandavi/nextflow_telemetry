/**
 * The job lifecycle, end to end, against the real Worker on a real Postgres
 * (miniflare + `just worker-db`, no mocks):
 *
 *   pending -> claimed -> submitted -> running -> completed
 *                                            \-> swept -> retry -> dead letter
 *
 * Deadline expiry is the cron sweep's (deadline-sweep.test.ts); here the transitions only set
 * and clear the deadline columns.
 */
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker, { authExempt, resetAllowed } from "../src/index";
import { classifyRun } from "../src/control-store";
import { readsetIdForRuns } from "../src/readset";
import { z } from "zod";
import * as S from "../src/schemas";
import { get, patch, post, put, resetDb, runEvent, sql, weblog } from "./support";

const WF = {
  workflow_id: "cmgd",
  version: "9.9.9",
  repository_url: "https://github.com/seandavi/cmgd_nextflow",
  revision: "main",
  max_retries: 1,
};

async function claim(limit = 10) {
  const res = await post("/api/dispatch/batch", { limit });
  return res.status === 204 ? null : ((await res.json()) as any);
}

/** Calls the Worker with a swapped env so the suite-wide bindings are untouched. */
async function withEnv(overrides: Record<string, unknown>, path: string, init: RequestInit) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://x${path}`, init), { ...env, ...overrides }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function summary(pk: number) {
  return (await (await get(`/api/workflows/${pk}/job-summary`)).json()) as any;
}

let pk: number;

beforeAll(async () => {
  await resetDb();
  const wf = (await (await post("/api/workflows", WF)).json()) as any;
  pk = wf.id;
  for (const [sample_id, srr] of [
    ["sampleA", "SRR000001"],
    ["sampleB", "SRR000002"],
    ["sampleC", "SRR000003"],
  ]) {
    await post("/api/samples", { sample_id, ncbi_accession: srr, collection: "PRJNA000001" });
  }
});

describe("catalog", () => {
  it("reconciles the samples x active-workflows cross product, idempotently", async () => {
    const first = (await (await post("/api/admin/reconcile-jobs", {})).json()) as any;
    expect(first.jobs_created).toBe(3);
    const second = (await (await post("/api/admin/reconcile-jobs", {})).json()) as any;
    expect(second.jobs_created).toBe(0);
    expect((await summary(pk)).pending).toBe(3);
  });

  it("content-addresses samples and exposes them by SRR and collection", async () => {
    const s = (await (await get("/api/samples/by-srr/SRR000002")).json()) as any;
    expect(s.sample_id).toBe("sampleB");
    expect(s.collections).toEqual(["PRJNA000001"]);
    const facets = (await (await get("/api/samples/facets/collections")).json()) as any;
    expect(facets.collections[0]).toEqual({ collection: "PRJNA000001", count: 3 });
  });
});

describe("happy path", () => {
  it("claims, submits, runs, completes one sample and sweeps the rest", async () => {
    const batch = await claim(2);
    expect(batch.jobs).toHaveLength(2);
    expect(batch.workflow_id).toBe("cmgd");
    expect(batch.repository_url).toBe(WF.repository_url);
    expect((await summary(pk)).claimed).toBe(2);

    expect((await post("/api/dispatch/submitted", { run_name: batch.run_name })).status).toBe(200);
    expect((await summary(pk)).submitted).toBe(2);

    await weblog(batch.run_name, "started");
    expect((await summary(pk)).running).toBe(2);

    const done = batch.jobs[0].sample_id;
    await weblog(batch.run_name, "process_completed", {
      trace: { tag: done, process: "cmgd:MARK_COMPLETE", status: "COMPLETED" },
    });
    expect((await summary(pk)).completed).toBe(1);

    // Run ends without MARK_COMPLETE for the second sample: within retry
    // budget, so it goes back to pending rather than failing.
    await weblog(batch.run_name, "completed");
    const s = await summary(pk);
    expect(s.completed).toBe(1);
    expect(s.running).toBe(0);
    expect(s.pending).toBe(2);

    const run = (await (await get(`/api/runs/${batch.run_name}`)).json()) as any;
    expect(run.status).toBe("completed");
  });

  it("never lets a late MARK_COMPLETE flip a closed job", async () => {
    const before = await summary(pk);
    const runs = (await (await get("/api/runs")).json()) as any;
    const closed = runs.runs[0].run_name;
    await weblog(closed, "process_completed", {
      trace: { tag: "sampleA", process: "MARK_COMPLETE", status: "COMPLETED" },
    });
    expect((await summary(pk)).completed).toBe(before.completed);
  });
});

describe("deadline columns", () => {
  const deadlines = async (runName: string) =>
    (
      await sql(
        `select claim_expires_at is not null as claim, submit_deadline is not null as submit,
                liveness_deadline is not null as liveness, status,
                extract(epoch from claim_expires_at - now()) as claim_ttl
           from runs where run_name = $1`,
        [runName],
      )
    )[0];

  it("sets one deadline per phase and clears them all when the run closes", async () => {
    const batch = await claim(1);
    let d = await deadlines(batch.run_name);
    expect([d.claim, d.submit, d.liveness]).toEqual([true, false, false]);
    // CLAIM_TTL_MINUTES is 5 in wrangler.jsonc.
    expect(Math.abs(Number(d.claim_ttl) - 300)).toBeLessThanOrEqual(5);

    await post("/api/dispatch/submitted", { run_name: batch.run_name });
    d = await deadlines(batch.run_name);
    expect([d.status, d.claim, d.submit, d.liveness]).toEqual(["submitted", false, true, false]);

    await weblog(batch.run_name, "started");
    d = await deadlines(batch.run_name);
    expect([d.status, d.claim, d.submit, d.liveness]).toEqual(["running", false, true, false]);

    expect((await runEvent(batch.run_name, { type: "heartbeat" })).status).toBe(201);
    d = await deadlines(batch.run_name);
    expect([d.claim, d.submit, d.liveness]).toEqual([false, false, true]);

    await weblog(batch.run_name, "completed");
    d = await deadlines(batch.run_name);
    expect([d.status, d.claim, d.submit, d.liveness]).toEqual(["completed", false, false, false]);
  });

  it("dead-letters a job at its retry budget, and requeue resolves the letter", async () => {
    // max_retries is 1 and this sample burned its retry in the happy path, so the
    // run that closed without MARK_COMPLETE dead-lettered it instead of retrying.
    const s = await summary(pk);
    expect(s.failed).toBe(1);
    expect(s.dead_letter).toBe(1);

    const requeued = (await (await post("/api/admin/requeue-dead-letter", {})).json()) as any;
    expect(requeued.requeued).toBe(1);
    expect((await summary(pk)).dead_letter).toBe(1); // row stays, marked resolved
    expect((await summary(pk)).failed).toBe(0);
    expect((await summary(pk)).pending).toBe(2);
  });
});

describe("wire compatibility", () => {
  it("204s an empty claim and no-ops the deprecated sweeper endpoints", async () => {
    await patch(`/api/workflows/${pk}/status`, { status: "paused" });
    expect((await post("/api/dispatch/batch", { limit: 5 })).status).toBe(204);
    await patch(`/api/workflows/${pk}/status`, { status: "active" });

    const requeue = (await (await post("/api/dispatch/requeue-expired", {})).json()) as any;
    expect(requeue).toEqual({ requeued_runs: 0 });
  });

  it("serves the same paths with and without the /api prefix", async () => {
    expect((await get("/health")).status).toBe(200);
    expect((await get("/api/health")).status).toBe(200);
    const stats = (await (await get("/api/admin/stats")).json()) as any;
    expect(stats.samples).toBe(3);
    expect(stats.workflows).toBe(1);
  });

  it("stores task logs in R2 and reads them back in v1's shape", async () => {
    const fd = new FormData();
    fd.set("run_name", "r-test");
    fd.set("task_hash", "ab/cdef1234567890");
    fd.set("log_type", "command_err");
    fd.set("content", new File(["boom"], "content", { type: "text/plain" }));
    expect((await SELF.fetch("https://x/api/task-logs", { method: "POST", body: fd })).status).toBe(201);

    const got = (await (await get("/api/task-logs/r-test/ab/cdef12")).json()) as any;
    expect(got.logs).toHaveLength(1);
    expect(got.logs[0].content).toBe("boom");
    expect(got.logs[0].log_type).toBe("command_err");
  });

  it("serves a run's nextflow and wrapper logs under v1's nextflow_log sentinel", async () => {
    await env.STORE.put("nextflow-logs/r-logs/nextflow.log", "nf says hi");
    await env.STORE.put("nextflow-logs/r-logs/wrapper_output.log", "OOM");
    const got = (await (await get("/api/task-logs/r-logs/nextflow_log")).json()) as any;
    expect(got.logs.map((l: any) => [l.log_type, l.content])).toEqual([
      ["nextflow_log", "nf says hi"],
      ["wrapper_output_log", "OOM"],
    ]);
  });

  it("registers daemons and reports undispatchable work", async () => {
    const hb = await put("/api/daemons/heartbeat", {
      agent_id: "login07:cmgd",
      hostname: "login07",
      workflow_id: "cmgd",
      mode: "slurm",
      batch_size: 10,
    });
    expect(hb.status).toBe(200);
    const daemons = (await (await get("/api/daemons")).json()) as any[];
    expect(daemons[0].is_active).toBe(true);

    const d = (await (await get("/api/admin/dispatchability")).json()) as any;
    expect(d.active_daemons).toBe(1);
    expect(d.stuck).toEqual([]);
  });

  it("returns cohort completion from live counters", async () => {
    const board = (await (await get("/api/cohorts/leaderboard")).json()) as any[];
    expect(board[0].collection_id).toBe("PRJNA000001");
    expect(board[0].sample_count).toBe(3);
    expect(board[0].samples_completed).toBe(1);
  });
});

// Reads the corpus the suite above left behind.
describe("responses match the published contract", () => {
  // Runs against the corpus the suite above left behind. A handler that
  // changes shape fails here before it fails in the frontend (#184, #173).
  const parse = async (path: string, schema: { parse: (v: unknown) => unknown }) => {
    const res = await SELF.fetch(`https://x${path}`);
    expect(res.status, path).toBe(200);
    schema.parse(await res.json());
  };
  it("stats, workflows, samples, cohorts, runs", async () => {
    await parse("/api/admin/stats", S.Stats);
    await parse("/api/admin/dispatchability", z.looseObject({ stuck: z.array(z.unknown()) }));
    await parse("/api/daemons", S.Daemon.array());
    await parse("/api/workflows", S.Workflow.array());
    await parse("/api/samples?limit=5", S.SampleList);
    await parse("/api/samples/facets/collections", S.CollectionFacets);
    await parse("/api/cohorts", S.Cohort.array());
    await parse("/api/runs?limit=5", S.RunList);
    await parse("/api/metrics/processes/running", S.RunningProcesses);
    const runs = (await (await SELF.fetch("https://x/api/runs?limit=1")).json()) as { runs: { run_name: string }[] };
    if (runs.runs[0]) await parse(`/api/runs/${runs.runs[0].run_name}`, S.RunDetail);
    const wf = (await (await SELF.fetch("https://x/api/workflows")).json()) as { id: number }[];
    if (wf[0]) await parse(`/api/workflows/${wf[0].id}/job-summary`, S.JobSummary);
  });
});

describe("auth exemptions", () => {
  it("lets the token-less wrapper and weblog through, nothing else that writes", () => {
    expect(authExempt("POST", "/api/runs/r01abc/event")).toBe(true);
    expect(authExempt("POST", "/runs/r01abc/event")).toBe(true);
    expect(authExempt("POST", "/telemetry")).toBe(true);
    expect(authExempt("POST", "/api/task-logs")).toBe(true);
    expect(authExempt("POST", "/task-logs")).toBe(true);
    expect(authExempt("GET", "/api/admin/stats")).toBe(true);
    for (const p of ["/api/dispatch/batch", "/api/samples", "/api/admin/reset", "/api/runs/r01abc/events", "/api/workflows"]) {
      expect(authExempt("POST", p), p).toBe(false);
    }
  });

  it("fails closed when API_TOKEN is unset: 503 on a write, nothing written; the event routes pass", async () => {
    const before = ((await (await get("/api/admin/stats")).json()) as any).samples;
    const unset = { API_TOKEN: undefined };
    const detail = { detail: "API_TOKEN is not configured; writes are refused" };

    const reconcile = await withEnv(unset, "/api/admin/reconcile-jobs", { method: "POST" });
    expect(reconcile.status).toBe(503);
    expect(await reconcile.json()).toEqual(detail);

    const heartbeat = await withEnv(unset, "/api/daemons/heartbeat", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "nobody", hostname: "h" }),
    });
    expect(heartbeat.status).toBe(503);
    expect(await heartbeat.json()).toEqual(detail);

    const sample = await withEnv(unset, "/api/samples", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sample_id: "unauth", ncbi_accession: "SRR888888" }),
    });
    expect(sample.status).toBe(503);
    expect(((await (await get("/api/admin/stats")).json()) as any).samples).toBe(before);
    expect((await sql(`select 1 from daemons where agent_id = 'nobody'`)).length).toBe(0);

    // GETs and the three event routes still pass the middleware.
    expect((await withEnv(unset, "/api/admin/stats", { method: "GET" })).status).toBe(200);
    const telemetry = await withEnv(unset, "/telemetry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "x", runName: "auth-probe", event: "started", utcTime: new Date().toISOString() }),
    });
    expect(telemetry.status).toBe(200);
    const fd = new FormData();
    fd.set("event", JSON.stringify({ event: "x" }));
    expect((await withEnv(unset, "/runs/x/event", { method: "POST", body: fd })).status).toBe(422);
    const logs = new FormData();
    logs.set("run_name", "");
    expect((await withEnv(unset, "/task-logs", { method: "POST", body: logs })).status).toBe(400);
  });
});

describe("reset", () => {
  it("fails closed on anything but the exact string true", () => {
    expect(resetAllowed({ ALLOW_RESET: "true" })).toBe(true);
    for (const v of ["false", "TRUE", "1", "yes", "", undefined]) {
      expect(resetAllowed({ ALLOW_RESET: v as string | undefined })).toBe(false);
    }
  });

  it("empties every table and the R2 prefixes", async () => {
    // Leave something in each store first, so an empty result afterwards means
    // "cleared" rather than "was never populated".
    await post("/api/workflows", { ...WF, workflow_id: "resetwf" });
    await post("/api/samples", { sample_id: "resetme", ncbi_accession: "SRR999999" });
    await post("/api/admin/reconcile-jobs", {});
    const batch = (await (await post("/api/dispatch/batch", { limit: 5, workflow_id: "resetwf" })).json()) as any;
    await weblog(batch.run_name, "started");
    await weblog(batch.run_name, "process_started", {
      trace: { task_id: 1, tag: "resetme", process: "RESET_PROBE", status: "RUNNING" },
    });
    await env.STORE.put("task-logs/reset-probe/ab/command_out", "x");
    await env.STORE.put("nextflow-logs/reset-probe/nextflow.log", "x");
    const frozen = "telemetry/events/dt=2026-12-18/000000-reset-probe.ndjson.gz";
    await env.STORE.put(frozen, "x");
    expect(((await (await get("/api/admin/stats")).json()) as any).samples).toBeGreaterThan(0);
    expect(((await (await get("/api/metrics/processes/running")).json()) as any).by_process.length)
      .toBeGreaterThan(0);

    const res = (await (await post("/api/admin/reset", {})).json()) as any;
    expect(res.cleared.samples).toBeGreaterThan(0);
    expect(res.cleared.task_events).toBeGreaterThan(0);
    expect(res.r2_objects_deleted).toBeGreaterThanOrEqual(2);

    const stats = (await (await get("/api/admin/stats")).json()) as any;
    expect(stats.samples).toBe(0);
    expect(stats.workflows).toBe(0);
    expect(stats.jobs_by_status).toEqual({});
    expect(stats.runs_by_status).toEqual({});
    expect(stats.dead_letter_unresolved).toBe(0);

    const running = (await (await get("/api/metrics/processes/running")).json()) as any;
    expect(running.by_process).toEqual([]);
    expect(running.total_running).toBe(0);

    for (const prefix of ["task-logs/", "nextflow-logs/"]) {
      const listed = await env.STORE.list({ prefix });
      expect(listed.objects, `R2 prefix ${prefix}`).toHaveLength(0);
    }

    // The frozen event archive survives a reset (#592).
    expect(await env.STORE.head(frozen)).not.toBeNull();
    await env.STORE.delete(frozen);
  });
});

describe("production hardening", () => {
  it("POST /admin/reset is 403 when ALLOW_RESET is false or unset, even with a valid token", async () => {
    const init = { method: "POST", headers: { authorization: "Bearer t" } };
    for (const ALLOW_RESET of ["false", undefined]) {
      const res = await withEnv({ API_TOKEN: "t", ALLOW_RESET }, "/admin/reset", init);
      expect(res.status, String(ALLOW_RESET)).toBe(403);
    }
  });

  it("with API_TOKEN set, unauthenticated writes are 401 except /telemetry and the run event", async () => {
    const t = { API_TOKEN: "t" };
    const reconcile = await withEnv(t, "/api/admin/reconcile-jobs", { method: "POST" });
    expect(reconcile.status).toBe(401);

    const telemetry = await withEnv(t, "/telemetry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: "x", runName: "auth-probe", event: "started", utcTime: new Date().toISOString() }),
    });
    expect(telemetry.status).not.toBe(401);

    const fd = new FormData();
    fd.set("event", JSON.stringify({ utc_time: new Date().toISOString(), event: "x" }));
    const event = await withEnv(t, "/runs/x/event", { method: "POST", body: fd });
    expect(event.status).not.toBe(401);
  });

  async function uploadLog(fields: Record<string, string | File>) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    return SELF.fetch("https://x/api/task-logs", { method: "POST", body: fd });
  }

  it("rejects task logs with a missing, empty or literal-null run_name", async () => {
    const base = { log_type: "command_out", task_hash: "ab/cdef12", content: new File(["hi"], "log.txt") };
    expect((await uploadLog(base)).status).toBe(400);
    expect((await uploadLog({ ...base, run_name: "" })).status).toBe(400);
    expect((await uploadLog({ ...base, run_name: "null" })).status).toBe(400);
    expect((await env.STORE.list({ prefix: "task-logs/null/" })).objects).toHaveLength(0);
  });

  it("strips NUL bytes from uploaded task logs before writing to R2", async () => {
    const res = await uploadLog({
      run_name: "nul-probe",
      log_type: "command_out",
      task_hash: "ab/cdef12",
      content: new File(["he\x00llo\x00"], "log.txt"),
    });
    expect(res.status).toBe(201);
    const obj = await env.STORE.get("task-logs/nul-probe/ab/cdef12/command_out");
    expect(await obj!.text()).toBe("hello");
  });
});

describe("failed runs", () => {
  it("closes a run as failed, with the reason, when nextflow reports success=false", async () => {
    await post("/api/workflows", { ...WF, workflow_id: "failwf" });
    await post("/api/samples", { sample_id: "sampleF", ncbi_accession: "SRR000009", collection: "PRJNA000009" });
    await post("/api/admin/reconcile-jobs", {});
    const batch = (await (await post("/api/dispatch/batch", { limit: 10, workflow_id: "failwf" })).json()) as any;
    await weblog(batch.run_name, "started");
    await weblog(batch.run_name, "completed", {
      metadata: { workflow: { success: false, errorMessage: null, errorReport: "Failed to pull singularity image" } },
    });
    const run = (await (await get(`/api/runs/${batch.run_name}`)).json()) as any;
    expect(run.status).toBe("failed");
    expect(run.slurm_reason).toBe("Failed to pull singularity image");
  });

  it("counts task outcomes per run and lists the failed ones", async () => {
    await post("/api/samples", { sample_id: "sampleG", ncbi_accession: "SRR000010", collection: "PRJNA000009" });
    await post("/api/admin/reconcile-jobs", {});
    const batch = (await (await post("/api/dispatch/batch", { limit: 10, workflow_id: "failwf" })).json()) as any;
    await weblog(batch.run_name, "started");
    const t = { tag: "sampleG", process: "cmgd:kneaddata", hash: "ab/cdef12" };
    await weblog(batch.run_name, "process_completed", { trace: { ...t, task_id: 1, status: "FAILED", exit: 137, attempt: 1, error_action: "RETRY" } });
    await weblog(batch.run_name, "process_completed", { trace: { ...t, task_id: 2, status: "COMPLETED", exit: 0, attempt: 2 } });
    const run = (await (await get(`/api/runs/${batch.run_name}`)).json()) as any;
    expect(run.task_status_counts).toEqual({ FAILED: 1, COMPLETED: 1 });
    expect(run.failed_tasks).toEqual([
      { process: "cmgd:kneaddata", sample_id: "sampleG", exit_code: "137", task_hash: "ab/cdef12", attempt: 1, error_action: "RETRY" },
    ]);
  });
});

describe("workflow gate", () => {
  it("claims with a comma-joined workflow_id the way dispatchability reads it (#250)", async () => {
    await post("/api/workflows", { ...WF, workflow_id: "commawf" });
    await post("/api/samples", { sample_id: "sampleC1", ncbi_accession: "SRR000031", collection: "PRJNA000031" });
    await post("/api/admin/reconcile-jobs", {});
    const res = await post("/api/dispatch/batch", { limit: 10, workflow_id: ["nosuchwf,commawf"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).workflow_id).toBe("commawf");
  });
});

describe("registrations are bundles (ADR-0010)", () => {
  const BUNDLE = {
    ...WF,
    workflow_id: "cmgd_humann4a1",
    version: "2.3.0",
    params: { humann_bundle: "humann4.0.0a1", skip_humann: false },
    collections: ["PILOT1"],
  };
  let bundlePk: number;

  it("round-trips params and collections, and 409s a version re-registered with different params", async () => {
    const res = await post("/api/workflows", BUNDLE);
    expect(res.status).toBe(201);
    const wf = S.Workflow.parse(await res.json());
    bundlePk = wf.id;
    expect(wf.params).toEqual(BUNDLE.params);
    expect(wf.collections).toEqual(["PILOT1"]);

    // Key order is not a difference.
    const same = await post("/api/workflows", { ...BUNDLE, params: { skip_humann: false, humann_bundle: "humann4.0.0a1" } });
    expect(same.status).toBe(201);
    // Re-registering without collections keeps the pilot scope (no silent widening).
    const { collections: _omit, ...noScope } = BUNDLE;
    expect(((await (await post("/api/workflows", noScope)).json()) as any).collections).toEqual(["PILOT1"]);
    const clash = await post("/api/workflows", { ...BUNDLE, params: { ...BUNDLE.params, skip_humann: true } });
    expect(clash.status).toBe(409);
    expect(((await (await get(`/api/workflows/${bundlePk}`)).json()) as any).params).toEqual(BUNDLE.params);

    for (const bad of [{ params: { nested: { a: 1 } } }, { params: ["x"] }, { collections: "PILOT1" }, { collections: [] }]) {
      expect((await post("/api/workflows", { ...BUNDLE, version: "bad", ...bad })).status, JSON.stringify(bad)).toBe(422);
    }
  });

  it("reconciles a collection-scoped registration over its collections only", async () => {
    await post("/api/samples", { sample_id: "pilot1", ncbi_accession: "SRR100001", collection: "PILOT1" });
    await post("/api/samples", { sample_id: "other1", ncbi_accession: "SRR100002", collection: "PRJNA000009" });
    await post("/api/admin/reconcile-jobs", {});
    const s = await summary(bundlePk);
    expect(s.total).toBe(1);
    expect(s.pending).toBe(1);
  });

  it("carries the registration's params on the claimed batch", async () => {
    const res = await post("/api/dispatch/batch", { limit: 10, workflow_id: "cmgd_humann4a1" });
    const batch = (await res.json()) as any;
    expect(batch.params).toEqual(BUNDLE.params);
    expect(batch.jobs.map((j: any) => j.sample_id)).toEqual([await readsetIdForRuns("SRR100001")]);
  });

  it("lists a registration's completed jobs with sample and collections for the output ETL", async () => {
    const jobs = async (q: string) => S.JobList.parse(await (await get(`/api/workflows/${bundlePk}/jobs${q}`)).json());
    expect((await jobs("?status=completed")).items).toEqual([]);

    const run = (await (await get("/api/runs?workflow_id=cmgd_humann4a1&limit=1")).json()) as any;
    await weblog(run.runs[0].run_name, "process_completed", {
      trace: { tag: "pilot1", process: "MARK_COMPLETE", status: "COMPLETED" },
    });
    const { items } = await jobs("?status=completed");
    expect(items).toHaveLength(1);
    // A registration created after #227 is readset-keyed: its folder is the RS. id.
    expect(items[0].sample_key).toMatch(/^RS\./);
    expect(items[0]).toMatchObject({
      readset_id: items[0].sample_key,
      sample_id: "pilot1",
      ncbi_accession: "SRR100001",
      collections: ["PILOT1"],
      status: "completed",
    });
    expect(items[0].completed_at).toBeTruthy();
    // Keyset paging: nothing after the last job id; other registrations never leak in.
    expect((await jobs(`?status=completed&after=${items[0].job_id}`)).items).toEqual([]);
    expect((await jobs("")).items.map((j) => j.sample_id)).toEqual(["pilot1"]);
    expect((await get("/api/workflows/999999/jobs")).status).toBe(404);
  });
});

describe("readset ids (ADR-0007)", () => {
  const RS_WF = { ...WF, workflow_id: "cmgd_rs", version: "3.0.0", collections: ["RSPILOT"] };

  it("looks a sample up by either id", async () => {
    await post("/api/samples", { sample_id: "sampleA", ncbi_accession: "SRR000001" });
    const byMd5 = (await (await get("/api/samples/sampleA")).json()) as any;
    expect(byMd5.readset_id).toBe("RS.29BkNp8wxCWwuhVe3luQxYtv97BwdwjF");
    const byRs = (await (await get("/api/samples/RS.29BkNp8wxCWwuhVe3luQxYtv97BwdwjF")).json()) as any;
    expect(byRs.sample_id).toBe("sampleA");
    const found = (await (await get("/api/samples?search=29BkNp8wx")).json()) as any;
    expect(found.items.map((s: any) => s.sample_id)).toEqual(["sampleA"]);
  });

  it("answers 409 when a run already belongs to another readset, and finds no readset for a non-run entry", async () => {
    await post("/api/samples", { sample_id: "other-set", ncbi_accession: "SRR000700;SRR000777" });
    const clash = await post("/api/samples", { sample_id: "clash", ncbi_accession: "SRR000700;SRR000888" });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as any).detail).toContain("SRR000700");
    expect((await get("/api/samples/clash")).status).toBe(404);
    // A sample with a placeholder in its run list has no readset, so by-srr can't find it.
    await post("/api/samples", { sample_id: "placeholder", ncbi_accession: "n/a;SRR000555" });
    expect((await get("/api/samples/by-srr/SRR000555")).status).toBe(404);
    expect(((await (await get("/api/samples/by-srr/SRR000777")).json()) as any).sample_id).toBe("other-set");
  });

  it("hands a readset-keyed registration's pipeline readset ids, one job per readset", async () => {
    const wf = (await (await post("/api/workflows", RS_WF)).json()) as any;
    expect(wf.sample_key).toBe("readset_id");
    // Two md5 ids for one run set (client strings differ, canonical lists don't),
    // and a row with a placeholder that has no readset.
    await post("/api/samples", { sample_id: "rsA", ncbi_accession: "SRR200002;SRR200001", collection: "RSPILOT" });
    await post("/api/samples", { sample_id: "rsA-dup", ncbi_accession: "SRR200001,SRR200002", collection: "RSPILOT" });
    await post("/api/samples", { sample_id: "rsB", ncbi_accession: "n/a;SRR200003", collection: "RSPILOT" });
    await post("/api/admin/reconcile-jobs", {});
    expect((await summary(wf.id)).total).toBe(1);

    const batch = (await (await post("/api/dispatch/batch", { limit: 10, workflow_id: "cmgd_rs" })).json()) as any;
    const rs = await readsetIdForRuns("SRR200001;SRR200002");
    expect(batch.jobs).toEqual([{ sample_id: rs, ncbi_accession: "SRR200001;SRR200002", metadata: {} }]);

    await weblog(batch.run_name, "started");
    await weblog(batch.run_name, "process_completed", {
      trace: { tag: rs, process: "cmgd:MARK_COMPLETE", status: "COMPLETED" },
    });
    expect((await summary(wf.id)).completed).toBe(1);
    // The leaderboard still joins jobs to collections through the md5 key.
    const board = (await (await get("/api/cohorts/leaderboard")).json()) as any[];
    expect(board.find((c) => c.collection_id === "RSPILOT").samples_completed).toBeGreaterThanOrEqual(1);
  });

  it("leaves an md5-keyed registration unchanged: md5 in the batch, md5 MARK_COMPLETE", async () => {
    // Registrations that predate ADR-0007 (loaded by v2_import) are keyed by the md5 sample_id.
    await sql(
      `insert into workflows (workflow_id, version, repository_url, revision, sample_key)
       values ($1, $2, $3, $4, 'sample_id')`,
      [WF.workflow_id, WF.version, WF.repository_url, WF.revision],
    );
    // Re-registering keeps the key it was created with, and so its output folders.
    const again = (await (await post("/api/workflows", WF)).json()) as any;
    expect(again.sample_key).toBe("sample_id");
    await post("/api/samples", { sample_id: "md5only", ncbi_accession: "SRR300001" });
    await post("/api/admin/reconcile-jobs", {});
    const batch = (await (await post("/api/dispatch/batch", { limit: 50, workflow_id: "cmgd" })).json()) as any;
    const ids = batch.jobs.map((j: any) => j.sample_id);
    // Every sample, as its md5 id: the duplicate run set and the readset-less row included.
    expect(ids).toContain("md5only");
    expect(ids).toEqual(expect.arrayContaining(["rsA", "rsA-dup", "rsB"]));
    expect(ids.some((id: string) => id.startsWith("RS."))).toBe(false);
    await weblog(batch.run_name, "started");
    await weblog(batch.run_name, "process_completed", {
      trace: { tag: "md5only", process: "cmgd:MARK_COMPLETE", status: "COMPLETED" },
    });
    const run = (await (await get(`/api/runs/${batch.run_name}`)).json()) as any;
    expect(run.job_status_counts.completed).toBe(1);
  });

});

describe("run classification", () => {
  it("calls a submitted run with no wrapper heartbeat queued, however long it waits", async () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    expect(classifyRun({ status: "submitted", submitted_at: old, last_heartbeat_at: null })).toBe("queued");
    expect(classifyRun({ status: "running", submitted_at: old, last_heartbeat_at: old })).toBe("stalled");
  });

  it("counts every matching run by classification, whatever the page", async () => {
    await resetDb();
    // status, wrapper exit code, minutes since submit, minutes since heartbeat, log uploaded
    const runs: [string, number | null, number, number | null, boolean][] = [
      ["submitted", null, 5000, null, false], // queued
      ["running", null, 60, 1, false], // active
      ["running", null, 60, 2, false], // active
      ["running", null, 60, 30, false], // stalled
      ["running", null, 60, 90, false], // stalled
      ["running", null, 60, null, false], // stalled: no heartbeat, submitted long ago
      ["running", null, 1, null, false], // active: no heartbeat, just submitted
      ["completed", 0, 60, 30, true],
      ["completed", null, 60, 30, true],
      ["failed", null, 60, 30, true],
      ["failed", 0, 60, 30, false], // ended-no-log
      ["failed", 1, 60, 30, true], // wrapper-failed
      ["running", 137, 60, 1, false], // wrapper-failed
    ];
    for (const [i, [status, exit, submitted, heartbeat, log]] of runs.entries()) {
      await sql(
        `insert into runs (run_name, workflow_id, status, wrapper_exit_code, claimed_at, submitted_at, last_heartbeat_at, nextflow_log_uploaded_at, completed_at)
         values ($1, $2, $3::text, $4, now() - $5::int * interval '1 minute', now() - $5::int * interval '1 minute',
                 now() - $6::int * interval '1 minute', case when $7::boolean then now() end,
                 case when $3::text in ('completed', 'failed') then now() end)`,
        [`cc-${i}`, i % 2 ? "odd" : "even", status, exit, submitted, heartbeat, log],
      );
    }
    const list = async (query: string) => S.RunList.parse(await (await get(`/api/runs?${query}`)).json());
    const all = await list("limit=500");
    expect(all.total).toBe(runs.length);
    expect(all.classification_counts).toEqual({
      queued: 1, active: 3, stalled: 3, completed: 2, failed: 1, "ended-no-log": 1, "wrapper-failed": 2,
    });

    const page = await list("limit=2&offset=4");
    expect([page.total, page.runs.length]).toEqual([runs.length, 2]);
    expect(page.classification_counts).toEqual(all.classification_counts);

    // Filters narrow the counts and the total together, and agree with the rows.
    const odd = await list("limit=500&workflow_id=odd");
    const tally: Record<string, number> = {};
    for (const r of odd.runs) tally[r.classification] = (tally[r.classification] ?? 0) + 1;
    expect(odd.total).toBe(6);
    expect(odd.classification_counts).toEqual(tally);
  });

});

describe("reconcile at scale", () => {
  // Production timed out at ~6k samples when the scope check was a correlated
  // IN list (rebuilt per sample: samples x collection_samples).
  it("reconciles scoped and unscoped registrations over 6k samples quickly", async () => {
    await resetDb();
    const N = 6000;
    // The last 50 rows repeat an earlier row's readset.
    await sql(
      `insert into samples (sample_id, readset_id)
       select 's' || i, 'RS.' || (i % $1::int) from generate_series(0, $2::int - 1) i`,
      [N - 50, N],
    );
    await sql(`insert into collections (collection_id) select 'C' || i from generate_series(0, 39) i`);
    await sql(
      `insert into collection_samples (collection_id, sample_id)
       select 'C' || (i % 40), 's' || i from generate_series(0, $1::int - 1) i`,
      [N],
    );
    const wf = `insert into workflows (workflow_id, version, repository_url, revision, status, collections, sample_key)
                values ($1, '1', 'r', 'r', $2, $3::varchar[], $4)`;
    await sql(wf, ["scoped", "active", Array.from({ length: 36 }, (_, i) => `C${i}`), "readset_id"]);
    await sql(wf, ["all", "active", null, "sample_id"]);
    await sql(wf, ["old", "retired", null, "sample_id"]);

    const t0 = Date.now();
    const res = (await (await post("/api/admin/reconcile-jobs", {})).json()) as any;
    expect(Date.now() - t0).toBeLessThan(5000);
    // Scoped + readset-keyed: one job per readset, on its earliest row, in C0..C35.
    let scoped = 0;
    for (let i = 0; i < N - 50; i++) if (i % 40 < 36) scoped++;
    const per = Object.fromEntries(
      (await sql(`select workflow_id, count(*)::int as n from jobs group by workflow_id`)).map((r) => [r.workflow_id, r.n]),
    );
    expect(per).toEqual({ scoped, all: N });
    expect(res.jobs_created).toBe(scoped + N);
    expect(((await (await post("/api/admin/reconcile-jobs", {})).json()) as any).jobs_created).toBe(0);
  });
});
