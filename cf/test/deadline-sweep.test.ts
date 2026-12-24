/**
 * The deadline sweep (#444), against the real Worker code on a real Postgres: ControlStore.sweepDeadlines
 * and the `scheduled` handler. Ports spec #374's cases of the Python sweep. Deadlines are moved with SQL;
 * everything else is seeded through the HTTP routes.
 */
import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { Client } from "pg";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { ARCHIVE_CRON, ControlStore, SWEEP_CRON, deadlinePolicy } from "../src/control-store";
import { connect } from "../src/db";
import { post, resetDb, runEvent, sql, weblog } from "./support";

let seq = 0;

/** A workflow `name` with `samples` samples, claimed into one run that has reached `stage`. */
async function seedRun(name: string, stage: "claimed" | "submitted" | "running", maxRetries = 1, samples = 1) {
  const wf = (await (await post("/api/workflows", {
    workflow_id: name, version: "1", repository_url: "https://example.org/wf", revision: "main",
    max_retries: maxRetries, collections: [name],
  })).json()) as any;
  for (let i = 0; i < samples; i++) {
    await post("/api/samples", { sample_id: `${name}-s${i}`, ncbi_accession: `SRR8${String(++seq).padStart(5, "0")}`, collection: name });
  }
  await post("/api/admin/reconcile-jobs", {});
  const batch = (await (await post("/api/dispatch/batch", { limit: samples, workflow_id: name })).json()) as any;
  const runName = batch.run_name as string;
  if (stage !== "claimed") await post("/api/dispatch/submitted", { run_name: runName });
  if (stage === "running") {
    await weblog(runName, "started");
    await runEvent(runName, { type: "heartbeat" });
  }
  return { runName, pk: wf.id as number, tags: batch.jobs.map((j: any) => j.sample_id as string) };
}

const run = async (runName: string) => (await sql(`select * from runs where run_name = $1`, [runName]))[0];
const jobs = (runName: string) => sql(`select * from jobs where run_name = $1 order by id`, [runName]);
const jobsOf = (pk: number) => sql(`select * from jobs where workflow_pk = $1 order by id`, [pk]);
const expire = (runName: string, column: "claim_expires_at" | "submit_deadline" | "liveness_deadline") =>
  sql(`update runs set ${column} = now() - interval '1 second' where run_name = $1`, [runName]);

let client: Client;
let store: ControlStore;

beforeAll(resetDb);
beforeEach(async () => {
  await sql("delete from deadline_sweep");
  await sql("update runs set claim_expires_at = null, submit_deadline = null, liveness_deadline = null");
  client = await connect(env);
  store = new ControlStore(client, deadlinePolicy(env));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await client.end();
});

describe("claim expiry", () => {
  it("claim expiry requeues without burning a retry", async () => {
    const { runName } = await seedRun("sw-claim", "claimed");
    await expire(runName, "claim_expires_at");
    const r = await store.sweepDeadlines();
    expect(r.expired_claims).toBe(1);
    const row = await run(runName);
    expect(row.status).toBe("expired");
    expect(row.slurm_reason).toBe("claim expired without submitted confirmation");
    expect(row.completed_at).not.toBeNull();
    expect([row.claim_expires_at, row.submit_deadline, row.liveness_deadline]).toEqual([null, null, null]);
    const [job] = await sql(`select * from jobs where sample_id = 'sw-claim-s0'`);
    expect(job).toMatchObject({ status: "pending", run_name: null, retry_count: 0 });
  });

  it("an unexpired deadline is left alone", async () => {
    const { runName } = await seedRun("sw-alone", "claimed");
    const before = await run(runName);
    const r = await store.sweepDeadlines();
    expect(r).toMatchObject({ skipped: false, shifted: 0, expired_claims: 0, backstop_failures: 0, liveness_failures: 0, errors: 0 });
    const after = await run(runName);
    expect(after.status).toBe("claimed");
    expect(after.claim_expires_at).toEqual(before.claim_expires_at);
    expect((await jobs(runName))[0].status).toBe("claimed");
  });
});

