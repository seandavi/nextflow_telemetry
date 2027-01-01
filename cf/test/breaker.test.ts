/**
 * Circuit breaker per cluster and free returns for failed launches (#560). Runs go through the
 * HTTP routes as the daemon and the wrapper call them; only waits are moved with SQL.
 */
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ControlStore, deadlinePolicy } from "../src/control-store";
import { connect } from "../src/db";
import { get, post, resetDb, runEvent, sql, weblog } from "./support";

const MAX_RETRIES = 3;

async function seed(samples: number) {
  await post("/api/workflows", {
    workflow_id: "cmgd", version: "1", repository_url: "https://example.org/wf", revision: "main", max_retries: MAX_RETRIES,
  });
  for (let i = 0; i < samples; i++) {
    await post("/api/samples", { sample_id: `s${i}`, ncbi_accession: `SRR9${String(i).padStart(5, "0")}` });
  }
  await post("/api/admin/reconcile-jobs", {});
}

const claimRaw = (cluster: string | null, limit = 50) =>
  post("/api/dispatch/batch", { limit, ...(cluster === null ? {} : { cluster }) });

/** A run that got its batch and whose wrapper is up. */
async function launch(cluster: string | null, limit = 50): Promise<{ run_name: string; jobs: any[] }> {
  const res = await claimRaw(cluster, limit);
  expect(res.status).toBe(200);
  const batch = (await res.json()) as any;
  await post("/api/dispatch/submitted", { run_name: batch.run_name });
  await runEvent(batch.run_name, { type: "wrapper_started" });
  return batch;
}
const exit = (runName: string, exit_code: number, duration_seconds: number | null = 5) =>
  runEvent(runName, { type: "wrapper_exited", exit_code, duration_seconds });

async function failLaunch(cluster: string | null, limit = 50): Promise<string> {
  const { run_name } = await launch(cluster, limit);
  await exit(run_name, 1);
  return run_name;
}

const breaker = async (cluster = "alpine") =>
  (((await (await get("/api/admin/breakers")).json()) as any[]).find((b) => b.cluster === cluster));
const refusal = async (cluster = "alpine") => {
  const res = await claimRaw(cluster);
  expect(res.status).toBe(204);
  return res.headers.get("X-Claim-Refused");
};
const endWait = (cluster = "alpine") => sql(`update cluster_breakers set probe_at = now() where cluster = $1`, [cluster]);
const jobs = () => sql(`select status, retry_count, launch_failures from jobs order by id`);
const wait = async (cluster = "alpine") =>
  Math.round((await sql(`select extract(epoch from probe_at - updated_at)::float8 as s from cluster_breakers where cluster = $1`, [cluster]))[0].s);

/** Two failed launches and a finished wait: the next claim is a probe. */
async function openAndWait() {
  await failLaunch("alpine", 1);
  await failLaunch("alpine", 1);
  await endWait();
}

beforeEach(resetDb);

