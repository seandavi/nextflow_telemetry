/**
 * The event routes (POST /telemetry, POST /runs/{run}/event) against the real Worker on a
 * real Postgres: one transaction per request, idempotent under duplicates and out-of-order
 * delivery, typed task_events rows, raw run payloads. A terminal state never flips.
 */
import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { get, post, resetDb, runEvent, sql, weblog } from "./support";

const WF = { workflow_id: "ev", version: "1", repository_url: "https://example.org/ev", revision: "main", max_retries: 1 };

/** A fresh database with `samples` pending jobs, and one claimed run over the first. */
async function freshRun(samples = 1) {
  await resetDb();
  await post("/api/workflows", WF);
  for (let i = 0; i < samples; i++) {
    await post("/api/samples", { sample_id: `ev${i}`, ncbi_accession: `SRR60000${i}`, collection: "EV" });
  }
  await post("/api/admin/reconcile-jobs", {});
  const res = await post("/api/dispatch/batch", { limit: 1 });
  return (await res.json()) as { run_name: string; jobs: { sample_id: string }[] };
}

const run = async (name: string) => (await sql(`select * from runs where run_name = $1`, [name]))[0];
const taskEvents = (name: string) => sql(`select * from task_events where run_name = $1 order by task_id, event`, [name]);
const trace = (task_id: number, extra: Record<string, unknown> = {}) => ({
  task_id, tag: "ev0", process: "ev:FASTP", hash: "ab/cdef12", status: "COMPLETED", ...extra,
});

describe("task_events", () => {
  let name: string;
  beforeEach(async () => {
    name = (await freshRun()).run_name;
    await weblog(name, "started");
  });

  it("stores a duplicate process_completed once and counts it once", async () => {
    await weblog(name, "process_completed", { trace: trace(1) });
    await weblog(name, "process_completed", { trace: trace(1) });
    expect(await taskEvents(name)).toHaveLength(1);
    expect(((await (await get(`/api/runs/${name}`)).json()) as any).task_status_counts).toEqual({ COMPLETED: 1 });
  });

  it("adds a row for a retry with a new task_id", async () => {
    await weblog(name, "process_completed", { trace: trace(1, { status: "FAILED", attempt: 1 }) });
    await weblog(name, "process_completed", { trace: trace(2, { attempt: 2 }) });
    const rows = await taskEvents(name);
    expect(rows.map((r) => [r.task_id, r.status, r.attempt])).toEqual([["1", "FAILED", 1], ["2", "COMPLETED", 2]]);
  });

  it("keeps the trace values in typed columns", async () => {
    const body = {
      runId: "nf-uuid-1", runName: name, event: "process_completed", utcTime: "2026-12-01T01:02:03.000Z",
      trace: trace(7, {
        name: "FASTP (ev0)", attempt: 2, exit: 137, error_action: "RETRY", realtime: 61000, cpus: 4, memory: 8589934592,
        time: 3600000, "%cpu": 99.5, "%mem": 12.25, peak_rss: 1024, read_bytes: 10, write_bytes: 20, rchar: 30, wchar: 40,
      }),
    };
    expect((await SELF.fetch("https://x/telemetry", { method: "POST", body: JSON.stringify(body) })).status).toBe(200);
    const [row] = await taskEvents(name);
    expect(row).toMatchObject({
      run_id: "nf-uuid-1", sample_id: "ev0", task_id: "7", task_hash: "ab/cdef12", event: "process_completed",
      process: "ev:FASTP", name: "FASTP (ev0)", status: "COMPLETED", attempt: 2, exit_code: "137", error_action: "RETRY",
      realtime_ms: 61000, requested_cpus: 4, requested_memory_bytes: 8589934592, requested_time_ms: 3600000,
      pct_cpu: 99.5, pct_mem: 12.25, peak_rss: 1024, read_bytes: 10, write_bytes: 20, rchar: 30, wchar: 40,
    });
    expect(row.utc_time.toISOString()).toBe("2026-12-01T01:02:03.000Z");
    expect(row).not.toHaveProperty("raw");
  });

  it("stores nothing for a trace without task_id, but its MARK_COMPLETE still completes the job", async () => {
    const { task_id: _omit, ...bare } = trace(1, { process: "ev:MARK_COMPLETE" });
    const readset = (await sql(`select readset_id from samples`))[0].readset_id;
    await weblog(name, "process_completed", { trace: { ...bare, tag: readset } });
    expect(await taskEvents(name)).toHaveLength(0);
    expect((await sql(`select status from jobs where run_name = $1`, [name]))[0].status).toBe("completed");
  });

  it("stores a NUL byte in a trace string or in the metadata without the NUL", async () => {
    expect((await weblog(name, "process_completed", { trace: trace(3, { name: "bad\u0000name" }) })).status).toBe(200);
    expect((await taskEvents(name))[0].name).toBe("badname");
    expect((await weblog(name, "completed", { metadata: { workflow: { success: true, note: "a\u0000b" } } })).status).toBe(200);
    expect((await run(name)).completed_payload.metadata.workflow.note).toBe("ab");
  });
});

