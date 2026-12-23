# Spec #445: port submissions, bulk sample registration and the dead-letter admin to the Worker

Issue: [#445](https://github.com/seandavi/nextflow_telemetry/issues/445). Parent:
[#381](https://github.com/seandavi/nextflow_telemetry/issues/381), plan of 2026-11-30. The
control plane stays in the Worker, on Hyperdrive and PlanetScale. Governing decision:
[ADR-0014](../adr/0014-control-plane-on-workers-hyperdrive-planetscale.md) §6 ("Port only
what is called"), which amends 0013. Also: 0005 (one membership write seam), 0007 (readset
identity), 0010 (registrations are bundles; nothing here touches workflows), 0012 (source
values stay in the lake; the `samples.metadata` written here is registration provenance, the
same keys v1 wrote). Data model: the "Data model spec (agreed 2026-11-30)" comment on #442,
built as the `planetscale` Alembic baseline `7f3c2a10`. Blocked by #443, which is merged
(`82b2a3c`). Related: #299 (dead-letter listing and selective requeue), #330 (the v1→v2
write-through gap).

**Reference implementation.**
- `/samples/bulk` and the dead-letter routes: the Python M3 code (`routers/samples.py`,
  `services/registry.py` `parse_bulk`/`register_samples`, `routers/admin.py`,
  `services/control_reads.py` `list_dead_letter`, `services/transitions.py`
  `requeue_dead_letter`). Where this spec says "as Python", the TypeScript does the same
  thing with the same SQL semantics.
- `/submissions`: the v1 service (`routers/submissions.py`, `services/submission.py`). It
  writes the v1 tables (`v1_samples`, `v1_collections`) and then writes each sample through to
  the Worker over HTTP. The port keeps its ENA adapter, its receipt and its `submissions` row,
  and registers the samples straight into the M1 tables through the same code path as
  `/samples/bulk`, in one transaction. There is no write-through (Departure 1).

Checked while writing this spec, in throwaway files that were deleted afterwards:
- Installed versions (`cf/package-lock.json`): `hono` 4.13.2, `zod` 4.6.5, `pg` 8.23.1,
  `@cloudflare/vitest-pool-workers` 0.5.41, `wrangler` 3.114.17.
- In the vitest-pool-workers runtime: `crypto.subtle.digest("MD5", …)` works and matches
  Python's `hashlib.md5` (`"SRR1;SRR2"` → `cb7ec493c78a26c5daa78bff61d625d4`).
  `AbortSignal.timeout(ms)` aborts with a `TimeoutError`. `crypto.randomUUID()` minus its
  dashes is 32 hex characters. `new TextDecoder("utf-8", { fatal: true })` throws a
  `TypeError` on invalid UTF-8. A Zod 4 issue has `path` (an array) and `message`.
- On `postgres:16-alpine`: `insert … select … from jsonb_to_recordset($1::jsonb) as x(…)`
  with `on conflict (sample_id) do update … returning (xmax = 0) as inserted` reports `t` for
  new rows and `f` for updated ones. `on conflict do nothing returning sample_id` returns only
  new rows. `1 = any('{}'::int[])` is false.
- Cloudflare limits (developers.cloudflare.com, read 2026-11-30): Hyperdrive ends any
  statement after 60 s. A Worker gets 30 s of CPU per request by default on the Paid plan,
  and waiting on the network doesn't count. Isolate memory is 128 MB. Request bodies are
  capped at 100 MB on Free/Pro zones.
- ENA's `filereport` for `PRJNA290729` returns 92 runs, all `WGS`/`METAGENOMIC`, in 92 SRA
  samples. That's the suggested test BioProject for the staging run (Rollout).
- Callers (grep): `POST /samples/bulk` is called only by `nf-client`
  (`client.py:159`, NDJSON). `POST /submissions` and `GET /submissions/{id}` are called only by
  `nf-client submit-study`/`submission`, which the add-study workflow runs.
  `POST /admin/requeue-dead-letter` is called by `nf-client requeue-dlq` and the dashboard's
  Dispatch page, both with no body. Nothing calls `GET /admin/dead-letter` yet; #378 will.

## Goal

1. **`POST /submissions` and `GET /submissions/{submission_id}` run in the Worker.** They take
   the same request and return the same receipt as v1, minus the write-through fields. A real
   submission registers its samples, the collection, the memberships, the readset runs and the
   `submissions` row in one Postgres transaction. A failed attempt is still recorded.
2. **`POST /samples/bulk` runs in the Worker.** It takes NDJSON, writes everything in one
   transaction (all or nothing), and returns Python's `BulkRegistered` counts. It uses
   `jsonb_to_recordset` statements in chunks of 5,000 rows, not COPY or a temp table, because
   Hyperdrive pools in transaction mode.
3. **The dead-letter admin (#299) runs in the Worker.**
   - `GET /admin/dead-letter` lists the dead letters, filtered by `workflow_pk`, `collection`
     and `resolved`, and paged.
   - `POST /admin/requeue-dead-letter` takes optional filters: `workflow_pk`, `collection` and
     `job_ids`. With no body it still requeues every unresolved row.
4. **Done when** (from the issue):
   - the contract suite covers the ported routes, and passes against `v2-local` and `pg-local`
     in CI and against the staging Worker;
   - the add-study bot's commands run end to end against staging on a test BioProject
     (Rollout step 3).

## Non-goals

- **No Alembic migration.** `submissions`, `samples`, `readset_runs`, `collections`,
  `collection_samples`, `jobs` and `dead_letter` are all in `7f3c2a10` as they are needed.
- **No Python source change.** The Python service keeps its own `/submissions` (v1 tables plus
  write-through), `/samples/bulk` and dead-letter routes until M10 (#380). Only CI and
  `justfile` env change (Design §8).
- **The issue's "Drop (no callers)" list isn't acted on in the Worker.** `/curated/*` was
  never ported, and it goes with the Python service at M10. The Worker routes
  `/admin/reset-running`, `/admin/close-run`, `/samples/by-*`, `GET /workflows/{pk}` and
  `DELETE /daemons/{id}` stay, because the contract suite calls all of them and spec #443
  kept them for that reason. Deleting them is a separate change. The supervisor can ask for it.
- **No dashboard sign-in (`/auth/*`, #176)**, no historical tier (#446), no cron (#444).
- **No `failure_reason` in the jobs list and no `health_report.py` breakdown.** #299 wants
  both, and #445 doesn't list them.
- **No change to `nf-client`, the frontend, `etl/` or `health_report.py`.**
- **No repointing of the add-study bot.** Its repo variable `NF_TELEMETRY_URL` points at the
  v1 Python API until M9 (#379).
- **No deploy by the implement stage.** See Rollout.

### Departures from the issue and the design record

1. **Submissions have no write-through, so the receipt loses `v2_written` and `v2_failed`.**
   That's the issue's "Drop the v1→v2 write-through". With one store, a `succeeded` receipt
   means every sample, membership and readset run is committed. That's #330's gap, closed for
   the Worker. Production keeps the v1 route, and the gap, until the bot is repointed in M9.
2. **Submissions register into the M1 tables, through the bulk path's core.**
   - Each new sample gets a `readset_id` and `readset_runs` rows (ADR-0007). v1 had neither.
   - An existing sample keeps its row: `samples` is `on conflict (sample_id) do nothing`.
     Only the membership is added, as in v1.
   - **A readset conflict fails the whole submission.** A run that already belongs to another
     readset answers 409, records a `failed` submission and writes nothing else. v1 has no
     readsets. Its write-through would have put that sample in `v2_failed` and still answered
     `succeeded`, which is #330. A dry run reports the conflicting runs as a warning instead,
     so the approver sees them before applying `approved`.
   - `collections` has no `type` or `metadata` column in the M1 schema. The collection row
     gets `source` only, like `/samples` and `/samples/bulk`. The receipt and the
     `submissions` row still say `type: "project"`.
3. **`/samples/bulk` takes NDJSON only, at most 16 MiB.** Python also takes TSV and up to
   64 MiB.
   - TSV answers 415. Its only caller, `nf-client`, sends NDJSON (ADR-0014 §6: port what is
     called).
   - 16 MiB keeps the parsed body well inside the Worker's 128 MB isolate memory. A
     100,000-row registration from `nf-client` is about 15 MB (around 150 bytes a row).
   - The row cap stays at Python's 100,000.
4. **An empty `collection` in a bulk row counts as none.** `row.collection || defaultCollection
   || null`. Python created a collection named `""`.
5. **A malformed requeue body is a 422, never "requeue everything".** An empty body, or JSON
   `null`, means no filters, as in Python. Anything else must parse and match the filter
   shape, and an unknown key (`{"job_id": [5]}`) is a 422 too (#452). The Worker's shared
   `json(c)` helper turns bad JSON into `{}`. For this route that would requeue every dead
   letter, so the route doesn't use it.
6. **The ENA retry doesn't sleep after its last attempt.** Python slept 40 s and then raised.
7. **`dry_run` must be a JSON boolean.** Pydantic also takes `"true"` or `1`; the Worker answers 422.

## Design

### 1. Files

| File | Change |
|---|---|
| `cf/src/registration-input.ts` | **new**: the two adapters that turn a request into sample rows. NDJSON bulk parsing, and the ENA accession adapter (fetch, filter, group, composition, estimate). No SQL. |
| `cf/src/control-store.ts` | new `SampleRow` type and `collectionSource`; `registerSample` uses both (no behavior change); new `registerSamples`, `previewSubmission`, `createSubmission`, `recordFailedSubmission`, `getSubmission`, `listDeadLetter`; `requeueDeadLetter` takes filters; `RESET_TABLES` gains `submissions` |
| `cf/src/index.ts` | routes `POST /samples/bulk`, `POST /submissions`, `GET /submissions/:submission_id`, `GET /admin/dead-letter`; `POST /admin/requeue-dead-letter` parses filters; helper `jsonOrEmpty` |
| `cf/src/schemas.ts` | new Zod schemas (§5) |
| `cf/test/support.ts` | new `postBody` and `workerCall` helpers |
| `cf/test/registration-input.test.ts` | **new**: unit tests of the adapters |
| `cf/test/bulk.test.ts` | **new**: `POST /samples/bulk` |
| `cf/test/submissions.test.ts` | **new**: `/submissions` with ENA mocked |
| `cf/test/dead-letter.test.ts` | **new**: list and filtered requeue |
| `contract/schemas.py` | `BulkRegistered`, `SubmissionReceipt`, `Submission`, `DeadLetterItem`, `DeadLetterList` |
| `contract/test_bulk.py` | **new** |
| `contract/test_submissions.py` | **new** |
| `contract/test_dispatch_admin.py` | one new test (dead letter) |
| `contract/test_auth.py` | three more write routes in `test_writes_need_bearer` |
| `.github/workflows/contract.yml` | `pg-local` env gains `OPERATOR_TOKEN: contract-token` |
| `justfile` | `pg-local` exports `OPERATOR_TOKEN=contract-token` |
| `.github/workflows/add-study.yml` | the "Registered" comment mentions v2 only when the receipt has `v2_written`; header comment updated |
| `cf/README.md` | endpoint status and the v1-only paragraph (§9) |

`cf/src/control-do.ts`, `run-do.ts`, `sink-do.ts`, `db.ts`, `readset.ts`, `types.ts`,
`wrangler.jsonc` and `vitest.config.ts` don't change. There are no new vars, secrets or
bindings. The ENA URL is a constant.

### 2. `cf/src/registration-input.ts`

```ts
import { BulkSampleRow } from "./schemas";
import type { SampleRow } from "./control-store";
import { normalizeRuns } from "./readset";

// ---- NDJSON bulk bodies (Python registry.parse_bulk, NDJSON branch) ----
export const BULK_MAX_BYTES = 16 * 1024 * 1024;
export const BULK_MAX_ROWS = 100_000;
export const BULK_MAX_ERRORS = 20;
export class BulkParseError extends Error {}           // 422; the message names the bad lines
export class BulkTooLarge extends BulkParseError {}    // 413

/** One JSON object per line; blank lines skipped; `defaultCollection` fills rows with no (or an empty) collection. */
export function parseBulkNdjson(text: string, defaultCollection: string | null): SampleRow[];
```

`parseBulkNdjson`:
- Split on `/\r?\n/`. Line numbers start at 1 and count blank lines.
- For each non-blank line:
  - `JSON.parse` fails → error `line N: invalid JSON`;
  - not a plain object (null, an array or a scalar) → `line N: expected a JSON object`;
  - otherwise it's a candidate.
- More than `BULK_MAX_ROWS` candidates → throw `BulkTooLarge("more than 100000 rows")`. This
  check comes before validation.
- Each candidate becomes `{ ...obj, collection: obj.collection || defaultCollection || null }`
  and goes through `BulkSampleRow.safeParse`. Each failed issue adds
  `line N: ${issue.path.join(".") || "row"}: ${issue.message}`.
- If there are any errors → throw `BulkParseError(errors.slice(0, BULK_MAX_ERRORS).join("; "))`.
- Returns the parsed rows in line order.

```ts
// ---- ENA accession adapter (Python services/submission.py) ----
export const ENA_FILEREPORT = "https://www.ebi.ac.uk/ena/portal/api/filereport";
export const ENA_FIELDS = "run_accession,secondary_sample_accession,sample_accession,study_accession,secondary_study_accession,sample_title,library_strategy,library_selection,library_source,instrument_platform,library_layout,base_count,read_count";
export const ENA_ATTEMPTS = 4;
export const ENA_RETRY_DELAY_MS = 10_000;
export const ENA_TIMEOUT_MS = 120_000;
export const CORE_H_PER_SAMPLE = 24;
export const SCRATCH_GB_PER_SAMPLE = 50;
export const SU_INTERCEPT = 6.59;
export const SU_PER_M_READS = 0.198;

export class AccessionError extends Error {}   // 400
export class EnaError extends Error {}         // 502

export type EnaRun = Record<string, unknown>;
export type EnaSample = SampleRow & { bases: number; reads: number };
export interface LibraryComposition {
  library_strategy: Record<string, number>;
  library_selection: Record<string, number>;
  library_source: Record<string, number>;
  instrument_platform: Record<string, number>;
}
export interface Estimate { samples: number; gbp: number; median_gbp: number; core_h: number; anvil_su: number; peak_scratch_gb_per_sample: number }

export function classifySource(accession: string): "bioproject" | "sra_study";
export async function fetchEnaRuns(accession: string, retryDelayMs: number = ENA_RETRY_DELAY_MS): Promise<EnaRun[]>;
export function dropNonMetagenomic(rows: EnaRun[]): { kept: EnaRun[]; warnings: string[] };
export async function groupSamples(rows: EnaRun[], collectionId: string): Promise<EnaSample[]>;
export function libraryComposition(rows: EnaRun[]): { composition: LibraryComposition; warnings: string[] };
export function estimate(samples: EnaSample[]): Estimate;
/** Lowercase hex MD5 (Workers' Web Crypto supports "MD5"). */
export async function md5Hex(text: string): Promise<string>;
```

A private helper `field(r, name)` returns the value when it's a string, trimmed, else `""`.

- **`classifySource`** follows Python `classify_source`. `acc = accession.trim().toUpperCase()`.
  `PRJ…` → `"bioproject"`. A first three of `SRP`, `ERP` or `DRP` → `"sra_study"`. Otherwise
  it throws `AccessionError(\`'${accession}' is not a study/BioProject accession (expected PRJ… or SRP/ERP/DRP…)\`)`.
- **`fetchEnaRuns`**:
  - It GETs `${ENA_FILEREPORT}?${new URLSearchParams({ accession, result: "read_run", fields: ENA_FIELDS, format: "json" })}`
    with `signal: AbortSignal.timeout(ENA_TIMEOUT_MS)` and the header
    `user-agent: nf-telemetry-worker`.
  - It tries up to `ENA_ATTEMPTS` times. A thrown fetch error (network or timeout) or a
    status ≥ 500 is retryable. Before attempt `k + 1` it waits `retryDelayMs * k` ms with
    `setTimeout`, and it doesn't wait after the last attempt.
  - After the last retryable failure it throws `EnaError(\`ENA returned HTTP ${status}\`)`,
    or `EnaError(err.message)` for a thrown error.
  - A status from 400 to 499 throws `EnaError(\`ENA returned HTTP ${status}\`)` at once,
    without a retry. Python's `raise_for_status` does the same after its loop.
  - A 204, or an empty body, returns `[]`. Otherwise the body is `JSON.parse`d: an array is
    returned as is, any other value returns `[]`, and a parse failure throws
    `EnaError("ENA returned invalid JSON")`.
- **`dropNonMetagenomic`** follows Python `_drop_non_metagenomic`, with the same warning text:
  `dropped ${n} non-METAGENOMIC run(s) from ${m} sample(s) that also have a METAGENOMIC run (e.g. paired metatranscriptomes); only the metagenome runs are registered`.
- **`groupSamples`** follows Python `_group_samples`:
  - Rows are grouped by `secondary_sample_accession`, in first-seen order. A row without a
    `run_accession` or a `secondary_sample_accession` is skipped.
  - `bases` sums `Math.trunc(Number(base_count)) || 0`.
  - `reads` sums `(Math.trunc(Number(read_count)) || 0) * (library_layout.toUpperCase() === "PAIRED" ? 2 : 1)`.
  - Each sample's fields come from the group's first row:
    - `ncbi_accession = normalizeRuns(srrs.join(";"))`;
    - `sample_id = await md5Hex(ncbi_accession)`;
    - `biosample_id = field(r, "sample_accession") || null`;
    - `metadata = { sra_sample, biosample, sra_study, bioproject, collection: collectionId }`.
      These are the same keys as v1. `biosample`, `sra_study` (`secondary_study_accession`)
      and `bioproject` (`study_accession`) are `null` when empty.
    - `collection = collectionId`.
- **`libraryComposition`** follows Python `_library_composition`.
  - Each tally maps an empty value to `"unknown"` and is sorted by count, descending. The
    sort is stable, so ties keep first-seen order.
  - The amplicon rule: `library_strategy` (uppercased) is `AMPLICON`, or it's `""` or `OTHER`
    and `library_selection` (uppercased) is `PCR`.
  - The warning text is the same: `${n} of ${rows.length} run(s) look like amplicon/16S (library_strategy=AMPLICON, or no strategy and library_selection=PCR), not shotgun metagenomics`.
- **`estimate`** follows Python `estimate`:
  - `gbp = round1(Σ bases / 1e9)`, where `round1 = (x) => Math.round(x * 10) / 10`;
  - `median_gbp` is the median of the per-sample `bases / 1e9` (the mean of the two middle
    values when the count is even), rounded to 2 places, and `0` for none;
  - `core_h = 24 × n`;
  - `anvil_su = Math.round(Σ (6.59 + 0.198 × reads / 1e6))`;
  - `peak_scratch_gb_per_sample = 50`.

`BulkSampleRow` (§5) imports `normalizeRuns` from `readset.ts`, as `registration-input.ts`
does. No import cycle: `control-store.ts` imports only types from this file.

### 3. `cf/src/control-store.ts`

New exports:

```ts
/** One sample registration: the POST /samples body, a bulk NDJSON row, or an ENA sample. */
export interface SampleRow {
  sample_id: string;
  ncbi_accession: string;
  biosample_id?: string | null;
  metadata?: Record<string, unknown> | null;
  collection?: string | null;
}

/** `collections.source` for a new collection id (registerSample's rule, now shared). */
export function collectionSource(collectionId: string): "bioproject" | "sra_study" | "manual";
// PRJ… → bioproject; /^[DES]RP\d+$/ → sra_study; else manual

export interface BulkRegistered {
  received: number; samples_inserted: number; samples_updated: number;
  collections_created: number; memberships_added: number; readset_runs_added: number;
}
export interface SubmissionCounts { samples_found: number; samples_added: number; samples_existing: number }
export interface DeadLetterFilter { workflow_pk?: number | null; collection?: string | null; job_ids?: number[] | null }
```

Constants: `BULK_CHUNK_ROWS = 5_000` and `READSET_CONFLICTS_MAX = 20`. `RESET_TABLES` gains
`submissions`, so `POST /admin/reset` empties it too.

`registerSample(req: SampleRow)` replaces its inline parameter type with `SampleRow`, and its
inline source ternary with `collectionSource(req.collection)`. Its SQL doesn't change.

#### Private core (runs inside the caller's transaction)

```ts
interface PreparedRows {
  received: number;
  samples: Array<{ sample_id: string; readset_id: string | null; ncbi_accession: string; biosample_id: string | null; metadata: Record<string, unknown> }>;
  collections: string[];                                        // distinct, non-null
  memberships: Array<{ collection_id: string; sample_id: string }>;  // distinct pairs over every row
  readsetRuns: Array<{ run: string; readset_id: string }>;       // distinct pairs of the deduplicated samples
}
private static async prepare(rows: SampleRow[]): Promise<PreparedRows>;
private async readsetConflicts(p: PreparedRows): Promise<string[]>;
private async upsertPrepared(p: PreparedRows, keepExisting: boolean): Promise<BulkRegistered>;
```

- **`prepare`** follows Python's staging step.
  - Deduplicate by `sample_id`, last row wins (Python's `distinct on (sample_id) … order by line desc`).
  - For each kept sample: `acc = normalizeRuns(ncbi_accession)`,
    `readset_id = await readsetIdForRuns(acc)`, and `metadata = row.metadata ?? {}`.
  - Memberships are the distinct `(collection, sample_id)` pairs over **all** rows with a
    collection, as Python reads them from every staged line.
  - `readsetRuns` covers `acc.split(";")` of each kept sample with a non-null `readset_id`.
- **`readsetConflicts`** follows Python `_CONFLICTING_RUNS`.
  - **In the batch:** a run that appears with two different `readset_id`s, found with a
    `Map<string, Set<string>>`.
  - **Against the database:** for each chunk of `BULK_CHUNK_ROWS` `readsetRuns` pairs:
    ```sql
    select x.run_accession from readset_runs x
      join jsonb_to_recordset($1::jsonb) as s(run text, readset_id text) on x.run_accession = s.run
     where x.readset_id <> s.readset_id
    ```
  - Returns the distinct runs, sorted, first `READSET_CONFLICTS_MAX`.
- **`upsertPrepared`**. Every statement takes one `pgJson(chunk)` parameter cast to `::jsonb`
  (the #443 rule for jsonb parameters).
  1. **Samples**, per chunk of `BULK_CHUNK_ROWS`:
     ```sql
     insert into samples (sample_id, readset_id, ncbi_accession, biosample_id, metadata)
     select x.sample_id, x.readset_id, x.ncbi_accession, x.biosample_id, coalesce(x.metadata, '{}'::jsonb)
       from jsonb_to_recordset($1::jsonb)
         as x(sample_id text, readset_id text, ncbi_accession text, biosample_id text, metadata jsonb)
     ```
     - With `keepExisting = false`, it ends `on conflict (sample_id) do update set readset_id =
       excluded.readset_id, ncbi_accession = excluded.ncbi_accession, biosample_id =
       excluded.biosample_id, metadata = excluded.metadata, updated_at = now() returning (xmax
       = 0) as inserted`. `inserted` counts the `true` rows, and `updated` counts the rest.
     - With `keepExisting = true`, it ends `on conflict (sample_id) do nothing returning
       sample_id`. `inserted` is the number of rows returned, and `updated` is 0.
  2. **Collections**, if there are any, in one statement:
     ```sql
     insert into collections (collection_id, source)
     select x.collection_id, x.source from jsonb_to_recordset($1::jsonb) as x(collection_id text, source text)
     on conflict (collection_id) do update set updated_at = now()
     returning (xmax = 0) as inserted
     ```
     The parameter is the distinct collections, each with `collectionSource(id)`.
  3. **Memberships**, per chunk: `insert into collection_samples (collection_id, sample_id)
     select x.collection_id, x.sample_id from jsonb_to_recordset($1::jsonb) as x(collection_id
     text, sample_id text) on conflict do nothing`. Sum `rowCount`.
  4. **Readset runs**, per chunk: `insert into readset_runs (run_accession, readset_id) select
     x.run, x.readset_id from jsonb_to_recordset($1::jsonb) as x(run text, readset_id text) on
     conflict do nothing`. Sum `rowCount`.

  Returns `{ received: p.received, samples_inserted, samples_updated, collections_created,
  memberships_added, readset_runs_added }`.

#### Public methods

| Method | Behavior |
|---|---|
| `registerSamples(rows: SampleRow[]): Promise<BulkRegistered>` | `p = await prepare(rows)`, then `tx`: `conflicts = await readsetConflicts(p)`; any → throw `ReadsetConflict(conflicts)`; else `upsertPrepared(p, false)`. |
| `previewSubmission(rows: SampleRow[]): Promise<SubmissionCounts & { conflicts: string[] }>` | No transaction, read only. `p = await prepare(rows)`. `existing` = `count(*) from samples where sample_id = any($1::text[])` over `p.samples`. Returns `{ samples_found: p.samples.length, samples_added: found − existing, samples_existing: existing, conflicts: await readsetConflicts(p) }`. |
| `createSubmission(sub: { submission_id: string; accession: string; collection_id: string; source: string; submitted_by: string }, rows: SampleRow[]): Promise<SubmissionCounts>` | `p = await prepare(rows)`, then `tx`: conflicts → throw `ReadsetConflict`; `r = upsertPrepared(p, true)`; `found = p.samples.length`, `added = r.samples_inserted`; then `insert into submissions (submission_id, method, accession, collection_id, source, type, submitted_by, status, samples_found, samples_added, samples_existing, error, metadata_, created_at) values ($1, 'ena_accession', $2, $3, $4, 'project', $5, 'succeeded', $6, $7, $8, null, null, now())`. Returns `{ samples_found: found, samples_added: added, samples_existing: found − added }`. |
| `recordFailedSubmission(sub: { submission_id: string; accession: string; collection_id: string; submitted_by: string; error: string }): Promise<void>` | One statement, outside any transaction: the same insert with `source`, `type` and the three counts `null`, `status = 'failed'` and `error = $n`. Python `_record_failure`. |
| `getSubmission(id: string): Promise<Row \| null>` | `select * from submissions where submission_id = $1` |
| `listDeadLetter(f: { workflow_pk: number \| null; collection: string \| null; resolved: boolean \| null; limit: number; offset: number }): Promise<{ items: Row[]; total: number }>` | Python `list_dead_letter`. The `from` and `where` clauses are below. `total` = `select count(*) as n` over them. `items` selects `d.id, d.job_id, j.workflow_pk, d.workflow_id, d.workflow_version, d.sample_id, s.readset_id, ${COLLECTIONS_OF("d.sample_id")} as collections, d.run_name, d.reason, d.created_at, d.resolved_at, j.status as job_status, j.retry_count`, ordered by `d.created_at desc, d.id desc`, with `limit $4 offset $5`. |
| `requeueDeadLetter(f: DeadLetterFilter = {}): Promise<number>` | Python `requeue_dead_letter`. The select becomes `select d.id, d.job_id from dead_letter d join jobs j on j.id = d.job_id where d.resolved_at is null and <workflow and collection filters> and ($3::int[] is null or d.job_id = any($3::int[])) for update of d`. The two updates don't change. An empty `job_ids` matches nothing, as in Python. |

`listDeadLetter`'s `from` and `where`:

```sql
from dead_letter d join jobs j on j.id = d.job_id left join samples s on s.sample_id = d.sample_id
where ($1::int is null or j.workflow_pk = $1)
  and ($2::text is null or exists (select 1 from collection_samples cs where cs.sample_id = d.sample_id and cs.collection_id = $2))
  and ($3::boolean is null or (d.resolved_at is not null) = $3)
```

`requeueDeadLetter` uses the same two filters as `$1` and `$2`.

The submission's `SampleRow`s are `groupSamples` output. The extra `bases` and `reads` fields
are ignored.

Locking: `registerSamples` and `createSubmission` write only the registry tables, so they
can't form a cycle with the runs → jobs → dead_letter order. `requeueDeadLetter` keeps #443's
order: it locks `dead_letter`, then updates `jobs`, as Python does.

### 4. `cf/src/index.ts`

New helper, next to `json`:

```ts
/** The JSON body; `{}` when the body is empty or JSON `null`. Throws SyntaxError on malformed JSON (unlike `json`, which swallows it). */
async function jsonOrEmpty(c: Context<AppEnv>): Promise<unknown>;
```

Add the routes in the existing sections. Each gets a `describeRoute` with a `summary`, tags,
and request and response schemas, so `openapi.test.ts` covers them.

**`POST /samples/bulk`** (tag `samples`; responses 200 `BulkRegistered`, 409, 413, 415, 422):
1. The media type is `content-type` split on `;`, trimmed and lowercased. Anything but
   `application/x-ndjson` → 415 `{"detail": "Content-Type must be application/x-ndjson"}`.
2. `content-length` > `BULK_MAX_BYTES` → 413 `{"detail": "body exceeds the 16 MiB limit"}`.
   Then `buf = await c.req.arrayBuffer()`, and the same 413 when `buf.byteLength > BULK_MAX_BYTES`.
3. `new TextDecoder("utf-8", { fatal: true }).decode(buf)`. If it throws → 422
   `{"detail": "body is not UTF-8"}`.
4. `rows = parseBulkNdjson(text, c.req.query("collection") || null)`. `BulkTooLarge` → 413,
   and `BulkParseError` → 422, each with `{detail: err.message}`. An empty row list →
   200 with every count 0, and no database call.
5. `await (await store(c)).registerSamples(rows)` → 200. `ReadsetConflict` → 409 with the
   same detail as `POST /samples`.

**`POST /submissions`** (tag `submissions`; request `SubmissionRequest`; responses 201
`SubmissionReceipt`, 400, 409, 422, 502):
1. `S.SubmissionRequest.safeParse(await json(c))`. Failure → 422
   `{"detail": "accession is required; method is ena_accession; dry_run is a boolean"}`.
2. Set up:
   - `accession = req.accession.trim()`;
   - `dry = req.dry_run`;
   - `submission_id = dry ? "" : crypto.randomUUID().replaceAll("-", "")`;
   - `collection_id = accession.toUpperCase()`;
   - `submitted_by = "operator-token"`. That's Python's identity for a bearer caller, and the
     Worker has no other kind.
3. `try`:
   - `source = classifySource(accession)`;
   - `rows = await fetchEnaRuns(accession)`;
   - `{kept, warnings: dropped} = dropNonMetagenomic(rows)`;
   - `samples = await groupSamples(kept, collection_id)`. If it's empty → throw
     `AccessionError(\`no runs found for '${accession}'\`)`;
   - `{composition, warnings: amplicon} = libraryComposition(rows)`. That's every run, so the
     approver sees what was dropped;
   - `warnings = [...amplicon, ...dropped]`.
   - **Dry run:** `pv = await store.previewSubmission(samples)`. If `pv.conflicts` isn't
     empty, push
     `\`${pv.conflicts.length} run(s) already belong to another readset (${pv.conflicts.join(", ")}); registering would fail\``.
     Then `status = "dry_run"`, and the counts are `pv` without `conflicts`.
   - **Otherwise:** `counts = await store.createSubmission({submission_id, accession, collection_id, source, submitted_by}, samples)`,
     and `status = "succeeded"`.
4. `catch`: when not a dry run, first `await store.recordFailedSubmission({submission_id,
   accession, collection_id, submitted_by, error: err.message})`. Then:

   | Error | Answer |
   |---|---|
   | `AccessionError` | 400 `{detail: err.message}` |
   | `EnaError` | 502 `{detail: \`ENA lookup failed: ${err.message}\`}` |
   | `ReadsetConflict` | 409 `{detail: \`runs already belong to another readset: ${runs}\`}` |
   | anything else | rethrown (500), with no failed row |

   For the conflict, the failed row's `error` is the same detail string.
5. 201 with `{ submission_id, collection_id, source, type: "project", status,
   library_composition: composition, warnings, estimate: estimate(samples), samples_found,
   samples_added, samples_existing }`.

**`GET /submissions/:submission_id`** (tag `submissions`; 200 `Submission`, 404):
`getSubmission`. Unknown → 404 `{"detail": "Submission '<id>' not found"}`. It's public, as
every GET is (ADR-0014 §10), and as Python's is.

**`GET /admin/dead-letter`** (tag `admin`; 200 `DeadLetterList`, 422):
- `workflow_pk`: absent → null; matches `/^-?\d+$/` → `Number`; otherwise 422
  `{"detail": "workflow_pk must be an integer"}`.
- `collection`: the query value or null.
- `resolved`: absent → null; `true` or `1` → true; `false` or `0` → false; otherwise 422
  `{"detail": "resolved must be true or false"}`.
- `limit = clamp(num(limit, 100), 1, 1000)`, `offset = Math.max(0, num(offset, 0))`.
- Returns `{ ...(await store.listDeadLetter(...)), limit, offset }`.

**`POST /admin/requeue-dead-letter`** (now with request body `RequeueDeadLetterRequest` and
responses 200 `RequeuedDeadLetter` and 422):
- `jsonOrEmpty(c)`. A `SyntaxError` → 422.
- `S.RequeueDeadLetterRequest.safeParse(body)`. A failure → 422
  `{"detail": "filters are workflow_pk (integer), collection (string) and job_ids (list of integers)"}`.
- `{ requeued: await store.requeueDeadLetter(parsed.data) }`.

The summary becomes "Return dead-lettered jobs to pending (optional filters: workflow_pk,
collection, job_ids)".

No auth changes. `authExempt` already makes the two new GETs public and the three POSTs need
the bearer.

### 5. `cf/src/schemas.ts`

The requests:

```ts
export const BulkSampleRow = RegisterSampleRequest.extend({
  sample_id: z.string().min(1),
  ncbi_accession: z.string().min(1).refine((v) => normalizeRuns(v) !== "", "no accessions given"),
});
export const SubmissionRequest = z.object({
  accession: z.string().describe("Study or BioProject accession (PRJ…, SRP…, ERP…, DRP…)"),
  method: z.literal("ena_accession").default("ena_accession"),
  dry_run: z.boolean().default(false).describe("Preview only: counts, no writes, empty submission_id"),
});
export const RequeueDeadLetterRequest = z.strictObject({ // Int4: z.number().int() within int4 (#452)
  workflow_pk: Int4.nullish(),
  collection: z.string().nullish(),
  job_ids: z.array(Int4).nullish(),
});
```

The responses:

```ts
export const BulkRegistered = z.object({
  received: z.number().int(), samples_inserted: z.number().int(), samples_updated: z.number().int(),
  collections_created: z.number().int(), memberships_added: z.number().int(), readset_runs_added: z.number().int(),
});
export const SubmissionReceipt = z.looseObject({
  submission_id: z.string().describe("32 hex characters; empty on a dry run"),
  collection_id: z.string(), source: z.string(), type: z.string(),
  status: z.enum(["succeeded", "dry_run"]),
  samples_found: z.number().int(), samples_added: z.number().int(), samples_existing: z.number().int(),
  library_composition: z.record(z.string(), z.record(z.string(), z.number().int())).nullable(),
  warnings: z.array(z.string()),
  estimate: z.looseObject({ samples: z.number().int(), gbp: z.number(), median_gbp: z.number(), core_h: z.number().int(), anvil_su: z.number().int(), peak_scratch_gb_per_sample: z.number() }).nullable(),
});
export const Submission = z.looseObject({
  submission_id: z.string(), method: z.string(), accession: z.string().nullable(),
  collection_id: z.string().nullable(), source: z.string().nullable(), type: z.string().nullable(),
  submitted_by: z.string(), status: z.enum(["succeeded", "failed"]),
  samples_found: z.number().int().nullable(), samples_added: z.number().int().nullable(),
  samples_existing: z.number().int().nullable(), error: z.string().nullable(), created_at: iso,
});
export const DeadLetterItem = z.looseObject({
  id: z.number().int(), job_id: z.number().int(), workflow_pk: z.number().int(),
  workflow_id: z.string(), workflow_version: z.string(), sample_id: z.string(),
  readset_id: z.string().nullable(), collections: z.array(z.string()), run_name: z.string().nullable(),
  reason: z.string(), created_at: iso, resolved_at: isoNull, job_status: JobStatus, retry_count: z.number().int(),
});
export const DeadLetterList = z.object({ items: z.array(DeadLetterItem), total: z.number().int(), limit: z.number().int(), offset: z.number().int() });
export const RequeuedDeadLetter = z.object({ requeued: z.number().int() });
```

`schemas.ts` imports `normalizeRuns` from `./readset`.

### 6. Tests (`cf/test`)

**`support.ts`** adds:
- `postBody(path, body: string | ArrayBuffer, contentType: string): Promise<Response>`. It
  goes through `SELF.fetch` with the bearer.
- `workerCall(method, path, body?, headers?): Promise<Response>`. It calls
  `worker.fetch(new Request(…), env, ctx)` with `createExecutionContext()` and then
  `waitOnExecutionContext(ctx)`, as `historical-tier.test.ts` does, and sends the bearer when
  `headers` doesn't override it. It exists so `vi.spyOn(globalThis, "fetch")` mocks ENA
  inside the handler. `pg` uses `cloudflare:sockets`, not `fetch`, so the spy doesn't touch
  the database.

**`registration-input.test.ts`** (unit, no database):
- **`parseBulkNdjson`:**
  - blank lines are skipped, and line numbers count them;
  - `?collection=` fills a missing or `""` collection, and doesn't override one that's set;
  - `line 2: invalid JSON`, `line 3: expected a JSON object`, and
    `line 4: ncbi_accession: no accessions given` (for `";;"`) arrive together, joined by
    `"; "`, in one `BulkParseError`;
  - at most 20 errors are reported;
  - 100,001 `{}` lines throw `BulkTooLarge`.
- **`classifySource`:** `PRJNA1` → `bioproject`; `srp1`, `ERP1` and `DRP1` → `sra_study`;
  `SRR1` throws `AccessionError`.
- **`md5Hex("SRR1;SRR2")`** is `cb7ec493c78a26c5daa78bff61d625d4`.
- **`groupSamples`** on Python `test_submissions.py`'s `_ENA_ROWS`: two samples. SRS1's
  `ncbi_accession` is `SRR1;SRR2` and its `sample_id` is that md5. The metadata keys are as
  in §2.
- **`dropNonMetagenomic`, `libraryComposition` and `estimate`:** the cases of Python
  `test_drops_metatranscriptome_runs_from_mixed_samples`,
  `test_library_composition_flags_amplicon` and
  `test_estimate_counts_both_mates_of_paired_runs`, ported value for value.
- **`fetchEnaRuns(acc, 0)`** with `vi.spyOn(globalThis, "fetch")`:
  - 500, 500, then 200 with `[{…}]` → 3 calls, and the rows come back;
  - four 500s → `EnaError` after 4 calls;
  - a thrown `TypeError`, then a 200 → 2 calls;
  - a 400 → `EnaError` after 1 call;
  - a 204, and a 200 with an empty body → `[]`;
  - the URL has `result=read_run`, `format=json` and `ENA_FIELDS`.

**`bulk.test.ts`** (`resetDb()` in `beforeAll`):
- **2 rows into a collection via `?collection=`:** 200 `{received: 2, samples_inserted: 2,
  samples_updated: 0, collections_created: 1, memberships_added: 2, readset_runs_added: 3}`,
  for a two-run sample and a one-run sample. `GET /api/samples/<id>` shows the readset id
  and the collection.
- **The same body again:** `samples_inserted: 0`, `samples_updated: 2`, and every other count 0.
- **A duplicate `sample_id` in one body:** the last line's metadata wins, and `received`
  counts both lines.
- **Readset conflicts:**
  - a run already in another readset → 409 naming the run, and a fresh sample in the same
    body isn't stored;
  - two rows whose runs overlap in different readsets → 409.
- **Content type:** `text/tab-separated-values` and `text/plain` → 415.
- **Bad rows:** line 2 bad → 422 `line 2: …`, and line 1's sample isn't stored.
- **Size:** a body of `BULK_MAX_BYTES + 1` bytes → 413. Invalid UTF-8 → 422.
- **Scale:** 10,000 rows with one run each register in under 15,000 ms, and
  `count(*) from samples` grows by 10,000.
- **Auth:** without the bearer → 401.

**`submissions.test.ts`** (`resetDb()` in `beforeAll`). ENA is mocked with
`vi.spyOn(globalThis, "fetch")`, the requests go through `workerCall`, and `afterEach`
restores the mocks. The fixture is `_ENA_ROWS` plus `library_strategy`/`library_source`
`WGS`/`METAGENOMIC`.
- **Dry run:** 201, `status: "dry_run"`, `submission_id: ""`, `samples_found: 2`,
  `samples_added: 2`. `library_composition` and `estimate` are set. No row is written to
  `samples`, `collections` or `submissions` (checked with `sql`).
- **Real run:** 201, `status: "succeeded"`, a 32-hex `submission_id`, `source:
  "bioproject"`, `type: "project"`, `samples_added: 2`.
  - Both samples have readset ids, `collections: ["PRJNA1"]` and the v1 metadata keys.
  - `GET /api/submissions/<id>` → 200 and validates as `S.Submission`.
- **A second run:** `samples_added: 0`, `samples_existing: 2`, and a new `submission_id`. A
  metadata change made through `POST /api/samples` in between survives.
- **`SRR999`:** 400. `fetch` isn't called. A `failed` row with that accession and `null` counts
  exists.
- **ENA answers 400:** 502 `ENA lookup failed: ENA returned HTTP 400`, and a `failed` row.
- **ENA answers `[]`:** 400 `no runs found for 'PRJNA1'`.
- **A conflict:** a sample registered earlier with `SRR1` alone, then a submission that groups
  `SRR1;SRR2`:
  - dry run → 201 with the conflict warning;
  - real run → 409. No sample from the submission is stored, and there's one `failed` row.
- **Dropped runs:** an amplicon run and a mixed metatranscriptome sample show up in
  `warnings`.
- **`GET /api/submissions/nope`:** 404.
- **Validation and auth:** `{}` → 422, and without the bearer → 401.

**`dead-letter.test.ts`** (`resetDb()` in `beforeAll`). Two workflows, each with
`max_retries: 0`, its own collection and one sample, are dead-lettered over HTTP: claim,
submitted, `started`, `completed` without `MARK_COMPLETE`.
- **`GET /api/admin/dead-letter`:** `total: 2`, newest first. Every `DeadLetterItem` field is
  set, with `job_status: "failed"` and `resolved_at: null`.
- **Filters:**
  - `?workflow_pk=<a>` → 1, and `?collection=<b>` → 1;
  - `?resolved=true` → 0, and `?resolved=false` → 2;
  - `?resolved=maybe` and `?workflow_pk=x` → 422.
- **Selective requeue:**
  - `POST /api/admin/requeue-dead-letter {"job_ids": [<a's job>]}` → `{requeued: 1}`. A's job
    is `pending`, and b's is still `failed`.
  - `?resolved=true&workflow_pk=<a>` → 1.
  - `{"collection": "<b>"}` → 1, and `{"workflow_pk": <a>}` → 0 (already resolved).
  - `{"job_ids": []}` → 0.
- **Bad bodies:** `{"job_ids": "x"}` and the raw body `{not json` → 422, and nothing changes.
- **No body:** last, a POST with no body at all (as `nf-client` and the dashboard send it)
  answers 200 `{requeued: 0}`, because everything is resolved by then.
  `requeue-many.test.ts` doesn't change. It covers `{}` requeuing every row.

**`openapi.test.ts`** needs no change. It fails if a new route has no `describeRoute`.

### 7. Contract suite (`contract/`)

**`schemas.py`** mirrors the new Zod response schemas: `BulkRegistered` (Envelope),
`SubmissionReceipt`, `Submission`, `DeadLetterItem` (Loose) and `DeadLetterList` (Envelope).
Each docstring names its Zod schema. `SubmissionReceipt.status` is
`Literal["succeeded", "dry_run"]`. Python's extra `v2_written`/`v2_failed` pass, because the
model is `Loose`.

**`test_bulk.py`** (new, `pytestmark = pytest.mark.writes`). Its helper `ndjson(api, rows,
**params)` posts `"\n".join(json.dumps(r) for r in rows) + "\n"` with
`Content-Type: application/x-ndjson`. All names are namespaced with `ns`:
- `test_bulk_registers_and_is_idempotent`:
  - 3 rows with `new_srr()` runs and `?collection={ns}-bulk` → `received 3`,
    `samples_inserted 3`, `memberships_added 3`;
  - `GET samples?collection={ns}-bulk` has `total` 3;
  - a repeat → `samples_inserted 0`, `samples_updated 3`, `memberships_added 0`,
    `readset_runs_added 0`.
- `test_bulk_conflict_writes_nothing`:
  - register `A` with run `r1` through `POST samples`;
  - bulk-post `[fresh B, {ncbi_accession: f"{r1};{r2}"}]` → 409;
  - `GET samples/{B}` → 404.
- `test_bulk_rejects_bad_rows_and_types`:
  - line 2 without `ncbi_accession` → 422, with `"line 2"` in the detail;
  - line 1's sample → 404;
  - `Content-Type: text/plain` → 415.

**`test_submissions.py`** (new, `writes`):
- `test_submission_rejects_non_study_accession`: `POST submissions {"accession": "SRR1"}` →
  400.
- `test_submission_needs_accession`: `POST submissions {}` → 422.
- `test_unknown_submission`: `GET submissions/{ns}-nope` → 404.
- `test_submission_round_trip` (the **ENA tier**). A fixture `ena_accession` reads
  `CONTRACT_ENA_ACCESSION` and calls `pytest.skip` when it's unset, so CI skips it. Steps:
  1. A dry run → 201 `dry_run`, `submission_id == ""`, `samples_found > 0`.
  2. A real run → 201 `succeeded`, with
     `samples_added + samples_existing == samples_found`.
  3. `GET submissions/{id}` → `Submission` with `status: "succeeded"`.
  4. `GET samples?collection={ACC upper}` → `total >= samples_found`.
  5. Another real run → `samples_added == 0` and a different `submission_id`.

  It runs against the staging Worker in Rollout. Against `pg-local`, step 4 would need the
  v1 write-through, which CI doesn't configure. That's another reason the tier is opt-in.

**`test_dispatch_admin.py`** gains `test_dead_letter_list_and_filtered_requeue`:
- Setup: two registrations, `{ns}-dl1` and `{ns}-dl2`, each with `max_retries=0` and one
  sample. For each: `start_run`, then `weblog(..., "completed")`, then `eventually` until it
  has a dead letter.
- `GET admin/dead-letter?workflow_pk={pk1}` → `DeadLetterList` with `total == 1`:
  - `collections == [f"{ns}-dl1"]`;
  - `run_name` is the run;
  - `job_status == "failed"`;
  - `resolved_at is None`;
  - `reason` is non-empty.
- `?collection={ns}-dl2` → its one item.
- `POST admin/requeue-dead-letter {"job_ids": [job1]}` → `requeued == 1`. `job_summary(pk1)`
  has `pending == 1`, and `pk2` still has `failed == 1`.
- `?workflow_pk={pk1}&resolved=true` → `total == 1`.
- `{"collection": f"{ns}-dl2"}` → 1.
- `content=b"{not json"` with `Content-Type: application/json` → 422.

Every assertion filters by this test's own workflow or collection, so it holds on a shared
staging target. (`test_retry_budget_dead_letters` still requeues with `{}`.)

**`test_auth.py`**: `test_writes_need_bearer` adds `("POST", "samples/bulk")`,
`("POST", "submissions")` and `("POST", "admin/requeue-dead-letter")`. Python answers 401 for
all three without a token, and so does the Worker.

Both backends pass everything outside the ENA tier:
- Python's `/submissions` checks the accession before ENA (400), Pydantic gives the 422, and
  `get` gives the 404.
- Python's bulk route gives the same 409, 422 and 415.
- Python's dead-letter routes are this spec's reference.

The one CI change makes Python accept the contract token on `/submissions` (§8).

### 8. CI, `justfile` and the add-study workflow

- **`.github/workflows/contract.yml`, job `pg-local`:** add `OPERATOR_TOKEN: contract-token` to
  its `env`. Python's `/submissions` checks `OPERATOR_TOKEN` (`require_role_or_token`), not
  `DISPATCH_TOKEN`. Without it, the token-bearing 400 and 422 tests get 401. The `v2-local`
  job doesn't change.
- **`justfile`, recipe `pg-local`:** add `OPERATOR_TOKEN=contract-token` to the `export` line.
- **`.github/workflows/add-study.yml`, apply job:**
  - The `V2=` line prints the v2 phrase only when the receipt has it:
    ```bash
    V2=$(printf '%s' "$OUT" | python -c "import sys,json;r=json.load(sys.stdin);print(f\" ({r['v2_written']} written to v2, {len(r.get('v2_failed') or [])} failed)\" if 'v2_written' in r else '')")
    ```
  - The comment line becomes `… $NEW new samples, $EXIST already present$V2.`, so the
    Worker's receipt reads cleanly and v1's keeps its v2 count until M9.
  - The header comment's write-through sentence becomes: "Until M9 (#379) the API is v1,
    which writes each sample through to the v2 Worker (#195). The Worker's own /submissions
    has one store, so its receipt has no v2 fields."

  Nothing else in the workflow changes.

### 9. Docs (`cf/README.md`)

- **Endpoint status:**
  - `/samples*` says it includes `POST /samples/bulk` (NDJSON, ≤ 16 MiB and 100,000 rows,
    one transaction);
  - a new row: `/submissions`, `/submissions/{id}`: full (ENA lookup in the Worker, one
    transaction, no write-through; #445);
  - the admin row gains `dead-letter` (GET, filters), and `requeue-dead-letter` notes its
    optional filters;
  - the "not built" row drops `/submissions*`.
- **The paragraph "`nf-client` commands that hit the unbuilt routes…"** becomes: the curated
  endpoints and Google OAuth still need v1. `submit-study`, `submission`, `add-samples` (bulk)
  and `requeue-dlq` are served here.

### Callers

No caller's code changes.
- **`nf-client submit-study`/`submission`:** the same request.
  - The receipt has no `v2_written`/`v2_failed`, and the CLI never reads them.
  - The human output reads `status`, `collection_id`, `source`, `type`, the three counts and
    `submission_id`, and all of them are present.
- **`nf-client add-samples`:** the bulk route now answers on the Worker, so it no longer falls
  back to one POST per row.
  - `received` and the other counts are the same.
  - A body over 16 MiB (about 100,000 rows) answers 413 where Python took it. `nf-client`
    raises on that, and doesn't fall back. That's the Python cap's row count, so it isn't
    reachable in practice.
- **`nf-client requeue-dlq` and the dashboard** (`requeueDeadLetter` in
  `frontend/src/lib/api.ts`) send no body, and still requeue everything. The Dispatch page's
  "no per-job filter" copy is stale but harmless. It isn't changed here.
- **The add-study bot:** the one message change in §8. It keeps calling v1 until M9.
  `scripts/format_study_preview.py` reads only fields the Worker returns.
- **`etl/`, `health_report.py`:** none.

## Acceptance criteria

- [ ] `POST /samples/bulk` (NDJSON) registers samples, collections, memberships and readset
      runs in one transaction. It returns Python's six counts. It answers 409, 413, 415 and 422
      as in §4, and writes nothing on any of them.
- [ ] No statement in `cf/src` uses COPY, a temp table, `PREPARE`, `SET` or an advisory lock.
      The bulk and submission writes use `jsonb_to_recordset($1::jsonb)` in chunks of at most
      5,000 rows.
- [ ] `POST /submissions`:
      - a real run writes samples (with readset ids), the collection, the memberships, the
        readset runs and one `succeeded` row in one transaction;
      - a dry run writes nothing and returns `submission_id: ""`;
      - an existing sample keeps its metadata;
      - 400, 409 and 502 each record one `failed` row;
      - the receipt has no `v2_written`/`v2_failed`.
- [ ] `GET /submissions/{id}` returns the row, or 404.
- [ ] `GET /admin/dead-letter` filters by `workflow_pk`, `collection` and `resolved`, and
      pages. `POST /admin/requeue-dead-letter` applies `workflow_pk`, `collection` and
      `job_ids`. No body still requeues everything, and a malformed body is a 422 that changes
      nothing.
- [ ] `POST /admin/reset` also empties `submissions`.
- [ ] Every new route is in `/openapi.json` with a summary (`openapi.test.ts`).
- [ ] `cd cf && npm run typecheck && npm test` pass against `just worker-db`.
- [ ] `uv run pytest` and `uv run mypy src/nextflow_telemetry` pass. `git diff --stat` shows no
      change under `src/`.
- [ ] Against `just v2-local`, `just contract http://127.0.0.1:8787 contract-token ""` passes,
      with the new tests run and the ENA tier skipped. CI's `v2-local` and `pg-local` jobs
      pass.
- [ ] `uvx --from actionlint-py actionlint .github/workflows/contract.yml .github/workflows/add-study.yml`
      is clean.
- [ ] `cf/README.md` is updated as in §9.
- [ ] Before merge (Rollout, not the implement stage): the contract suite, including the ENA
      tier, passes against the staging Worker, and the bot's commands run end to end against
      staging.

## Test plan

Implement stage, local only:

```bash
just worker-db
cd cf && npm ci && npm run typecheck && npm test && cd ..
just v2-local &      # in another terminal
just contract http://127.0.0.1:8787 contract-token ""
uv run pytest && uv run mypy src/nextflow_telemetry
uvx --from actionlint-py actionlint .github/workflows/contract.yml .github/workflows/add-study.yml
```

Port 55432 on onclappc02 belongs to another project's container (`regnext-pg`), so
`just pg-local` can't run there. CI's `pg-local` job is the check that the new contract tests
hold against the Python backend.

## Rollout (Sean, or an operator he approves; not the implement stage)

1. From the branch, after #443 is on staging: `cd cf && npx wrangler deploy --env staging`.
   This needs no migration.
2. Run the contract suite against staging, with the ENA tier on:
   ```bash
   CONTRACT_BASE_URL=https://nf-telemetry-staging.seandavi.workers.dev \
   CONTRACT_DISPOSABLE_HOST=nf-telemetry-staging.seandavi.workers.dev CONTRACT_ALLOW_WRITES=1 \
   CONTRACT_ENA_ACCESSION=PRJNA290729 \
   CONTRACT_TOKEN="$(gcloud secrets versions access latest --secret cdsci-nf-telemetry-staging-api-token --project cdsci-infra)" \
   uv run pytest contract -v
   ```
3. Run the add-study bot's commands as the workflow runs them, pointed at staging. Use a
   BioProject that isn't registered there yet, so `samples_added` is non-zero (for example
   `PRJEB17784` if step 2 already used `PRJNA290729`):
   ```bash
   export NF_TELEMETRY_URL=https://nf-telemetry-staging.seandavi.workers.dev/api NF_V2_URL=$NF_TELEMETRY_URL
   export NF_OPERATOR_TOKEN="$(gcloud secrets versions access latest --secret cdsci-nf-telemetry-staging-api-token --project cdsci-infra)"
   uv run nf-client submit-study PRJEB17784 --dry-run --json | uv run python scripts/format_study_preview.py PRJEB17784
   uv run nf-client submit-study PRJEB17784 --json
   uv run nf-client submission <submission_id from the last command>
   ```
   Post the preview comment, the receipt and the lookup on #445.
4. **Bulk at scale:** post 60,000 synthetic NDJSON rows (`SRR9000000…`) to staging's
   `/api/samples/bulk` in one request. Record the time on #445. It must finish without a
   Worker 1102 (CPU) or a Hyperdrive statement timeout.
5. Merge. The production Worker still isn't deployed until M8 (#378).

## Risks

- **A whole submission fails on one readset conflict** (Departure 2). A study whose runs
  overlap a sample registered earlier with a different run set can't be registered until an
  operator resolves the overlap. The dry-run warning names the runs before approval. The
  other option would be to skip the conflicting samples and warn, which is the partial
  registration #330 objects to.
- **ENA latency.** The request waits on ENA, up to three retries 10, 20 and 30 s apart, each
  attempt with a 120 s timeout. Waiting doesn't count as Worker CPU time, and `nf-client`
  allows 600 s. The database transaction opens only after ENA has answered, so a slow ENA
  never holds a pooled connection.
- **Bulk CPU, memory and statement time.** 100,000 rows means 200,000 SHA-512 digests and
  about 80 statements in one transaction. The cf test covers 10,000 rows. Rollout step 4
  measures 60,000 on staging. If it comes close to the 30 s CPU default, raise
  `limits.cpu_ms` in `wrangler.jsonc` (Paid plan, up to 300,000). That's a follow-up, not
  done here.
- **Historical submissions stay on `pg_main`.** v1's `submissions` rows aren't in
  `v2_import`'s DO export, so `GET /submissions/{old id}` on the Worker answers 404 after
  cutover. Copying them, if anyone wants that, is a #378 decision.
- **#330 stays open in production until M9.** The bot calls v1 until #379 repoints it. Its PR
  should say "Refs #330", and #330 should close at M9.
- **Concurrent #444/#446 edits.** Both touch `cf/src/index.ts` and `control-store.ts`. The
  additions here are new methods and routes in their own sections, so a rebase conflict should
  be mechanical.
- **Python and TypeScript twins until M10.** `/submissions` now behaves differently between
  the backends: v1 tables plus write-through in Python, M1 tables in one transaction in the
  Worker. The ENA tier runs only against the Worker. The 400, 404, 422 and auth tests run
  against both.
