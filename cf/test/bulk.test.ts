/** POST /samples/bulk (#445): NDJSON, one transaction, all or nothing. */
import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { BULK_MAX_BYTES } from "../src/registration-input";
import { readsetIdForRuns } from "../src/readset";
import { get, post, postBody, resetDb, sql } from "./support";

const NDJSON = "application/x-ndjson";
const nd = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const bulk = (rows: unknown[], query = "") => postBody(`/api/samples/bulk${query}`, nd(rows), NDJSON);
const count = async (t: string) => (await sql(`select count(*)::int as n from ${t}`))[0].n as number;

beforeAll(resetDb);

describe("POST /samples/bulk", () => {
  const rows = [
    { sample_id: "b1", ncbi_accession: "SRR100002;SRR100001" },
    { sample_id: "b2", ncbi_accession: "SRR100003", metadata: { a: 1 } },
  ];

  it("registers samples, the collection, memberships and readset runs", async () => {
    const res = await bulk(rows, "?collection=PRJBULK");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: 2, samples_inserted: 2, samples_updated: 0, collections_created: 1, memberships_added: 2, readset_runs_added: 3 });
    const s = (await (await get("/api/samples/b1")).json()) as any;
    expect(s.readset_id).toBe(await readsetIdForRuns("SRR100001;SRR100002"));
    expect(s.collections).toEqual(["PRJBULK"]);
  });

  it("is idempotent: the same body updates and adds nothing", async () => {
    expect(await (await bulk(rows, "?collection=PRJBULK")).json()).toEqual({
      received: 2, samples_inserted: 0, samples_updated: 2, collections_created: 0, memberships_added: 0, readset_runs_added: 0,
    });
  });

  it("lets the last of a duplicate sample_id win, and counts both lines as received", async () => {
    const res = await bulk([
      { sample_id: "dup", ncbi_accession: "SRR100010", metadata: { v: 1 } },
      { sample_id: "dup", ncbi_accession: "SRR100010", metadata: { v: 2 } },
    ]);
    expect(((await res.json()) as any).received).toBe(2);
    expect(((await (await get("/api/samples/dup")).json()) as any).metadata).toEqual({ v: 2 });
  });

  it("answers 409 for a run in another readset and stores nothing from the body", async () => {
    const res = await bulk([{ sample_id: "fresh", ncbi_accession: "SRR100020" }, { sample_id: "clash", ncbi_accession: "SRR100001;SRR100099" }]);
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).detail).toContain("SRR100001");
    expect((await get("/api/samples/fresh")).status).toBe(404);
  });

  it("answers 409 for two rows whose runs overlap in different readsets", async () => {
    const res = await bulk([{ sample_id: "o1", ncbi_accession: "SRR100030;SRR100031" }, { sample_id: "o2", ncbi_accession: "SRR100031" }]);
    expect(res.status).toBe(409);
    expect((await get("/api/samples/o1")).status).toBe(404);
  });

  it("answers 415 for anything but NDJSON", async () => {
    for (const type of ["text/tab-separated-values", "text/plain"]) {
      expect((await postBody("/api/samples/bulk", nd(rows), type)).status).toBe(415);
    }
  });

  it("answers 422 naming the bad line, and stores nothing", async () => {
    const res = await postBody("/api/samples/bulk", `${JSON.stringify({ sample_id: "ok1", ncbi_accession: "SRR100040" })}\n{"sample_id":"bad"}\n`, NDJSON);
    expect(res.status).toBe(422);
    expect(((await res.json()) as any).detail).toContain("line 2: ncbi_accession");
    expect((await get("/api/samples/ok1")).status).toBe(404);
  });

  it("answers 413 over the size cap and 422 for invalid UTF-8", async () => {
    expect((await postBody("/api/samples/bulk", new Uint8Array(BULK_MAX_BYTES + 1).fill(32).buffer, NDJSON)).status).toBe(413);
    expect((await postBody("/api/samples/bulk", new Uint8Array([0xff, 0xfe, 0x0a]).buffer, NDJSON)).status).toBe(422);
  });

  it("answers 200 with zero counts for an empty body", async () => {
    expect(await (await postBody("/api/samples/bulk", "\n", NDJSON)).json()).toEqual({
      received: 0, samples_inserted: 0, samples_updated: 0, collections_created: 0, memberships_added: 0, readset_runs_added: 0,
    });
  });

  it("registers 10,000 rows in one request", async () => {
    const before = await count("samples");
    const t = Date.now();
    const res = await bulk(Array.from({ length: 10_000 }, (_, i) => ({ sample_id: `scale${i}`, ncbi_accession: `SRR${2_000_000 + i}` })), "?collection=scale");
    expect(res.status).toBe(200);
    expect(Date.now() - t).toBeLessThan(15_000);
    expect(await count("samples")).toBe(before + 10_000);
  }, 30_000);

  it("needs the bearer", async () => {
    const res = await SELF.fetch("https://x/api/samples/bulk", { method: "POST", headers: { "content-type": NDJSON }, body: nd(rows) });
    expect(res.status).toBe(401);
  });
});