describe("run payloads and ordering", () => {
  it("keeps the raw started and completed events on the run", async () => {
    const { run_name: name } = await freshRun();
    await weblog(name, "started", { metadata: { workflow: { projectName: "p" } } });
    let r = await run(name);
    expect(r.status).toBe("running");
    expect(r.started_payload).toMatchObject({ event: "started", runName: name, metadata: { workflow: { projectName: "p" } } });
    await weblog(name, "completed", { metadata: { workflow: { success: true } } });
    r = await run(name);
    expect(r.completed_payload).toMatchObject({ event: "completed", metadata: { workflow: { success: true } } });
  });

  it("closes a run on completed before started, and the late started leaves it completed", async () => {
    const { run_name: name } = await freshRun();
    await weblog(name, "completed");
    await weblog(name, "started");
    const r = await run(name);
    expect(r.status).toBe("completed");
    expect(r.started_at).toBeNull();
    expect(r.completed_at).not.toBeNull();
    expect([r.claim_expires_at, r.submit_deadline, r.liveness_deadline]).toEqual([null, null, null]);
  });

  it("answers a duplicate completed with 200 and sweeps nothing", async () => {
    const { run_name: name } = await freshRun();
    await weblog(name, "started");
    expect((await weblog(name, "completed")).status).toBe(200);
    const first = await run(name);
    const job = (await sql(`select status, retry_count from jobs`))[0];
    expect(job).toEqual({ status: "pending", retry_count: 1 }); // swept back to pending within budget

    expect((await weblog(name, "completed")).status).toBe(200);
    const second = await run(name);
    expect([second.status, second.completed_at]).toEqual([first.status, first.completed_at]);
    expect((await sql(`select status, retry_count from jobs`))[0]).toEqual(job);
  });

  it("never flips a completed run when wrapper_exited 1 arrives after it", async () => {
    const { run_name: name } = await freshRun();
    await weblog(name, "started");
    await weblog(name, "completed");
    expect((await runEvent(name, { type: "wrapper_exited", exit_code: 1 })).status).toBe(201);
    const r = await run(name);
    expect(r.status).toBe("completed");
    expect(r.wrapper_exit_code).toBe(1);
    expect(r.slurm_reason).toBeNull();
  });

  it("never completes a swept job on a late MARK_COMPLETE", async () => {
    const { run_name: name } = await freshRun();
    await weblog(name, "started");
    await weblog(name, "completed");
    const readset = (await sql(`select readset_id from samples`))[0].readset_id;
    await weblog(name, "process_completed", { trace: trace(1, { process: "ev:MARK_COMPLETE", tag: readset }) });
    expect((await sql(`select status from jobs`))[0].status).toBe("pending");
  });
});