describe("failed launches", () => {
  it("use no retry three times per job, then do", async () => {
    await seed(1);
    for (let i = 1; i <= 3; i++) {
      await failLaunch("alpine");
      await post("/api/admin/breakers/alpine/close", {});
      expect(await jobs()).toEqual([{ status: "pending", retry_count: 0, launch_failures: i }]);
    }
    await failLaunch("alpine");
    expect(await jobs()).toEqual([{ status: "pending", retry_count: 1, launch_failures: 3 }]);
  });

  it("still end in dead letter when the sample is what breaks the launch, and a requeue starts the count again", async () => {
    await seed(1);
    for (let i = 0; i < 3 + MAX_RETRIES + 1; i++) {
      await failLaunch("alpine");
      await post("/api/admin/breakers/alpine/close", {});
    }
    expect((await jobs())[0]).toMatchObject({ status: "failed", launch_failures: 3 });
    expect(await sql(`select reason from dead_letter`)).toEqual([{ reason: "wrapper exited 1" }]);
    await post("/api/admin/requeue-dead-letter", {});
    expect(await jobs()).toEqual([{ status: "pending", retry_count: 0, launch_failures: 0 }]);
  });

  it.each([
    ["Nextflow sent `started`", async (r: string) => { await weblog(r, "started"); await exit(r, 1); }],
    ["a task event arrived", async (r: string) => {
      await weblog(r, "process_submitted", { trace: { task_id: 1, process: "p", status: "SUBMITTED" } });
      await exit(r, 1);
    }],
    ["the wrapper ran over 10 minutes", (r: string) => exit(r, 1, 601)],
    ["the wrapper gave no duration", (r: string) => exit(r, 1, null)],
    ["Nextflow reported the failure", async (r: string) => {
      await weblog(r, "completed", { metadata: { workflow: { success: false, errorMessage: "x" } } });
      await exit(r, 1);
    }],
  ])("are not assumed when %s: the retry is used and the breaker doesn't count it", async (_, end) => {
    await seed(1);
    const { run_name } = await launch("alpine");
    await end(run_name);
    expect(await jobs()).toEqual([{ status: "pending", retry_count: 1, launch_failures: 0 }]);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 0 });
  });

  it("count up to and including 10 minutes", async () => {
    await seed(1);
    await exit((await launch("alpine")).run_name, 1, 600);
    expect(await breaker()).toMatchObject({ failed_launches: 1 });
  });

  it("of a client that sends no cluster use a retry and open nothing", async () => {
    await seed(1);
    for (let i = 0; i < 3; i++) await failLaunch(null);
    expect(await jobs()).toEqual([{ status: "pending", retry_count: 3, launch_failures: 0 }]);
    expect(await (await get("/api/admin/breakers")).json()).toEqual([]);
  });

  it("are counted once when the wrapper repeats its exit event", async () => {
    await seed(1);
    const run = await failLaunch("alpine");
    await exit(run, 1);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 1 });
    expect(await jobs()).toEqual([{ status: "pending", retry_count: 0, launch_failures: 1 }]);
  });
});

