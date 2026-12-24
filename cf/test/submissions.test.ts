/** POST /submissions and GET /submissions/{id} (#445), with ENA mocked. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as S from "../src/schemas";
import { ENA_ROWS, resetDb, sql, workerCall } from "./support";

const ROWS = ENA_ROWS.map((r) => ({ ...r, library_strategy: "WGS", library_source: "METAGENOMIC" }));
const ena = (rows: unknown, status = 200) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(rows), { status }));
const submit = (body: unknown, headers?: Record<string, string>) => workerCall("POST", "/api/submissions", body, headers);
const count = async (t: string, where = "true") => (await sql(`select count(*)::int as n from ${t} where ${where}`))[0].n as number;

beforeAll(resetDb);
afterEach(() => vi.restoreAllMocks());

describe("submissions", () => {
  it("dry run previews and writes nothing", async () => {
    ena(ROWS);
    const res = await submit({ accession: "PRJNA1", dry_run: true });
    expect(res.status).toBe(201);
    const r = S.SubmissionReceipt.parse(await res.json());
    expect(r).toMatchObject({ status: "dry_run", submission_id: "", samples_found: 2, samples_added: 2, samples_existing: 0 });
    expect(r.library_composition).not.toBeNull();
    expect(r.estimate).not.toBeNull();
    for (const t of ["samples", "collections", "submissions"]) expect(await count(t)).toBe(0);
  });

  let id: string;
  it("a real run registers samples, collection, memberships and readset runs, and records the submission", async () => {
    ena(ROWS);
    const res = await submit({ accession: "PRJNA1" });
    expect(res.status).toBe(201);
    const r = S.SubmissionReceipt.parse(await res.json());
    id = r.submission_id;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(r).toMatchObject({ status: "succeeded", source: "bioproject", type: "project", collection_id: "PRJNA1", samples_added: 2, samples_existing: 0 });
    expect(r).not.toHaveProperty("v2_written");
    const s = await sql(`select readset_id, metadata from samples order by id`);
    expect(s.every((x) => x.readset_id?.startsWith("RS."))).toBe(true);
    expect(s[0].metadata).toEqual({ sra_sample: "SRS1", biosample: "SAMN1", sra_study: "SRP1", bioproject: "PRJNA1", collection: "PRJNA1" });
    expect(await count("collection_samples", "collection_id = 'PRJNA1'")).toBe(2);
    expect(await count("readset_runs")).toBe(3);
    const got = await workerCall("GET", `/api/submissions/${id}`);
    expect(got.status).toBe(200);
    const record = (await got.json()) as Record<string, unknown>;
    expect(S.Submission.parse(record)).toMatchObject({ status: "succeeded", accession: "PRJNA1", samples_added: 2 });
    // The route returns the whole row, so every column must be in the published schema.
    expect(Object.keys(record).sort()).toEqual(Object.keys(S.Submission.shape).sort());
  });

  it("a second run adds nothing, keeps existing metadata, and is its own record", async () => {
    await workerCall("POST", "/api/samples", { sample_id: (await sql(`select sample_id from samples order by id limit 1`))[0].sample_id, ncbi_accession: "SRR1;SRR2", metadata: { curated: true }, collection: "PRJNA1" });
    ena(ROWS);
    const r = (await (await submit({ accession: "PRJNA1" })).json()) as any;
    expect(r).toMatchObject({ samples_added: 0, samples_existing: 2 });
    expect(r.submission_id).not.toBe(id);
    expect((await sql(`select metadata from samples order by id limit 1`))[0].metadata).toEqual({ curated: true });
  });

  it("rejects a run accession with 400 before calling ENA, and records a failed row", async () => {
    const spy = ena(ROWS);
    const res = await submit({ accession: "SRR999" });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    const [row] = await sql(`select * from submissions where accession = 'SRR999'`);
    expect(row).toMatchObject({ status: "failed", samples_found: null, source: null });
  });

  it("answers an empty accession with 400 and a failed row, as v1 does", async () => {
    const spy = ena(ROWS);
    expect((await submit({ accession: "" })).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    expect(await count("submissions", "accession = '' and status = 'failed'")).toBe(1);
  });

  it("answers 502 when ENA answers 400, and records a failed row", async () => {
    ena([], 400);
    const res = await submit({ accession: "PRJNA2" });
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).detail).toBe("ENA lookup failed: ENA returned HTTP 400");
    expect(await count("submissions", "accession = 'PRJNA2' and status = 'failed'")).toBe(1);
  });

  it("answers 400 when ENA has no runs", async () => {
    ena([]);
    const res = await submit({ accession: "PRJNA3" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).detail).toBe("no runs found for 'PRJNA3'");
  });

  it("fails the whole submission on a readset conflict, but a dry run only warns", async () => {
    // Runs no earlier test registered, so the conflict can only come from `pre`.
    expect((await workerCall("POST", "/api/samples", { sample_id: "pre", ncbi_accession: "SRR60" })).status).toBe(201);
    const before = await count("samples");
    ena(["SRR60", "SRR61"].map((run_accession) => ({ ...ROWS[0], run_accession, secondary_sample_accession: "SRS60" })));
    const dry = (await (await submit({ accession: "PRJNA9", dry_run: true })).json()) as any;
    expect(dry.warnings.join(" ")).toContain("1 run(s) already belong to another readset (SRR60)");
    const res = await submit({ accession: "PRJNA9" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).detail).toBe("runs already belong to another readset: SRR60");
    expect(await count("samples")).toBe(before);
    expect(await count("submissions", "accession = 'PRJNA9' and status = 'failed'")).toBe(1);
  });

  it("rolls the whole submission back when a write fails after others have been made", async () => {
    const TABLES = ["samples", "collections", "collection_samples", "readset_runs", "submissions"];
    const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count(t)])));
    // Sequences don't roll back, so an advanced one proves the samples insert ran.
    const lastSampleId = async () => (await sql(`select last_value from samples_id_seq`))[0].last_value as number;
    const [before, idBefore] = [await counts(), await lastSampleId()];
    ena([{ ...ROWS[0], run_accession: "SRR70", secondary_sample_accession: "SRS70" }]);
    // The submissions row is the transaction's last write; make Postgres refuse it.
    await sql(`alter table submissions add constraint ck_test_reject check (accession <> 'PRJNA7') not valid`);
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await submit({ accession: "PRJNA7" })).status).toBe(500);
    } finally {
      await sql(`alter table submissions drop constraint ck_test_reject`);
    }
    expect(await lastSampleId()).toBeGreaterThan(idBefore);
    expect(await counts()).toEqual(before);

    // Nothing was left behind, so the same submission then registers from scratch.
    const res = await submit({ accession: "PRJNA7" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ status: "succeeded", samples_added: 1, samples_existing: 0 });
  });

  it("warns about dropped runs and amplicon libraries", async () => {
    ena([
      { run_accession: "SRR50", secondary_sample_accession: "SRS50", library_strategy: "WGS", library_source: "METAGENOMIC" },
      { run_accession: "SRR51", secondary_sample_accession: "SRS50", library_strategy: "RNA-Seq", library_source: "METATRANSCRIPTOMIC" },
      { run_accession: "SRR52", secondary_sample_accession: "SRS52", library_strategy: "AMPLICON", library_source: "METAGENOMIC" },
    ]);
    const r = (await (await submit({ accession: "PRJNA5", dry_run: true })).json()) as any;
    expect(r.warnings.some((w: string) => w.includes("amplicon"))).toBe(true);
    expect(r.warnings.some((w: string) => w.includes("dropped 1 non-METAGENOMIC"))).toBe(true);
  });

  it("answers 404 for an unknown submission, 422 for a bad body and 401 without the bearer", async () => {
    expect((await workerCall("GET", "/api/submissions/nope")).status).toBe(404);
    expect((await submit({})).status).toBe(422);
    expect((await submit({ accession: "PRJNA1" }, { authorization: "" })).status).toBe(401);
  });
});