describe("slurm_state run events", () => {
  let name: string;
  const detail = async () => (await (await get(`/api/runs/${name}`)).json()) as any;
  const slurm = async () => {
    const d = await detail();
    return [d.last_known_slurm_state, d.slurm_reason];
  };
  const logs = () => ({ nextflow_log: new File(["nf log"], "nextflow.log"), wrapper_output_log: new File(["out"], "wrapper_output.log") });
  beforeEach(async () => {
    name = (await freshRun()).run_name;
  });

  it("returns the posted state and reason from GET, and a repeat changes nothing", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await runEvent(name, { type: "slurm_state", state: "PENDING", reason: "Priority" });
      expect(res.status).toBe(201);
      expect(((await res.json()) as any).type).toBe("slurm_state");
      expect(await slurm()).toEqual(["PENDING", "Priority"]);
    }
  });

  it("takes an event without a reason, or with a null one, as no reason", async () => {
    for (const ev of [{ state: "RUNNING" }, { state: "RUNNING", reason: null }]) {
      await runEvent(name, { type: "slurm_state", state: "PENDING", reason: "Priority" });
      expect((await runEvent(name, { type: "slurm_state", ...ev })).status).toBe(201);
      expect(await slurm()).toEqual(["RUNNING", null]);
    }
  });

  it("refuses a malformed event with 422 and keeps the stored values", async () => {
    await runEvent(name, { type: "slurm_state", state: "PENDING", reason: "Priority" });
    const bad = [
      {}, { reason: "Resources" }, { state: null }, { state: "" }, { state: " " }, { state: "\0" }, { state: 4 },
      { state: "RUNNING", reason: ["x"] }, { slurm_state: "RUNNING", slurm_reason: "None" },
    ];
    for (const ev of bad) {
      const res = await runEvent(name, { type: "slurm_state", ...ev });
      expect(res.status, JSON.stringify(ev)).toBe(422);
      expect(typeof ((await res.json()) as any).detail).toBe("string");
    }
    expect(await slurm()).toEqual(["PENDING", "Priority"]);
  });

  it("refuses log attachments and stores none of it", async () => {
    await runEvent(name, { type: "slurm_state", state: "PENDING", reason: "Priority" });
    expect((await runEvent(name, { type: "slurm_state", state: "RUNNING" }, logs())).status).toBe(422);
    expect(await detail()).toMatchObject({
      last_known_slurm_state: "PENDING", slurm_reason: "Priority", nextflow_log_available: false, wrapper_output_log_available: false,
    });
  });

  it("keeps the state through a wrapper_exited with logs and its retries", async () => {
    await runEvent(name, { type: "slurm_state", state: "RUNNING" });
    const bodies: any[] = [];
    for (const files of [logs(), logs(), {}]) {
      const res = await runEvent(name, { type: "wrapper_exited", exit_code: 1 }, files);
      expect(res.status).toBe(201);
      bodies.push(await res.json());
    }
    expect(bodies.map((b) => [b.nextflow_log_uploaded, b.wrapper_output_log_uploaded])).toEqual([[true, true], [true, true], [false, false]]);
    expect(await detail()).toMatchObject({
      status: "failed", last_known_slurm_state: "RUNNING", slurm_reason: "wrapper exited 1",
      nextflow_log_available: true, wrapper_output_log_available: true,
    });
  });

  it("still accepts the pipeline's hook events, which it does not know", async () => {
    for (const type of ["workflow_oncomplete", "workflow_onerror"]) expect((await runEvent(name, { type })).status).toBe(201);
  });
});

describe("GET /metrics/processes/running", () => {
  it("counts started-not-completed as running and submitted-only as queued, for running runs only", async () => {
    const { run_name: a } = await freshRun(2);
    const b = ((await (await post("/api/dispatch/batch", { limit: 1 })).json()) as any).run_name;
    await weblog(a, "started");
    const t = (task_id: number, process: string) => ({ trace: trace(task_id, { process, status: "RUNNING" }) });
    await weblog(a, "process_submitted", t(1, "P"));
    await weblog(a, "process_started", t(1, "P"));
    await weblog(a, "process_submitted", t(2, "P"));
    for (const e of ["process_submitted", "process_started", "process_completed"]) await weblog(a, e, t(3, "Q"));
    // Run b is only claimed, so its task isn't counted.
    await weblog(b, "process_submitted", t(1, "R"));

    const res = (await (await get("/api/metrics/processes/running")).json()) as any;
    expect(res.active_nf_runs).toBe(1);
    expect(res.by_process).toEqual([{ process: "P", running: 1, queued: 1 }]);
    expect([res.total_running, res.total_queued]).toEqual([1, 1]);
  });
});