describe("liveness and backstop expiry", () => {
  it("liveness expiry retries within budget", async () => {
    const { runName } = await seedRun("sw-retry", "running", 1);
    await expire(runName, "liveness_deadline");
    const r = await store.sweepDeadlines();
    expect(r.liveness_failures).toBe(1);
    const row = await run(runName);
    expect(row.status).toBe("failed");
    expect(row.slurm_reason).toContain("presumed dead");
    const [job] = await sql(`select * from jobs where sample_id = 'sw-retry-s0'`);
    expect(job).toMatchObject({ status: "pending", run_name: null, retry_count: 1 });
    expect(await sql(`select 1 from dead_letter where job_id = $1`, [job.id])).toHaveLength(0);
  });

  it("liveness expiry dead-letters", async () => {
    const { runName } = await seedRun("sw-dead", "running", 0);
    await expire(runName, "liveness_deadline");
    await store.sweepDeadlines();
    const [job] = await sql(`select * from jobs where sample_id = 'sw-dead-s0'`);
    expect(job.status).toBe("failed");
    expect(job.failed_at).not.toBeNull();
    expect(job.failure_reason).toContain("presumed dead");
    const dl = await sql(`select * from dead_letter where job_id = $1`, [job.id]);
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ run_name: runName, resolved_at: null });
    expect(dl[0].reason).toContain("presumed dead");
  });

  it("backstop expiry fails the run", async () => {
    const { runName } = await seedRun("sw-backstop", "submitted", 0);
    await expire(runName, "submit_deadline");
    const r = await store.sweepDeadlines();
    expect(r.backstop_failures).toBe(1);
    const row = await run(runName);
    expect(row).toMatchObject({ status: "failed", slurm_reason: "no wrapper activity within submit backstop" });
    expect((await sql(`select * from jobs where sample_id = 'sw-backstop-s0'`))[0].status).toBe("failed");
  });

  it("a failed run keeps its completed jobs", async () => {
    const { runName, tags } = await seedRun("sw-keep", "running", 1, 2);
    await weblog(runName, "process_completed", { trace: { tag: tags[0], process: "wf:MARK_COMPLETE", status: "COMPLETED" } });
    await expire(runName, "liveness_deadline");
    await store.sweepDeadlines();
    const statuses = (await jobs(runName)).map((j) => j.status);
    expect(statuses).toEqual(["completed"]);
    expect(await sql(`select status from jobs where sample_id like 'sw-keep-%' order by status`)).toEqual([
      { status: "completed" },
      { status: "pending" },
    ]);
  });
});

describe("outage grace", () => {
  it("outage grace pushes open deadlines out by the gap", async () => {
    const claimed = await seedRun("sw-g-claimed", "claimed");
    const submitted = await seedRun("sw-g-submitted", "submitted");
    const running = await seedRun("sw-g-running", "running");
    await sql(`insert into deadline_sweep values (1, now() - interval '2 hours')`);
    for (const [r, column, left] of [
      [claimed, "claim_expires_at", "1 minute"],
      [submitted, "submit_deadline", "5 minutes"],
      [running, "liveness_deadline", "5 minutes"],
    ] as const) {
      await sql(`update runs set ${column} = (select last_swept_at from deadline_sweep) + $2::interval where run_name = $1`, [r.runName, left]);
    }
    const r = await store.sweepDeadlines();
    expect(r.shifted).toBe(3);
    expect(r.gap_seconds).toBeGreaterThan(7190);
    expect(r.gap_seconds).toBeLessThan(7300);
    expect(r.expired_claims + r.backstop_failures + r.liveness_failures).toBe(0);
    for (const [r, column, left] of [
      [claimed, "claim_expires_at", "00:01:00"],
      [submitted, "submit_deadline", "00:05:00"],
      [running, "liveness_deadline", "00:05:00"],
    ] as const) {
      const [row] = await sql(`select (${column} - (select last_swept_at from deadline_sweep))::text as left from runs where run_name = $1`, [r.runName]);
      expect(row.left).toBe(left);
      expect((await run(r.runName)).status).not.toMatch(/failed|expired/);
    }

    // Continuing: the shifted deadline still fires once the gap is normal.
    await sql(`update deadline_sweep set last_swept_at = now() - interval '30 seconds'`);
    await expire(running.runName, "liveness_deadline");
    const next = await store.sweepDeadlines();
    expect(next.shifted).toBe(0);
    expect((await run(running.runName)).status).toBe("failed");
  });

  it("a gap within the liveness window does not shift", async () => {
    const { runName } = await seedRun("sw-g-within", "claimed");
    await sql(`insert into deadline_sweep values (1, now() - interval '9 minutes')`);
    await expire(runName, "claim_expires_at");
    const r = await store.sweepDeadlines();
    expect(r.shifted).toBe(0);
    expect((await run(runName)).status).toBe("expired");
  });

  it("the first sweep does not shift", async () => {
    const { runName } = await seedRun("sw-g-first", "claimed");
    await expire(runName, "claim_expires_at");
    const r = await store.sweepDeadlines();
    expect(r.gap_seconds).toBeNull();
    expect(r.shifted).toBe(0);
    expect((await run(runName)).status).toBe("expired");
    expect((await sql(`select last_swept_at from deadline_sweep where id = 1`))[0].last_swept_at).not.toBeNull();
  });
});

