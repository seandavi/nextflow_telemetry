/**
 * Input adapters (#445): each turns a request into the `SampleRow`s that ControlStore
 * registers. NDJSON bulk bodies (Python registry.parse_bulk) and the ENA accession adapter
 * (Python services/submission.py). No SQL here.
 */
import type { SampleRow } from "./control-store";
import { normalizeRuns } from "./readset";
import { BulkSampleRow } from "./schemas";

// ---- NDJSON bulk bodies ----
export const BULK_MAX_BYTES = 16 * 1024 * 1024;
export const BULK_MAX_ROWS = 100_000;
export const BULK_MAX_ERRORS = 20;
export class BulkParseError extends Error {} // 422; the message names the bad lines
export class BulkTooLarge extends BulkParseError {} // 413

/** One JSON object per line; blank lines skipped; `defaultCollection` fills rows with no (or an empty) collection. */
export function parseBulkNdjson(text: string, defaultCollection: string | null): SampleRow[] {
  const errors: string[] = [];
  const candidates: Array<{ line: number; obj: Record<string, unknown> }> = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim()) return;
    const line = i + 1;
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      errors.push(`line ${line}: invalid JSON`);
      return;
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      errors.push(`line ${line}: expected a JSON object`);
      return;
    }
    candidates.push({ line, obj: v as Record<string, unknown> });
  });
  if (candidates.length > BULK_MAX_ROWS) throw new BulkTooLarge(`more than ${BULK_MAX_ROWS} rows`);

  const rows: SampleRow[] = [];
  for (const { line, obj } of candidates) {
    const parsed = BulkSampleRow.safeParse({ ...obj, collection: obj.collection || defaultCollection || null });
    if (parsed.success) rows.push(parsed.data);
    else for (const issue of parsed.error.issues) errors.push(`line ${line}: ${issue.path.join(".") || "row"}: ${issue.message}`);
  }
  if (errors.length) throw new BulkParseError(errors.slice(0, BULK_MAX_ERRORS).join("; "));
  return rows;
}

// ---- ENA accession adapter ----
export const ENA_FILEREPORT = "https://www.ebi.ac.uk/ena/portal/api/filereport";
export const ENA_FIELDS =
  "run_accession,secondary_sample_accession,sample_accession,study_accession,secondary_study_accession,sample_title,library_strategy,library_selection,library_source,instrument_platform,library_layout,base_count,read_count";
export const ENA_ATTEMPTS = 4;
export const ENA_RETRY_DELAY_MS = 10_000;
export const ENA_TIMEOUT_MS = 120_000;
export const CORE_H_PER_SAMPLE = 24;
export const SCRATCH_GB_PER_SAMPLE = 50;
export const SU_INTERCEPT = 6.59;
export const SU_PER_M_READS = 0.198;

export class AccessionError extends Error {} // 400
export class EnaError extends Error {} // 502

export type EnaRun = Record<string, unknown>;
export type EnaSample = SampleRow & { bases: number; reads: number };
export interface LibraryComposition {
  library_strategy: Record<string, number>;
  library_selection: Record<string, number>;
  library_source: Record<string, number>;
  instrument_platform: Record<string, number>;
}
export interface Estimate {
  samples: number;
  gbp: number;
  median_gbp: number;
  core_h: number;
  anvil_su: number;
  peak_scratch_gb_per_sample: number;
}

const field = (r: EnaRun, name: string): string => {
  const v = r[name];
  return typeof v === "string" ? v.trim() : "";
};

export function classifySource(accession: string): "bioproject" | "sra_study" {
  const acc = accession.trim().toUpperCase();
  if (acc.startsWith("PRJ")) return "bioproject";
  if (["SRP", "ERP", "DRP"].includes(acc.slice(0, 3))) return "sra_study";
  throw new AccessionError(`'${accession}' is not a study/BioProject accession (expected PRJ… or SRP/ERP/DRP…)`);
}

export async function fetchEnaRuns(accession: string, retryDelayMs: number = ENA_RETRY_DELAY_MS): Promise<EnaRun[]> {
  const url = `${ENA_FILEREPORT}?${new URLSearchParams({ accession, result: "read_run", fields: ENA_FIELDS, format: "json" })}`;
  let res: Response | undefined;
  let failure = "";
  for (let attempt = 1; attempt <= ENA_ATTEMPTS; attempt++) {
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(ENA_TIMEOUT_MS), headers: { "user-agent": "nf-telemetry-worker" } });
      if (res.status < 500) break;
      failure = `ENA returned HTTP ${res.status}`;
    } catch (err) {
      res = undefined;
      failure = err instanceof Error ? err.message : String(err);
    }
    if (attempt < ENA_ATTEMPTS) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
  }
  if (!res || res.status >= 500) throw new EnaError(failure);
  if (res.status >= 400) throw new EnaError(`ENA returned HTTP ${res.status}`);
  if (res.status === 204) return [];
  const body = await res.text();
  if (!body) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new EnaError("ENA returned invalid JSON");
  }
  return Array.isArray(parsed) ? (parsed as EnaRun[]) : [];
}

