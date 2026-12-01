/** The two input adapters of #445, without a database: NDJSON bulk bodies and the ENA accession adapter. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccessionError, BULK_MAX_ERRORS, BulkParseError, BulkTooLarge, ENA_FIELDS, EnaError,
  classifySource, dropNonMetagenomic, estimate, fetchEnaRuns, groupSamples, libraryComposition, md5Hex, parseBulkNdjson,
} from "../src/registration-input";
import { ENA_ROWS } from "./support";

const line = (o: unknown) => JSON.stringify(o);

describe("parseBulkNdjson", () => {
  it("skips blank lines, and ?collection= fills a missing or empty collection without overriding one", () => {
    const text = [
      line({ sample_id: "a", ncbi_accession: "SRR1" }),
      "",
      line({ sample_id: "b", ncbi_accession: "SRR2", collection: "" }),
      line({ sample_id: "c", ncbi_accession: "SRR3", collection: "own" }),
    ].join("\n");
    expect(parseBulkNdjson(text, "dflt").map((r) => r.collection)).toEqual(["dflt", "dflt", "own"]);
    expect(parseBulkNdjson(text, null).map((r) => r.collection)).toEqual([null, null, "own"]);
  });

  it("reports every bad line together, numbered with blank lines counted", () => {
    const text = [line({ sample_id: "a", ncbi_accession: "SRR1" }), "{nope", "[1]", line({ sample_id: "d", ncbi_accession: ";;" })].join("\n");
    expect(() => parseBulkNdjson(text, null)).toThrow(
      new BulkParseError("line 2: invalid JSON; line 3: expected a JSON object; line 4: ncbi_accession: no accessions given"),
    );
    expect(() => parseBulkNdjson("\n\n{x", null)).toThrow("line 3: invalid JSON");
  });

  it("reports at most 20 errors", () => {
    const err = (() => {
      try {
        parseBulkNdjson(Array(50).fill("{bad").join("\n"), null);
      } catch (e) {
        return e as Error;
      }
    })()!;
    expect(err.message.split("; ")).toHaveLength(BULK_MAX_ERRORS);
  });

  it("refuses more than 100,000 rows", () => {
    expect(() => parseBulkNdjson(Array(100_001).fill("{}").join("\n"), null)).toThrow(BulkTooLarge);
  });
});

describe("ENA adapter", () => {
  afterEach(() => vi.restoreAllMocks());

  it("classifies study accessions", () => {
    expect(classifySource("PRJNA1")).toBe("bioproject");
    for (const a of ["srp1", "ERP1", "DRP1"]) expect(classifySource(a)).toBe("sra_study");
    expect(() => classifySource("SRR1")).toThrow(AccessionError);
  });

  it("md5Hex matches Python hashlib", async () => {
    expect(await md5Hex("SRR1;SRR2")).toBe("cb7ec493c78a26c5daa78bff61d625d4");
  });

  it("groups runs into samples in first-seen order with v1 metadata", async () => {
    const samples = await groupSamples(ENA_ROWS, "PRJNA1");
    expect(samples.map((s) => s.ncbi_accession)).toEqual(["SRR1;SRR2", "SRR3"]);
    expect(samples[0].sample_id).toBe("cb7ec493c78a26c5daa78bff61d625d4");
    expect(samples[0].biosample_id).toBe("SAMN1");
    expect(samples[0].metadata).toEqual({ sra_sample: "SRS1", biosample: "SAMN1", sra_study: "SRP1", bioproject: "PRJNA1", collection: "PRJNA1" });
  });

  it("drops the other runs of a sample that has a METAGENOMIC run", () => {
    const rows = [
      { run_accession: "SRR20608020", secondary_sample_accession: "SRS14266614", library_strategy: "WGS", library_source: "METAGENOMIC" },
      { run_accession: "SRR20608116", secondary_sample_accession: "SRS14266614", library_strategy: "RNA-Seq", library_source: "METATRANSCRIPTOMIC" },
      { run_accession: "SRR9", secondary_sample_accession: "SRS9", library_strategy: "RNA-Seq", library_source: "METATRANSCRIPTOMIC" },
    ];
    const { kept, warnings } = dropNonMetagenomic(rows);
    expect(kept.map((r) => r.run_accession)).toEqual(["SRR20608020", "SRR9"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("1 non-METAGENOMIC run(s) from 1 sample(s)");
    expect(dropNonMetagenomic(rows.slice(0, 1))).toEqual({ kept: rows.slice(0, 1), warnings: [] });
  });

  it("flags amplicon runs, but not WGS + PCR", () => {
    const wgs = Array(3).fill({ library_strategy: "WGS", library_selection: "RANDOM", library_source: "METAGENOMIC", instrument_platform: "ILLUMINA" });
    const clean = libraryComposition(wgs);
    expect(clean.composition.library_strategy).toEqual({ WGS: 3 });
    expect(clean.composition.library_selection).toEqual({ RANDOM: 3 });
    expect(clean.warnings).toEqual([]);

    const mixed = libraryComposition([...wgs, { library_strategy: "AMPLICON", library_selection: "PCR" }]);
    expect(mixed.composition.library_strategy).toEqual({ WGS: 3, AMPLICON: 1 });
    expect(mixed.warnings[0].toLowerCase()).toContain("amplicon");

    expect(libraryComposition(Array(192).fill({ library_strategy: "WGS", library_selection: "PCR", library_source: "METAGENOMIC" })).warnings).toEqual([]);
    expect(libraryComposition([...wgs, { library_strategy: "OTHER", library_selection: "PCR" }]).warnings[0]).toMatch(/^1 of 4/);
  });

  it("estimates with both mates of paired runs", async () => {
    const rows = [
      { ...ENA_ROWS[0], library_layout: "PAIRED", base_count: "2000000000", read_count: "5000000" },
      { ...ENA_ROWS[1], library_layout: "PAIRED", base_count: "1000000000", read_count: "5000000" },
      { ...ENA_ROWS[2], library_layout: "SINGLE", base_count: "1000000000", read_count: "10000000" },
    ];
    const est = estimate(await groupSamples(rows, "PRJNA1"));
    expect(est).toMatchObject({ samples: 2, gbp: 4.0, median_gbp: 2.0, core_h: 48, peak_scratch_gb_per_sample: 50 });
    expect(est.anvil_su).toBe(Math.round(2 * 6.59 + 0.198 * 30));
  });

  describe("fetchEnaRuns", () => {
    const reply = (status: number, body?: string) => new Response(body, { status });

    it("retries 5xx and returns the rows", async () => {
      const spy = vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(reply(500)).mockResolvedValueOnce(reply(500)).mockResolvedValueOnce(reply(200, JSON.stringify(ENA_ROWS)));
      expect(await fetchEnaRuns("PRJNA1", 0)).toEqual(ENA_ROWS);
      expect(spy).toHaveBeenCalledTimes(3);
      const url = new URL(String(spy.mock.calls[0][0]));
      expect(url.searchParams.get("result")).toBe("read_run");
      expect(url.searchParams.get("format")).toBe("json");
      expect(url.searchParams.get("fields")).toBe(ENA_FIELDS);
      expect(url.searchParams.get("accession")).toBe("PRJNA1");
    });

    it("gives up after four 5xx answers", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply(503));
      await expect(fetchEnaRuns("PRJNA1", 0)).rejects.toThrow(new EnaError("ENA returned HTTP 503"));
      expect(spy).toHaveBeenCalledTimes(4);
    });

    it("retries a thrown fetch error", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("boom")).mockResolvedValueOnce(reply(200, "[]"));
      expect(await fetchEnaRuns("PRJNA1", 0)).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it("does not retry a 4xx", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply(400));
      await expect(fetchEnaRuns("PRJNA1", 0)).rejects.toThrow("ENA returned HTTP 400");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("reads a 204 and an empty body as no runs", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => reply(204)).mockImplementationOnce(async () => reply(200, ""));
      expect(await fetchEnaRuns("PRJNA1", 0)).toEqual([]);
      expect(await fetchEnaRuns("PRJNA1", 0)).toEqual([]);
    });
  });
});
