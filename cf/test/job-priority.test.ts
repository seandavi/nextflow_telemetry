/**
 * Job priority (#420): claim order by priority and POST /admin/job-priority, against the
 * real Worker on a real Postgres (no mocks).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { authExempt } from "../src/index";
import * as S from "../src/schemas";
import { post, resetDb, sql } from "./support";

/** Workflows wf-a and wf-b (md5-keyed, so a batch names samples as seeded) and the given pending jobs. */
async function seeded(jobs: { sample: string; wf: "wf-a" | "wf-b"; priority: number; created: string }[]) {
  await resetDb();
  const pk: Record<string, number> = {};
  for (const name of ["wf-a", "wf-b"]) {
    pk[name] = (
      await sql(
        `insert into workflows (workflow_id, version, repository_url, revision, sample_key)
         values ($1, '1', 'u', 'r', 'sample_id') returning id`,
        [name],
      )
    )[0].id;
  }
  for (const j of jobs) {
    await sql(`insert into samples (sample_id) values ($1) on conflict do nothing`, [j.sample]);
    await sql(
      `insert into jobs (sample_id, workflow_pk, workflow_id, workflow_version, status, priority, created_at)
       values ($1, $2, $3, '1', 'pending', $4, $5)`,
      [j.sample, pk[j.wf], j.wf, j.priority, j.created],
    );
  }
}

const claim = async (body: Record<string, unknown>) => ((await (await post("/api/dispatch/batch", body)).json()) as any);

describe("claimBatch orders by priority", () => {
  it("claims a priority-0 job ahead of a priority -1 job created earlier", async () => {
    await seeded([
      { sample: "old", wf: "wf-a", priority: -1, created: "2026-01-01" },
      { sample: "new", wf: "wf-a", priority: 0, created: "2026-01-02" },
    ]);
    const batch = await claim({ limit: 1, workflow_id: "wf-a" });
    expect(batch.jobs.map((j: any) => j.sample_id)).toEqual(["new"]);
  });

  it("picks the version whose best pending job has the highest priority", async () => {
    await seeded([
      { sample: "a1", wf: "wf-a", priority: -1, created: "2026-01-01" },
      { sample: "b1", wf: "wf-b", priority: 0, created: "2026-01-02" },
    ]);
    const batch = await claim({ limit: 10 });
    expect(batch.workflow_id).toBe("wf-b");
    expect(batch.jobs.map((j: any) => j.sample_id)).toEqual(["b1"]);
  });

  it("breaks equal-priority ties by oldest created_at across workflows", async () => {
    await seeded([
      { sample: "a1", wf: "wf-a", priority: 0, created: "2026-01-02" },
      { sample: "b1", wf: "wf-b", priority: 0, created: "2026-01-01" },
    ]);
    expect((await claim({ limit: 10 })).workflow_id).toBe("wf-b");
  });

  it("answers 204 when nothing is pending, and honors workflow_version", async () => {
    await seeded([{ sample: "a1", wf: "wf-a", priority: 0, created: "2026-01-01" }]);
    expect((await post("/api/dispatch/batch", { limit: 10, workflow_version: "nope" })).status).toBe(204);
    expect((await claim({ limit: 10, workflow_version: "1" })).workflow_id).toBe("wf-a");
    expect((await post("/api/dispatch/batch", { limit: 10 })).status).toBe(204);
  });
});

describe("POST /admin/job-priority", () => {
  let p1: number;
  let p2: number;

  const priorities = async () =>
    Object.fromEntries(
      (await sql(`select sample_id, workflow_pk, priority from jobs`)).map((r) => [`${r.sample_id}/${r.workflow_pk}`, r.priority]),
    );
  const setPriority = (body: unknown) => post("/api/admin/job-priority", body);

  beforeAll(async () => {
    await resetDb();
    p1 = ((await (await post("/api/workflows", {
      workflow_id: "prio-a", version: "1", repository_url: "u", revision: "r", collections: ["PZ", "PC"],
    })).json()) as any).id;
    p2 = ((await (await post("/api/workflows", {
      workflow_id: "prio-b", version: "1", repository_url: "u", revision: "r", collections: ["PC"],
    })).json()) as any).id;
    await post("/api/samples", { sample_id: "Z", ncbi_accession: "SRR100001", collection: "PZ" });
    await post("/api/samples", { sample_id: "C", ncbi_accession: "SRR100002", collection: "PC" });
    await post("/api/admin/reconcile-jobs", {});
  });

  it("updates only pending members of the collection, optionally one registration", async () => {
    let res = await setPriority({ collection_id: "PC", priority: 2 });
    expect(res.status).toBe(200);
    expect(S.JobPriorityUpdated.parse(await res.json())).toEqual({ updated: 2 });
    expect(await priorities()).toEqual({ [`C/${p1}`]: 2, [`C/${p2}`]: 2, [`Z/${p1}`]: 0 });

    res = await setPriority({ collection_id: "PC", priority: 3, workflow_pk: p2 });
    expect(await res.json()).toEqual({ updated: 1 });
    expect(await priorities()).toMatchObject({ [`C/${p2}`]: 3, [`C/${p1}`]: 2 });

    const claim = (await (await post("/api/dispatch/batch", { limit: 10, workflow_id: "prio-b" })).json()) as any;
    expect(claim.jobs).toHaveLength(1); // C/P2; registrations are readset-keyed, so the id is not "C"

    res = await setPriority({ collection_id: "PC", priority: 9 });
    expect(await res.json()).toEqual({ updated: 1 });
    expect(await priorities()).toMatchObject({ [`C/${p1}`]: 9, [`C/${p2}`]: 3 });
  });

  it("gives the same result when run twice", async () => {
    const body = { collection_id: "PZ", priority: -1 };
    const first = await setPriority(body);
    expect(await first.json()).toEqual({ updated: 1 });
    const after = await priorities();
    const second = await setPriority(body);
    expect(await second.json()).toEqual({ updated: 1 });
    expect(await priorities()).toEqual(after);
  });

  it("404s an unknown collection or workflow and 422s a bad body", async () => {
    let res = await setPriority({ collection_id: "NOPE", priority: 1 });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ detail: "Collection 'NOPE' not found" });
    res = await setPriority({ collection_id: "PZ", priority: 1, workflow_pk: 999999 });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ detail: "Collection 'PZ' or workflow 999999 not found" });

    for (const bad of [
      { priority: 1 },
      { collection_id: "PZ", priority: "high" },
      { collection_id: "PZ", priority: 1.5 },
      { collection_id: "PZ", priority: true },
      { collection_id: "PZ", priority: 1, workflow_pk: 2147483648 },
    ]) {
      res = await setPriority(bad);
      expect(res.status, JSON.stringify(bad)).toBe(422);
      expect(typeof ((await res.json()) as any).detail).toBe("string");
    }
    expect(authExempt("POST", "/api/admin/job-priority")).toBe(false);
  });
});