/** Python `_drop_non_metagenomic`: within a sample that has a METAGENOMIC run, drop its other runs (#294). */
export function dropNonMetagenomic(rows: EnaRun[]): { kept: EnaRun[]; warnings: string[] } {
  const source = (r: EnaRun) => field(r, "library_source").toUpperCase();
  const hasMg = new Set(rows.filter((r) => source(r) === "METAGENOMIC").map((r) => r.secondary_sample_accession));
  const kept: EnaRun[] = [];
  const dropped: EnaRun[] = [];
  for (const r of rows) (source(r) !== "METAGENOMIC" && hasMg.has(r.secondary_sample_accession) ? dropped : kept).push(r);
  if (!dropped.length) return { kept: rows, warnings: [] };
  const samples = new Set(dropped.map((r) => r.secondary_sample_accession)).size;
  return {
    kept,
    warnings: [
      `dropped ${dropped.length} non-METAGENOMIC run(s) from ${samples} sample(s) that also have a METAGENOMIC run (e.g. paired metatranscriptomes); only the metagenome runs are registered`,
    ],
  };
}

/** Lowercase hex MD5 (Workers' Web Crypto supports "MD5"). */
export async function md5Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("MD5", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const count = (v: unknown): number => Math.trunc(Number(v)) || 0;

/** Python `_group_samples`: group ENA run rows into samples keyed by SRA sample, in first-seen order. */
export async function groupSamples(rows: EnaRun[], collectionId: string): Promise<EnaSample[]> {
  const groups = new Map<string, { srrs: string[]; row: EnaRun; bases: number; reads: number }>();
  for (const r of rows) {
    const srr = field(r, "run_accession");
    const srs = field(r, "secondary_sample_accession");
    if (!srr || !srs) continue;
    let g = groups.get(srs);
    if (!g) groups.set(srs, (g = { srrs: [], row: r, bases: 0, reads: 0 }));
    g.srrs.push(srr);
    // ENA read_count is spots: a paired run has two mates.
    g.bases += count(r.base_count);
    g.reads += count(r.read_count) * (field(r, "library_layout").toUpperCase() === "PAIRED" ? 2 : 1);
  }
  const samples: EnaSample[] = [];
  for (const [srs, g] of groups) {
    const ncbi_accession = normalizeRuns(g.srrs.join(";"));
    const biosample = field(g.row, "sample_accession") || null;
    samples.push({
      sample_id: await md5Hex(ncbi_accession),
      ncbi_accession,
      biosample_id: biosample,
      bases: g.bases,
      reads: g.reads,
      metadata: {
        sra_sample: srs,
        biosample,
        sra_study: field(g.row, "secondary_study_accession") || null,
        bioproject: field(g.row, "study_accession") || null,
        collection: collectionId,
      },
      collection: collectionId,
    });
  }
  return samples;
}

/** Python `_library_composition`: advisory tallies so an approver can eyeball shotgun vs 16S. */
export function libraryComposition(rows: EnaRun[]): { composition: LibraryComposition; warnings: string[] } {
  const tally = (name: string): Record<string, number> => {
    const c = new Map<string, number>();
    for (const r of rows) {
      const v = field(r, name) || "unknown";
      c.set(v, (c.get(v) ?? 0) + 1);
    }
    return Object.fromEntries([...c].sort((a, b) => b[1] - a[1]));
  };
  // PCR selection alone is not a signal: shotgun preps amplify too (#293). Trust it only without a strategy.
  const amplicon = (r: EnaRun) => {
    const s = field(r, "library_strategy").toUpperCase();
    return s === "AMPLICON" || ((s === "" || s === "OTHER") && field(r, "library_selection").toUpperCase() === "PCR");
  };
  const n = rows.filter(amplicon).length;
  return {
    composition: {
      library_strategy: tally("library_strategy"),
      library_selection: tally("library_selection"),
      library_source: tally("library_source"),
      instrument_platform: tally("instrument_platform"),
    },
    warnings: n
      ? [`${n} of ${rows.length} run(s) look like amplicon/16S (library_strategy=AMPLICON, or no strategy and library_selection=PCR), not shotgun metagenomics`]
      : [],
  };
}

/** Python `estimate`: cost of running the samples through cmgd_mpa4.2. */
export function estimate(samples: EnaSample[]): Estimate {
  const gbp = samples.map((s) => s.bases / 1e9).sort((a, b) => a - b);
  const mid = gbp.length >> 1;
  const median = !gbp.length ? 0 : gbp.length % 2 ? gbp[mid] : (gbp[mid - 1] + gbp[mid]) / 2;
  const su = samples.reduce((a, s) => a + SU_INTERCEPT + (SU_PER_M_READS * s.reads) / 1e6, 0);
  return {
    samples: samples.length,
    gbp: Math.round((gbp.reduce((a, b) => a + b, 0) * 10)) / 10,
    median_gbp: Math.round(median * 100) / 100,
    core_h: CORE_H_PER_SAMPLE * samples.length,
    anvil_su: Math.round(su),
    peak_scratch_gb_per_sample: SCRATCH_GB_PER_SAMPLE,
  };
}