describe("breaker", () => {
  it("opens after two failed launches in a row, for that cluster only, and says why", async () => {
    await seed(4);
    await failLaunch("alpine");
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 1 });
    const second = await failLaunch("alpine");
    expect(await breaker()).toMatchObject({
      state: "open", failed_launches: 2, wait_seconds: 1800, probe_run: null, reason: `run ${second}: wrapper exited 1`,
    });
    expect(await wait()).toBe(1800);
    expect(await refusal()).toContain("next probe at");
    expect((await claimRaw("anvil", 1)).status).toBe(200);
    expect((await claimRaw(null, 1)).status).toBe(200);
  });

  it("starts the count again after a launch", async () => {
    await seed(1);
    await failLaunch("alpine");
    const { run_name } = await launch("alpine");
    await weblog(run_name, "started");
    await exit(run_name, 1);
    await failLaunch("alpine");
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 1 });
  });

  const task = (run: string, event: string, task_id = 1) =>
    weblog(run, event, { trace: { task_id, process: "p", status: "RUNNING" } });
  const succeed = (run: string) => weblog(run, "completed", { metadata: { workflow: { success: true } } });

  it.each([
    ["a task event and `completed`", async (r: string) => { await task(r, "process_started"); await succeed(r); }],
    ["a task event only", (r: string) => task(r, "process_started")],
    ["`completed` only", succeed],
    ["the wrapper's exit 0 only", (r: string) => exit(r, 0, 9000)],
  ])("starts the count again when `started` was lost and the launch shows in %s", async (_, end) => {
    await seed(3);
    await failLaunch("alpine", 1);
    await end((await launch("alpine", 1)).run_name);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 0 });
    await failLaunch("alpine", 1);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 1 });
  });

  it.each([["started"], ["process_started"]])("keeps a newer count when a run known from `%s` sends more", async (firstEvent) => {
    await seed(3);
    const { run_name } = await launch("alpine", 1);
    await task(run_name, firstEvent);
    await failLaunch("alpine", 1);
    await task(run_name, "process_submitted", 2);
    await weblog(run_name, "started");
    await succeed(run_name);
    await exit(run_name, 0, 9000);
    await task(run_name, "process_completed", 2);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 1 });
  });

  it("keeps a newer count when a task event arrives after its run closed", async () => {
    await seed(3);
    const { run_name } = await launch("alpine", 1);
    await exit(run_name, 0, 9000);
    await failLaunch("alpine", 1);
    await task(run_name, "process_completed");
    expect(await breaker()).toMatchObject({ failed_launches: 1 });
  });

  /** Apply a weblog event on its own connection, running `during` once, right after its first query that matches. */
  async function applyPaused(body: Record<string, unknown>, after: RegExp, during: () => Promise<void>) {
    const client = await connect(env);
    let paused = false;
    const db = new Proxy(client, {
      get(target, key) {
        if (key !== "query") return Reflect.get(target, key, target);
        return async (text: string, values?: unknown[]) => {
          const res = await target.query(text, values);
          if (!paused && after.test(text)) {
            paused = true;
            await during();
          }
          return res;
        };
      },
    });
    try {
      await new ControlStore(db, deadlinePolicy(env)).applyWeblogEvent(body);
    } finally {
      await client.end();
    }
    expect(paused).toBe(true);
  }

  it.each([["process_started"], ["started"]])("stays open when a `%s` overlaps the task event that was first", async (event) => {
    await seed(3);
    const { run_name } = await launch("alpine", 1);
    const trace = { task_id: 1, process: "p", status: "RUNNING" };
    await applyPaused({ runName: run_name, event, trace }, /as news/, async () => {
      await task(run_name, "process_started");
      await failLaunch("alpine", 1);
      await failLaunch("alpine", 1);
    });
    expect(await breaker()).toMatchObject({ state: "open", failed_launches: 2 });
    expect(await sql(`select 1 from task_events where run_name = $1 and event = 'process_started'`, [run_name])).toHaveLength(1);
  });

  it("locks the run before the job when a run's first sign is MARK_COMPLETE, as a close does", async () => {
    await seed(1);
    const { run_name, jobs: [job] } = await launch("alpine");
    const trace = { task_id: 1, process: "MARK_COMPLETE", tag: job.sample_id, status: "COMPLETED" };
    let free: unknown[] | undefined;
    await applyPaused({ runName: run_name, event: "process_completed", trace }, /update jobs set status = 'completed'/, async () => {
      free = await sql(`select 1 from runs where run_name = $1 for update skip locked`, [run_name]);
    });
    expect(free).toEqual([]);
    expect(await jobs()).toMatchObject([{ status: "completed" }]);
  });

  it("probes with one sample, one probe at a time, and closes when it launches", async () => {
    await seed(5);
    await openAndWait();
    const probe = await launch("alpine", 50);
    expect(probe.jobs).toHaveLength(1);
    expect(await refusal()).toBe(`circuit breaker open: waiting for probe ${probe.run_name}`);
    await weblog(probe.run_name, "started");
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 0, wait_seconds: null, probe_run: null });
    expect((await launch("alpine", 50)).jobs).toHaveLength(4);
  });

  it("closes on a probe's task event when `started` was lost", async () => {
    await seed(2);
    await openAndWait();
    const probe = await launch("alpine");
    await weblog(probe.run_name, "process_submitted", { trace: { task_id: 1, process: "p", status: "SUBMITTED" } });
    expect(await breaker()).toMatchObject({ state: "closed" });
  });

  /** MARK_COMPLETE as nf-client's shutdown watchdog replays it: no task_id. */
  const replay = (run: string, tag: string) =>
    weblog(run, "process_completed", { trace: { process: "MARK_COMPLETE", tag, status: "COMPLETED" } });

  it("closes on a probe's replayed MARK_COMPLETE when every earlier event was lost, and the original still lands", async () => {
    await seed(2);
    await openAndWait();
    const probe = await launch("alpine");
    const tag = probe.jobs[0].sample_id;
    await replay(probe.run_name, tag);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 0, probe_run: null });
    expect(await sql(`select 1 from task_events`)).toEqual([]);
    await exit(probe.run_name, 143);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 0, wait_seconds: null });
    await weblog(probe.run_name, "process_completed", { trace: { task_id: 7, process: "MARK_COMPLETE", tag, status: "COMPLETED" } });
    expect(await sql(`select run_name, task_id from task_events`)).toEqual([{ run_name: probe.run_name, task_id: "7" }]);
    expect((await jobs()).map((j) => j.status).sort()).toEqual(["completed", "pending"]);
  });

  it("counts a replayed MARK_COMPLETE once per run, and not when it completes nothing", async () => {
    await seed(4);
    const run = await launch("alpine", 2);
    await failLaunch("alpine", 1);
    await replay(run.run_name, "no-such-sample");
    expect(await breaker()).toMatchObject({ failed_launches: 1 });
    await replay(run.run_name, run.jobs[0].sample_id);
    expect(await breaker()).toMatchObject({ failed_launches: 0 });
    await failLaunch("alpine", 1);
    await replay(run.run_name, run.jobs[1].sample_id);
    await weblog(run.run_name, "process_submitted", { trace: { task_id: 1, process: "p", status: "SUBMITTED" } });
    await weblog(run.run_name, "started");
    await exit(run.run_name, 143);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 1 });
  });

  it.each([
    ["was closed by a Worker without breakers", (r: string) =>
      sql(`update runs set status = 'failed', completed_at = now(), claim_expires_at = null, submit_deadline = null,
                  liveness_deadline = null where run_name = $1`, [r])],
    ["is missing", () => sql(`update cluster_breakers set probe_run = 'gone'`)],
  ])("probes again when the probe's run %s", async (_, strand) => {
    await seed(4);
    await openAndWait();
    const stranded = await launch("alpine");
    await strand(stranded.run_name);
    const next = await launch("alpine");
    expect(next.jobs).toHaveLength(1);
    expect(await breaker()).toMatchObject({ state: "open", probe_run: next.run_name });
    expect(await refusal()).toBe(`circuit breaker open: waiting for probe ${next.run_name}`);
    await weblog(next.run_name, "started");
    expect(await breaker()).toMatchObject({ state: "closed" });
  });

  it("stays open on a task event of a run that launched before it opened, and closes when a queued one launches", async () => {
    await seed(4);
    const old = await launch("alpine", 1);
    await weblog(old.run_name, "started");
    const queued = await launch("alpine", 1);
    await failLaunch("alpine", 1);
    await failLaunch("alpine", 1);
    await weblog(old.run_name, "process_submitted", { trace: { task_id: 1, process: "p", status: "SUBMITTED" } });
    await exit(old.run_name, 0, 9000);
    expect(await breaker()).toMatchObject({ state: "open" });
    await weblog(queued.run_name, "started");
    expect(await breaker()).toMatchObject({ state: "closed" });
  });

  it("doubles the wait after each failed probe, up to 4 hours", async () => {
    await seed(20);
    await openAndWait();
    for (const s of [3600, 7200, 14400, 14400]) {
      const probe = await failLaunch("alpine");
      expect(await breaker()).toMatchObject({ state: "open", wait_seconds: s, probe_run: null, reason: `probe ${probe}: wrapper exited 1` });
      expect(await wait()).toBe(s);
      await endWait();
    }
  });

  it("stays open and doubles the wait when a probe fails after 10 minutes without a word from Nextflow", async () => {
    await seed(3);
    await openAndWait();
    const probe = await launch("alpine");
    await exit(probe.run_name, 1, 601);
    expect(await breaker()).toMatchObject({ state: "open", wait_seconds: 3600, probe_run: null, failed_launches: 2 });
    expect((await jobs()).map((j) => j.retry_count).sort()).toEqual([0, 0, 1]);
    expect(await refusal()).toContain("next probe at");
  });

  it("stays closed when a probe that launched fails after 10 minutes", async () => {
    await seed(3);
    await openAndWait();
    const probe = await launch("alpine");
    await weblog(probe.run_name, "started");
    await exit(probe.run_name, 1, 601);
    expect(await breaker()).toMatchObject({ state: "closed", failed_launches: 0 });
  });

  it("doubles the wait only for the probe, not for runs claimed before it opened", async () => {
    await seed(3);
    const runs = [await launch("alpine", 1), await launch("alpine", 1), await launch("alpine", 1)];
    for (const r of runs) await exit(r.run_name, 1);
    expect(await breaker()).toMatchObject({ state: "open", wait_seconds: 1800, failed_launches: 3 });
    expect((await jobs()).every((j) => j.retry_count === 0)).toBe(true);
  });

  it("doubles the wait when the probe's claim expires or its wrapper goes silent", async () => {
    await seed(3);
    const client = await connect(env);
    try {
      const store = new ControlStore(client, deadlinePolicy(env));
      await sql(`insert into deadline_sweep (id, last_swept_at) values (1, now())`);
      await openAndWait();
      const claimed = (await (await claimRaw("alpine")).json()) as any;
      await sql(`update runs set claim_expires_at = now() where run_name = $1`, [claimed.run_name]);
      expect((await store.sweepDeadlines()).expired_claims).toBe(1);
      expect(await breaker()).toMatchObject({ state: "open", wait_seconds: 3600, probe_run: null, failed_launches: 2 });
      await endWait();
      const silent = await launch("alpine");
      await sql(`update runs set liveness_deadline = now() where run_name = $1`, [silent.run_name]);
      expect((await store.sweepDeadlines()).liveness_failures).toBe(1);
      expect(await breaker()).toMatchObject({ state: "open", wait_seconds: 7200, probe_run: null });
    } finally {
      await client.end();
    }
  });

  it("probes with a job that hasn't failed to launch, before one with a higher priority that has", async () => {
    await seed(2);
    await sql(`update jobs set priority = 5 where sample_id = 's0'`);
    await openAndWait(); // both launches took s0
    await launch("alpine");
    expect(await sql(`select sample_id from jobs where status = 'submitted'`)).toEqual([{ sample_id: "s1" }]);
  });

  it("stays ready to probe when nothing is pending", async () => {
    await seed(1);
    await openAndWait();
    await sql(`update jobs set status = 'completed', completed_at = now(), run_name = (select min(run_name) from runs)`);
    expect(await refusal()).toBeNull();
    expect(await breaker()).toMatchObject({ state: "open", probe_run: null });
  });
});