describe("concurrency and failure", () => {
  const other = async () => {
    const c = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    await c.connect();
    return c;
  };

  it("a concurrent sweep is skipped", async () => {
    const { runName } = await seedRun("sw-conc", "claimed");
    await sql(`insert into deadline_sweep values (1, now())`);
    await expire(runName, "claim_expires_at");
    const c = await other();
    try {
      await c.query("begin");
      await c.query("select 1 from deadline_sweep where id = 1 for update");
      const r = await store.sweepDeadlines();
      expect(r.skipped).toBe(true);
      expect((await run(runName)).status).toBe("claimed");
    } finally {
      await c.query("rollback");
      await c.end();
    }
  });

  it("a locked run is skipped until released", async () => {
    const { runName } = await seedRun("sw-lock", "claimed");
    await expire(runName, "claim_expires_at");
    const c = await other();
    try {
      await c.query("begin");
      await c.query("select 1 from runs where run_name = $1 for update", [runName]);
      const r = await store.sweepDeadlines();
      expect(r.expired_claims).toBe(0);
      expect((await run(runName)).status).toBe("claimed");
    } finally {
      await c.query("rollback");
      await c.end();
    }
    expect((await store.sweepDeadlines()).expired_claims).toBe(1);
    expect((await run(runName)).status).toBe("expired");
  });

  it("a no-op transition disarms the deadline", async () => {
    const { runName } = await seedRun("sw-noop", "submitted");
    await sql(`update runs set submit_deadline = null, claim_expires_at = now() - interval '1 second' where run_name = $1`, [runName]);
    await store.sweepDeadlines();
    const row = await run(runName);
    expect(row.status).toBe("submitted");
    expect([row.claim_expires_at, row.submit_deadline, row.liveness_deadline]).toEqual([null, null, null]);
  });

  it("a transition that fails after its writes rolls back alone", async () => {
    const bad = await seedRun("sw-fail-bad", "running");
    const good = await seedRun("sw-fail-good", "running");
    await expire(bad.runName, "liveness_deadline");
    await expire(good.runName, "liveness_deadline");
    expect(bad.runName < good.runName).toBe(true); // the sweep's order: the failure comes first
    const before = { run: await run(bad.runName), jobs: await jobs(bad.runName) };
    expect(before.jobs).toHaveLength(1);
    const close = (store as any).close.bind(store);
    let written: unknown;
    vi.spyOn(store as any, "close").mockImplementation((async (runName: string, ...rest: unknown[]) => {
      const result = await close(runName, ...rest);
      if (runName === bad.runName) {
        // Seen from inside the transaction, the run and its job are already changed.
        written = (await client.query(
          `select status, (select count(*) from jobs where run_name = $1) as jobs from runs where run_name = $1`,
          [runName],
        )).rows[0];
        await client.query("select 1/0");
      }
      return result;
    }) as any);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await store.sweepDeadlines();
    expect(r.errors).toBe(1);
    expect(written).toEqual({ status: "failed", jobs: 0 });
    expect({ run: await run(bad.runName), jobs: await jobs(bad.runName) }).toEqual(before);
    expect(before.run).toMatchObject({ status: "running", liveness_deadline: expect.any(Date) });
    expect((await run(good.runName)).status).toBe("failed");
    expect(await jobs(good.runName)).toHaveLength(0);
    expect((await sql(`select last_swept_at from deadline_sweep where id = 1`))[0].last_swept_at).not.toBeNull();
  });

  it("the per-sweep cap leaves the rest for the next sweep", async () => {
    for (const n of ["a", "b", "c"]) await expire((await seedRun(`sw-cap-${n}`, "claimed")).runName, "claim_expires_at");
    expect((await store.sweepDeadlines(2)).expired_claims).toBe(2);
    expect((await store.sweepDeadlines(2)).expired_claims).toBe(1);
  });
});

describe("scheduled()", () => {
  const fire = async (cron: string) => {
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron }), env, ctx);
    await waitOnExecutionContext(ctx);
  };

  it("scheduled() runs the sweep on the minute cron", async () => {
    const { runName } = await seedRun("sw-cron", "claimed");
    await expire(runName, "claim_expires_at");
    await fire(SWEEP_CRON);
    expect((await run(runName)).status).toBe("expired");
  });

  it("scheduled() ignores an unknown cron", async () => {
    const { runName } = await seedRun("sw-cron-other", "claimed");
    await expire(runName, "claim_expires_at");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await fire("0 0 * * *");
    expect((await run(runName)).status).toBe("claimed");
    expect(ARCHIVE_CRON).not.toBe("0 0 * * *");
  });
});
