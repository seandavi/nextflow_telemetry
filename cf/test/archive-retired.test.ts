/**
 * The retired-job archive (#444): ControlStore.archiveRetiredJobs, POST /admin/archive-retired and
 * the 06:00 `scheduled` cron, against the real Worker code, a real Postgres and miniflare's R2.
 */
import { createExecutionContext, createScheduledController, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "pg";
import worker from "../src/index";
import { ARCHIVE_CRON, ControlStore, deadlinePolicy } from "../src/control-store";
import { connect } from "../src/db";
import { patch, post, resetDb, sql, TOKEN, weblog } from "./support";

let seq = 0;

/** A workflow `name` with `samples` pending jobs (samples named `<name>-s<i>`). */
async function seedWorkflow(name: string, samples: number, maxRetries = 0) {
  const wf = (await (await post("/api/workflows", {
    workflow_id: name, version: "1", repository_url: "https://example.org/wf", revision: "main",
    max_retries: maxRetries, collections: [name],
  })).json()) as any;
  for (let i = 0; i < samples; i++) {
    await post("/api/samples", { sample_id: `${name}-s${i}`, ncbi_accession: `SRR7${String(++seq).padStart(5, "0")}`, collection: name });
  }
  await post("/api/admin/reconcile-jobs", {});
  return wf.id as number;
}

const retireRows = (pk: number) => sql(`update workflows set status = 'retired' where id = $1`, [pk]);
const archiveKeys = async (pk: number) => (await env.STORE.list({ prefix: `archive/jobs/${pk}/` })).objects.map((o) => o.key).sort();
const counts = async (pk: number) => ({
  jobs: (await sql(`select count(*)::int as n from jobs where workflow_pk = $1`, [pk]))[0].n as number,
  deadLetters: (await sql(`select count(*)::int as n from dead_letter dl join jobs j on j.id = dl.job_id where j.workflow_pk = $1`, [pk]))[0].n as number,
});
const archive = async (query = "") =>
  SELF.fetch(`https://x/api/admin/archive-retired${query}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });

async function lines(key: string): Promise<any[]> {
  const obj = await env.STORE.get(key);
  const text = await new Response(obj!.body.pipeThrough(new DecompressionStream("gzip"))).text();
  return text.trim().split("\n").map((l) => JSON.parse(l));
}

let client: Client;
let store: ControlStore;

beforeAll(resetDb);
beforeEach(async () => {
  await sql("delete from deadline_sweep");
  client = await connect(env);
  store = new ControlStore(client, deadlinePolicy(env));
});
afterEach(() => client.end());

describe("archive retired versions", () => {
  it("archives a retired version's jobs and dead letters, then deletes them", async () => {
    const pk = await seedWorkflow("ar-main", 3, 0);
    const other = await seedWorkflow("ar-other", 1);
    const batch = (await (await post("/api/dispatch/batch", { limit: 2, workflow_id: "ar-main" })).json()) as any;
    await post("/api/dispatch/submitted", { run_name: batch.run_name });
    await weblog(batch.run_name, "started");
    await weblog(batch.run_name, "process_completed", { trace: { tag: batch.jobs[0].sample_id, process: "wf:MARK_COMPLETE", status: "COMPLETED" } });
    await weblog(batch.run_name, "completed");
    expect(await counts(pk)).toEqual({ jobs: 3, deadLetters: 1 });
    expect((await patch(`/api/workflows/${pk}/status`, { status: "retired" })).status).toBe(200);
    expect((await counts(pk)).jobs).toBe(2); // the pending job went with the retire

    const res = await archive();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workflows_archived: 1, jobs_archived: 2 });
    const keys = await archiveKeys(pk);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/-0\.ndjson\.gz$/);
    const rows = await lines(keys[0]);
    expect(rows).toHaveLength(3);
    expect(rows.slice(0, 2).every((r) => r.workflow_pk === pk)).toBe(true);
    expect(rows.slice(0, 2).map((r) => r.status).sort()).toEqual(["completed", "failed"]);
    expect(rows[2].job_id).toBeDefined();
    expect(await counts(pk)).toEqual({ jobs: 0, deadLetters: 0 });
    expect((await counts(other)).jobs).toBe(1);
  });

  it("skips a version with jobs in flight until they land", async () => {
    const pk = await seedWorkflow("ar-flight", 1);
    const batch = (await (await post("/api/dispatch/batch", { limit: 1, workflow_id: "ar-flight" })).json()) as any;
    await retireRows(pk);
    expect(await (await archive(`?workflow_pk=${pk}`)).json()).toEqual({ workflows_archived: 0, jobs_archived: 0 });
    await sql(`update runs set claim_expires_at = now() - interval '1 second' where run_name = $1`, [batch.run_name]);
    await store.sweepDeadlines();
    expect(await (await archive(`?workflow_pk=${pk}`)).json()).toEqual({ workflows_archived: 1, jobs_archived: 1 });
  });

  it("active and unknown versions are untouched", async () => {
    const pk = await seedWorkflow("ar-active", 2);
    for (const q of [`?workflow_pk=${pk}`, "?workflow_pk=999999"]) {
      expect(await (await archive(q)).json()).toEqual({ workflows_archived: 0, jobs_archived: 0 });
    }
    expect((await counts(pk)).jobs).toBe(2);
  });

  it("writes one object per chunk", async () => {
    const pk = await seedWorkflow("ar-chunk", 5);
    await retireRows(pk);
    expect(await store.archiveRetiredJobs(env.STORE, pk, 2)).toEqual({ workflows_archived: 1, jobs_archived: 5 });
    const keys = await archiveKeys(pk);
    expect(keys).toHaveLength(3);
    expect(keys.map((k) => k.match(/-(\d+)\.ndjson\.gz$/)![1])).toEqual(["0", "2", "4"]);
  });

  it("a failed put keeps every row", async () => {
    const pk = await seedWorkflow("ar-fail", 3);
    await retireRows(pk);
    const before = await counts(pk);
    await expect(
      store.archiveRetiredJobs({ put: async () => { throw new Error("r2 down"); } } as any, pk),
    ).rejects.toThrow("r2 down");
    expect(await counts(pk)).toEqual(before);
    expect(before.jobs).toBe(3);
  });

  it("the route needs the bearer token and validates workflow_pk", async () => {
    expect((await SELF.fetch("https://x/api/admin/archive-retired", { method: "POST" })).status).toBe(401);
    expect((await archive("?workflow_pk=abc")).status).toBe(422);
    const ok = await archive();
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as any;
    expect(typeof body.workflows_archived).toBe("number");
    expect(typeof body.jobs_archived).toBe("number");
  });

  it("scheduled() runs the archive on the 06:00 cron", async () => {
    const pk = await seedWorkflow("ar-cron", 2);
    await retireRows(pk);
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: ARCHIVE_CRON }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect((await counts(pk)).jobs).toBe(0);
    expect(await archiveKeys(pk)).toHaveLength(1);
  });
});
