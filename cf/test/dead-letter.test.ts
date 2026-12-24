/** GET /admin/dead-letter and the filtered requeue (#445, #299). */
import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import * as S from "../src/schemas";
import { TOKEN, get, post, resetDb, weblog } from "./support";

let a: { pk: number; job: number };
let b: { pk: number; job: number };

/** Register a workflow with no retries, one sample in its own collection, and dead-letter it over HTTP. */
async function deadLetter(name: string, srr: string) {
  const wf = (await (await post("/api/workflows", { workflow_id: name, version: "1", repository_url: "u", revision: "r", max_retries: 0, collections: [name] })).json()) as any;
  await post("/api/samples", { sample_id: `s-${name}`, ncbi_accession: srr, collection: name });
  await post("/api/admin/reconcile-jobs", {});
  const batch = (await (await post("/api/dispatch/batch", { limit: 5, workflow_id: name })).json()) as any;
  await post("/api/dispatch/submitted", { run_name: batch.run_name, executor_job_id: "1" });
  await weblog(batch.run_name, "started");
  await weblog(batch.run_name, "completed");
  const list = (await (await get(`/api/admin/dead-letter?workflow_pk=${wf.id}`)).json()) as any;
  return { pk: wf.id as number, job: list.items[0].job_id as number };
}

const total = async (q: string) => ((await (await get(`/api/admin/dead-letter?${q}`)).json()) as any).total as number;
const requeue = (body: unknown) => post("/api/admin/requeue-dead-letter", body);

beforeAll(async () => {
  await resetDb();
  a = await deadLetter("dla", "SRR300001");
  b = await deadLetter("dlb", "SRR300002");
});

describe("dead-letter admin", () => {
  it("lists newest first with every field", async () => {
    const res = await get("/api/admin/dead-letter");
    const list = S.DeadLetterList.parse(await res.json());
    expect(list.total).toBe(2);
    expect(list.items.map((i) => i.job_id)).toEqual([b.job, a.job]);
    expect(list.items[0]).toMatchObject({ job_status: "failed", resolved_at: null, collections: ["dlb"], workflow_pk: b.pk });
    expect(list.items[0].readset_id).toMatch(/^RS\./);
    expect(list.items[0].reason).not.toBe("");
  });

  it("gives the failure reason in the jobs list", async () => {
    const { items } = S.JobList.parse(await (await get(`/api/workflows/${a.pk}/jobs?status=failed`)).json());
    const letters = (await (await get(`/api/admin/dead-letter?workflow_pk=${a.pk}`)).json()) as any;
    expect(items.map((i) => [i.job_id, i.failure_reason])).toEqual([[a.job, letters.items[0].reason]]);
  });

  it("filters by workflow_pk, collection and resolved, and rejects bad values", async () => {
    expect(await total(`workflow_pk=${a.pk}`)).toBe(1);
    expect(await total("collection=dlb")).toBe(1);
    expect(await total("resolved=true")).toBe(0);
    expect(await total("resolved=false")).toBe(2);
    expect((await get("/api/admin/dead-letter?resolved=maybe")).status).toBe(422);
    expect((await get("/api/admin/dead-letter?workflow_pk=x")).status).toBe(422);
    expect((await get("/api/admin/dead-letter?workflow_pk=2147483648")).status).toBe(422);
    expect(await total("workflow_pk=2147483647")).toBe(0);
  });

  it("rejects a malformed body with 422 and changes nothing", async () => {
    expect((await requeue({ job_ids: "x" })).status).toBe(422);
    const raw = await SELF.fetch("https://x/api/admin/requeue-dead-letter", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: "{not json",
    });
    expect(raw.status).toBe(422);
    expect(await total("resolved=false")).toBe(2);
  });

  it("rejects an unknown key with 422 instead of requeueing everything", async () => {
    for (const body of [{ job_id: [a.job] }, { workflow: a.pk }, { job_ids: [a.job], colection: "dla" }]) {
      expect((await requeue(body)).status).toBe(422);
    }
    expect(await total("resolved=false")).toBe(2);
  });

  it("rejects ids outside int4 with 422", async () => {
    for (const body of [{ workflow_pk: 2147483648 }, { job_ids: [a.job, 2147483648] }, { job_ids: [-2147483649] }]) {
      expect((await requeue(body)).status).toBe(422);
    }
    expect(await total("resolved=false")).toBe(2);
  });

  it("requeues selectively", async () => {
    expect(await (await requeue({ job_ids: [a.job] })).json()).toEqual({ requeued: 1 });
    const jobs = (pk: number) => get(`/api/workflows/${pk}/job-summary`).then((r) => r.json()) as Promise<any>;
    expect((await jobs(a.pk)).pending).toBe(1);
    expect((await jobs(b.pk)).failed).toBe(1);
    const requeued = (await (await get(`/api/workflows/${a.pk}/jobs`)).json()) as any;
    expect(requeued.items[0]).toMatchObject({ status: "pending", failure_reason: null });
    expect(await total(`resolved=true&workflow_pk=${a.pk}`)).toBe(1);
    expect(await (await requeue({ job_ids: [] })).json()).toEqual({ requeued: 0 });
    expect(await (await requeue({ workflow_pk: a.pk })).json()).toEqual({ requeued: 0 });
    expect(await (await requeue({ collection: "dlb" })).json()).toEqual({ requeued: 1 });
  });

  it("requeues everything left when sent no body at all", async () => {
    const c = await deadLetter("dlc", "SRR300003");
    expect(await total("resolved=false")).toBe(1);
    const res = await SELF.fetch("https://x/api/admin/requeue-dead-letter", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ requeued: 1 });
    expect(await total(`resolved=true&workflow_pk=${c.pk}`)).toBe(1);
  });
});