describe("a Nov 8-style burst", () => {
  it("launches few runs in 12 hours and dead-letters nothing", async () => {
    await seed(50);
    let seconds = 0;
    let runs = 0;
    while (seconds < 12 * 3600) {
      const res = await claimRaw("alpine");
      if (res.status === 200) {
        runs += 1;
        const { run_name } = (await res.json()) as any;
        await post("/api/dispatch/submitted", { run_name });
        await exit(run_name, 1);
      } else {
        seconds += await wait();
        await endWait();
      }
    }
    expect(runs).toBe(7); // two full batches, then probes at 0.5, 1.5, 3.5, 7.5 and 11.5 h
    expect((await jobs()).filter((j) => j.status !== "pending" || j.retry_count !== 0)).toEqual([]);
    expect(await sql(`select 1 from dead_letter`)).toEqual([]);
  }, 60_000);
});

describe("admin open and close", () => {
  const open = (body: unknown = {}, cluster = "alpine") => post(`/api/admin/breakers/${cluster}/open`, body);

  it("holds a cluster's claims until an admin closes it, whatever its runs do", async () => {
    await seed(3);
    const queued = await launch("alpine", 1);
    expect(await (await open({ reason: "maintenance" })).json()).toMatchObject({ state: "held", reason: "maintenance", probe_at: null });
    expect(await refusal()).toBe("circuit breaker held open by an admin");
    await weblog(queued.run_name, "started");
    expect(await breaker()).toMatchObject({ state: "held" });

    expect(await (await post("/api/admin/breakers/alpine/close", {})).json()).toMatchObject({ state: "closed", failed_launches: 0 });
    expect((await claimRaw("alpine")).status).toBe(200);
  });

  it("closes an open breaker, and takes over one with a probe in flight", async () => {
    await seed(3);
    await openAndWait();
    const probe = await launch("alpine");
    expect(await (await open()).json()).toMatchObject({ state: "held", probe_run: null });
    await exit(probe.run_name, 1);
    expect(await breaker()).toMatchObject({ state: "held", reason: "opened by an admin" });
    await post("/api/admin/breakers/alpine/close", {});
    expect((await launch("alpine")).jobs).toHaveLength(3);
  });

  it("answers 404 for a cluster no claim has named, and 422 for a bad body", async () => {
    expect((await open({}, "alpin")).status).toBe(404);
    expect((await post("/api/admin/breakers/alpin/close", {})).status).toBe(404);
    expect((await open({ reason: 5 })).status).toBe(422);
  });
});
