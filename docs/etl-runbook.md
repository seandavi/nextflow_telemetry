# nf-etl runbook (onclappc02)

Operating the output-catalog ETL (`src/nextflow_telemetry/etl/`, #57, #228).
Design: [`output-catalog-etl-design.md`](./output-catalog-etl-design.md); build
plan: [`output-catalog-etl-plan.md`](./output-catalog-etl-plan.md).

## What a tick does

nf-etl is a producer into the shared cdsci DuckLake (cdsci-lake ADR-0011): its
tables are `lake.cmgd.*`, its ledger rows are `ops` source `cmgd` with
`writer = nextflow_telemetry`, and its snapshots are authored
`nextflow_telemetry:cmgd`. For every v2 registration (`GET /api/workflows`) that
has an `OutputSpec` (`etl/specs.py`):

1. Reads its completed jobs from v2 (`GET /api/workflows/{pk}/jobs?status=completed`,
   keyset-paged) and subtracts the sample keys already in `lake.cmgd.qc_metrics`
   for that registration (one qc row per ingested sample; the lake is its own
   done-set).
2. Ingests iff that backlog is >= `--threshold` (500) or its oldest completion is
   older than `--max-age-hours` (24), at most `--limit` (1000) samples.
   A larger backlog is worked through in rotation, oldest first: each tick starts
   after the last sample the previous one attempted (`ops` watermark
   `<workflow_id>/<version>/tick`) and wraps around, so failing samples can't
   block the others. Samples completed during a rotation wait for the next one, so
   new arrivals can't put off the retry of older samples.
3. Per sample (8 in parallel): finds `MARK_COMPLETE` under
   `r2:cmgd-raw/<workflow_id>/<version>/<key>/`, then, for `cmgd_nextflow 2.2.1`
   only, under the legacy GCS base `gs1:cmgd-data/results/cMDv4/`. Never LISTs.
   Unpublished samples stay pending. Every output in the registration's spec is
   required unless the pipeline was told to skip its step (`skip_rarefied`,
   `skip_humann`, `skip_kraken`, `skip_resistome`, `skip_baqlava` in the manifest or the
   registration's params; counted in the summary's `skipped_outputs`). A sample with
   an output that is missing, empty or can't be read (auth, network, server error) is
   logged, counted as `failed` and stays pending. The command still ingests the
   rest, then exits 1, so the unit's `OnFailure` notifies on every tick until the
   sample is fixed.
4. Per `--batch-size` (500) samples: one `ops.run` (one `lake_ops.run` row), one
   insert per table in one attributed snapshot, sorted by
   (study_name, sample_key, feature), then `ops.set_watermark(source='cmgd',
   key='<workflow_id>/<version>')` with `{samples, last_completed_at}`. The
   watermark is informational; step 1 decides what is pending.

HUMAnN gene families are not loaded: each sample's file stays in `cmgd-raw` and
gets a row in `lake.cmgd.humann_genefamilies_files` (`sample_key`, `readset_id`,
`workflow_id`, `version`, `humann_bundle`, `branch`, `key` relative to the
bucket, `size` in bytes, `sha256` hex, `rows`) for the public download index (#229).

## Registrations with specs

| workflow_id | version | tables beyond the core set |
|---|---|---|
| `cmgd_nextflow` | 2.2.1 | — (core: metaphlan, bracken, resistome, qc_metrics, marker_abundance, marker_presence) |
| `cmgd_mpa4.2` | 2.3.0 | — |
| `cmgd_humann3.9` | 2.3.0 | bundle MetaPhlAn (`mpa4.1.1_vJun23`), `humann_pathabundance`, `humann_pathcoverage`, `humann_genefamilies_files` |
| `cmgd_humann4a1` | 2.3.0 | bundle MetaPhlAn (`mpa4.1.1_vOct22`), `humann_pathabundance`, `humann_genefamilies_files`; HUMAnN 4 has no pathcoverage |
| `cmgd_humann4a2` | 2.4.2 | as `cmgd_humann4a1`, plus `baqlava_vgb` (BAQLaVa totals per viral genome bin, RPK) |

**Both HUMAnN 4 registrations have wrong tables and are on hold** (#547): see
[Release holds](#release-holds).

A registration without a spec is skipped; adding one is an entry in `SPECS`.

## Environment

The lake connection is cdsci-lake's `lake_connect`, configured by its own
`CU_OPENALEX_*` settings (env vars or a `.env` in the working directory).

| variable | value on onclappc02 | used for |
|---|---|---|
| `CU_OPENALEX_LAKE_BACKEND` | `postgres` (set in `nf-etl.service`) | the shared lake: catalog DB `lake` on `CU_OPENALEX_LAKE_PG_HOST` (default `100.74.53.55`), data `r2://cdsci-lake/`. Unset means `local`: a DuckDB-file catalog under `CU_OPENALEX_STORAGE_BASE_URI` (default `file://./data`), for dev and tests only |
| `CU_OPENALEX_DUCKDB_TEMP_DIRECTORY`, `CU_OPENALEX_DUCKDB_MEMORY_LIMIT` | optional, in `~/.config/nf-etl/env` | DuckDB spill dir / memory cap for a large backfill |
| `NF_TELEMETRY_URL` | default `https://nf-telemetry.seandavi.workers.dev` | v2 reads (unauthenticated GETs) |
| `ETL_SOURCE_BASE` | default `r2:cmgd-raw` | rclone base for published outputs |

**Secrets.** None live in files. With the `postgres` backend cdsci-lake reads the
catalog password and the R2 account id and keys from GCP Secret Manager
(project `cdsci-infra`: `cdsci-postgres-admin-password`, `cdsci-r2-account-id`,
`cdsci-r2-access-key-id`, `cdsci-r2-secret-access-key`) by shelling out to
`gcloud`, so the user running nf-etl needs a gcloud login with access to them.
Check it with `gcloud secrets versions access latest --secret=cdsci-r2-account-id
--project=cdsci-infra >/dev/null && echo ok`. Reading `cmgd-raw` still uses the
rclone `[r2]` / `[gs1]` remotes.

## One-time provisioning

1. **v2 endpoint.** The ETL needs `GET /api/workflows/{pk}/jobs` (#228), so the
   Worker must be deployed with it first.
2. **Schema, tables, source.** The first write-mode connection creates
   `lake.cmgd` and its tables (`CREATE ... IF NOT EXISTS`, `SET SORTED BY`) and
   registers the `cmgd` source; every later connection re-registers it
   (idempotent). `nf-etl status` is enough:

   ```sh
   CU_OPENALEX_LAKE_BACKEND=postgres uv run nf-etl status
   ```
3. **Smoke test** from a checkout. `parse` reads one sample and touches no lake;
   a local-backend ingest exercises the whole write path on scratch disk:

   ```sh
   uv run nf-etl --workflow cmgd_nextflow --version 2.2.1 parse --sample 05f281407e15a03e65eba0dd74f30fae
   CU_OPENALEX_LAKE_BACKEND=local CU_OPENALEX_STORAGE_BASE_URI=file:///data/davsean/tmp/nf-etl-smoke \
     uv run nf-etl --workflow cmgd_nextflow --version 2.2.1 ingest --limit 3
   ```
4. **Retire the `cmgd_lake` prototype database.** The pre-#234 nf-etl wrote a
   dedicated DuckLake catalog `cmgd_lake` (~38 MB) on `pg_main`; nothing reads it now. As
   the cluster superuser, dump it, keep the dump, then drop it (the parquet it
   points at is left alone):

   ```sh
   mkdir -p /data/davsean/backups
   docker exec pg_main pg_dump -U postgres -Fc cmgd_lake > /data/davsean/backups/cmgd_lake-$(date +%F).dump
   docker exec -i pg_main pg_restore -l < /data/davsean/backups/cmgd_lake-$(date +%F).dump | head   # readable
   docker exec -it pg_main psql -U postgres -c "DROP DATABASE cmgd_lake;"
   ```

   The API database's `etl_ingested` table (alembic `20260707_c7d8e9fa`) is no
   longer written either; it stays until a migration drops it.

## Timer

Unit files: [`deploy/onclappc02/nf-etl.service`](../deploy/onclappc02/nf-etl.service)
and [`nf-etl.timer`](../deploy/onclappc02/nf-etl.timer) (every 15 min). The
service runs from `~/Documents/git/nextflow_telemetry`, so it picks up whatever
that checkout has; pull it before expecting new specs.

```sh
mkdir -p ~/.config/systemd/user
ln -sf ~/Documents/git/nextflow_telemetry/deploy/onclappc02/nf-etl.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now nf-etl.timer
systemctl --user list-timers nf-etl.timer
journalctl --user -u nf-etl.service -n 50     # each tick's per-registration summary
```

Lingering is already enabled for `davsean`, so user timers run without a login session.

## Stall alert

`nf-etl status` prints one line per registration: samples ingested, backlog, how long the
oldest pending sample has waited since it completed, when a batch was last ingested, and
the watermark. A registration is **stalled** when its oldest pending sample has waited
more than `--stall-hours` (48) and nothing was ingested for it in that time. Each stalled
registration gets an `ingest stalled` error line, and the command exits 1 after printing
them all. The limit has to stay well above the tick's `--max-age-hours` (24), since a tick
leaves a small backlog alone for that long.

The last ingest time comes from the `ops` ledger, not from the watermark's
`last_completed_at`, which is when a sample finished. Reruns and backfills don't count as
ingests.

[`nf-etl-status.timer`](../deploy/onclappc02/nf-etl-status.timer) runs it once a day through
[`nf-etl-status.service`](../deploy/onclappc02/nf-etl-status.service), whose `OnFailure`
notifies like the tick's. It also catches what the tick can't report itself: a tick timer
that is off, or samples that never get published. Install it once:

```sh
ln -sf ~/Documents/git/nextflow_telemetry/deploy/onclappc02/nf-etl-status.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now nf-etl-status.timer
systemctl --user start nf-etl-status.service      # try it now; fails if something is stalled
journalctl --user -u nf-etl-status.service -n 50
```

The notification comes from the `ntfy-notify@` user unit, which is not in this repository;
check it with `systemctl --user cat ntfy-notify@nf-etl-status.service`.

When it fires:

1. `systemctl --user list-timers nf-etl.timer`: is the tick timer enabled and firing?
2. `journalctl --user -u nf-etl.service -n 100`: did the ticks fail (credentials, lake,
   API), or count the samples as `failed` or `skipped_unpublished`?
3. `skipped_unpublished` samples have no `MARK_COMPLETE` in `cmgd-raw`. If nothing else
   completes, a single one keeps the alert on every day until it is published or rerun.

## Re-ingesting

Delete a registration's rows from `lake.cmgd.qc_metrics` (the done-set) and the
next tick re-ingests them. A batch deletes its samples' rows for that
registration in every table before inserting, so nothing duplicates and other
registrations sharing a sample key are untouched:

```sql
DELETE FROM lake.cmgd.qc_metrics WHERE workflow_id = 'cmgd_humann3.9' AND version = '2.3.0';
```

## Rerunning samples whose results are wrong

`nf-etl rerun` runs completed samples again on the registration's current revision, for
results that turned out wrong (first used for incomplete SRA downloads,
seandavi/curatedMetagenomicsNextflow#158). `keys.txt` has one sample key per line.

```sh
export NF_OPERATOR_TOKEN=$(gcloud secrets versions access latest --secret=cdsci-nf-telemetry-v2-api-token --project=cdsci-infra)
export CU_OPENALEX_LAKE_BACKEND=postgres
uv run nf-etl rerun --registration cmgd_mpa4.2/2.3.0 --keys keys.txt             # counts only
uv run nf-etl rerun --registration cmgd_mpa4.2/2.3.0 --keys keys.txt --execute
```

It returns their jobs to pending, deletes each sample's `MARK_COMPLETE` so the old files
no longer count as published, and deletes their rows from the lake. The new results are
ingested by the normal tick. **Until then the samples are missing from the lake**, and one
that fails its rerun stays missing. Published releases don't change. Only completed jobs are
rerun; the output lists keys it skipped. If it stops halfway, run it again.

## Backfilling a new table

When a registration gets a spec for a new table, new samples get it from the next
tick, but samples already in the lake don't. `nf-etl backfill` fills that one table
for them. It reads only the manifest and the table's own files, and leaves the
samples' other tables alone:

```sh
uv run nf-etl backfill --registration cmgd_humann4a2/2.4.2 --table baqlava_vgb --dry-run   # reads and counts, writes nothing
uv run nf-etl backfill --registration cmgd_humann4a2/2.4.2 --table baqlava_vgb
```

It works on the ingested samples with no row in the table, one `ops.run` and one
snapshot per `--batch-size` (500) samples, so after a failure run it again and it
carries on. A sample with an unreadable or missing file is logged and counted, and
the command exits 1. Samples whose file has no rows (or whose step was skipped) are
counted as `no_rows` and read again by every run. Don't run two backfills of one table at once.
`--limit N` is for a trial run, not for working in chunks: it always takes the first N
samples without a row, which can be the same `no_rows` or failing ones every time.

**Backfill before publishing.** A release doesn't check for this: samples not filled
yet look like samples with no rows. The table is ready when a dry run reports
`filled`, `failed` and `skipped_unpublished` all 0.

## Volumes

`nf-etl volumes` prints measured sizes per table and registration as markdown:
rows/sample, bytes/row (live parquet file bytes over record counts, so rows
still inlined in the catalog are left out), bytes/sample, and extrapolations to
200k and 400k samples; gene families come from their files index. The latest
measurement is in [`data-volumes.md`](./data-volumes.md).

## Publishing (ADR 0011)

`nf-etl publish` builds one public release of one registration into a local store;
it never touches a bucket. `--sync` uploads an already-built dataset. Consumer
view: [`data-access.md`](./data-access.md).

| variable | default | used for |
|---|---|---|
| `ETL_PUBLISH_ROOT` | `/data/cmgd/publish` | local release store (`--out`). On onclappc02 `/data/cmgd` is not writable by the service user; production uses `/data/davsean/cmgd/publish` (first release built there 2026-10-08) |
| `ETL_PUBLIC_REMOTE` | `r2:cmgd-public` | rclone destination for `--sync` (`--remote`) |
| `ETL_RAW_PUBLIC_BASE_URL` | unset | gene-family download base; production value `https://cmgd-raw.cancerdatasci.org` (live since 2026-10-08, monode#53). Unset: `url` is null in `genefamilies/<study>.json` |

The lake connection is `cdsci.lake.lake_connect(read_only=True)`, configured by
cdsci-lake's own `CU_OPENALEX_*` settings (the producer setup from #234).

```sh
uv run nf-etl publish --registration cmgd_nextflow/2.2.1        # build -> /data/cmgd/publish/cmgd_nextflow-2.2.1/<release>/
ls /data/cmgd/publish/cmgd_nextflow-2.2.1/                      # latest.json, releases.json, <release>/
uv run nf-etl publish --registration cmgd_nextflow/2.2.1 --sync --dry-run   # print the rclone commands
uv run nf-etl publish --registration cmgd_nextflow/2.2.1 --sync             # upload
uv run python scripts/smoke_public_data.py                     # run docs/data-access.md against the live site
```

A build reads every lake input (results, `sample_xref`, the metadata views and the
source pins) at one lake snapshot, the newest when it starts, into sorted staging
Parquet. The completed v2 jobs are a separate HTTP read; `provenance.json` records
the two apart, as `cmgd.lake_snapshot` and `cmgd.v2_jobs`. The build then runs the
shared `cdsci.publish` (cdsci-lake ADR-0027) over the staged files: one Parquet file
per table, `cmgd.duckdb` (one view per table over the release's public Parquet URLs), `views.sql`, `restore.sql` and `manifest.json` with each file's size
and sha256. `studies/`, `genefamilies/`, `files.json`/`schema.json` per table,
`provenance.json`, `croissant.json` (Croissant 1.1, from the manifest), `README.md`
and the pages are then written around it, all in a
staging directory under the store; the finished release is moved into
`<dataset>/<release>/` whole, then `releases.json`/`latest.json` and the dataset's
entry in the store's root `index.json` are replaced. A failed build leaves no
release directory and the pointers untouched. No frozen DuckLake catalog is built
(dropped 2026-11-05 with the move to `cdsci.publish`).

The sync copies release directories with `rclone copy --immutable` (a published
object is never rewritten), then the two pointer files with
`Cache-Control: no-cache`, so `latest.json` never names a release that isn't
uploaded yet, then the root `index.json` the same way. The root index lists
every dataset built in the local store, so sync each dataset you build. It
never deletes anything in the bucket.

### Release holds

`nf-etl publish` and `nf-etl bucketed` refuse a registration listed in `RELEASE_HOLDS`
(`etl/specs.py`), both to build and to `--sync`. `nf-etl deliver` still runs: it prints a
warning, and the deliverable's README, METHODS and index page carry the registration's `CAVEATS`.
`nf-etl mirror` doesn't check: don't mirror a release of a held registration built earlier.

On hold: `cmgd_humann4a1/2.3.0` and `cmgd_humann4a2/2.4.2`, whose HUMAnN 4 tables are wrong
(#547, found by Levi Waldron; what is affected is in
[data-access.md](./data-access.md#known-problem-humann-4-tables)). Their rows are still in
`lake.cmgd.humann_pathabundance`, `humann_genefamilies_files` and `baqlava_vgb`, unmarked.
The corrected results come from a rerun under a new registration, so these holds stay.

## Deliverables (#302)

`nf-etl deliver` builds a scoped, expiring hand-off for a requester: one
registration, some collections, completed samples only. It is **not a release**
(no DOI, may be deleted; the README states an expiry 90 days out). It reads the
v2 jobs API and `cmgd-raw`, plus sample metadata from `lake.cmgd_meta` when the lake is
reachable (otherwise `samples.tsv.gz` has no metadata and it warns), and never touches
the lake's result tables, releases or `index.json`.

The metadata is the pinned release of each source, read at one lake snapshot: cMD's
curation and, for samples cMD hasn't curated, Olm's Microbiome Repo (`olm_*` columns;
`--no-olm` leaves them out). The README names the releases and snapshot read, and the
Olm data package's URL and sha256. To deliver newer Olm values, load and pin that
release (`nf-meta load olm ... --pin`, below).

```sh
export CU_OPENALEX_LAKE_BACKEND=postgres
uv run nf-etl deliver --registration cmgd_mpa4.2/2.3.0 --collection PRJNA749645 \
  --collection HMP_2012 --name ra-test --out /data/davsean/cmgd/publish/deliverables
#   -> <out>/ra-test/<YYYY-MM-DD>/: metaphlan_<profile>.tsv.gz [humann4_*.tsv.gz,
#      baqlava_vgb.tsv.gz], samples.tsv.gz, coverage.tsv.gz, index.html, README.md,
#      METHODS.md, MANIFEST.tsv, MANIFEST.sha256, ra-test-<date>.tar.gz
uv run nf-etl deliver ... --sync --dry-run   # print the rclone copy to r2:cmgd-public/deliverables/ra-test/<date>/
uv run nf-etl deliver ... --sync             # build and upload
```

A same-day rebuild replaces that day's folder; earlier dates are left alone.
Every table is gzipped with mtime 0, so a rebuild of the same data gives the same
checksums. `index.html` and the README summarize the samples rather than listing
them; the per-sample rows are in `samples.tsv.gz`, with two QC flags that list tables:

- `qc_low_feature_tables`: the sample reports fewer than half the non-zero columns of the
  median sample in its own collection, so studies of different depth aren't compared with
  each other. A sample in several requested collections is flagged when it is low in any.
  `_relab` tables aren't checked: same features as the raw table.
- `qc_empty_tables`: the sample's row is present but all zero (say, no pathway reached
  HUMAnN's threshold). These rows are left out of the medians and aren't flagged as low. A
  sample whose output file is missing has no row in that table and gets neither flag.

Deliverables built before #351 took one median over all collections and had no
`qc_empty_tables`.


## Sample metadata (nf-meta, ADR 0012)

`nf-meta` loads metadata sources into `lake.cmgd_meta.*`. It uses the same
environment as nf-etl. Run the steps in this order:

```sh
export CU_OPENALEX_LAKE_BACKEND=postgres
uv run nf-meta load olm https://github.com/OlmLab/microbiome_repo-data/releases/download/data-v1.20.0/data_package_v1.20.0.zip \
  --doi 10.5281/zenodo.23087712          # add --pin to move the pin to a newer release
uv run nf-meta load cmd <commit-sha>     # curatedMetagenomicDataCuration; default master
uv run nf-meta load zoe                  # records and pins the first ZOE release; views need it
uv run nf-meta link zoe --ena-version V  # V = catalog version of the ENA listings, e.g. ena-2026-10-19
uv run nf-meta load xref                 # after either source (or v2 samples) changes
uv run nf-meta views                     # seeds + views; views are DDL, so this always writes a snapshot
```

Reloading a release is a no-op: the ops run reports `idempotent`. The first
release of a source is pinned. A later release is loaded alongside it and
stays unpinned unless you pass `--pin`. An Olm release already loaded from one zip
is refused from a different one, before anything is written.

`load cmd` reads one sample table per `inst/curated/<study>/` directory:
`<study>_sample.tsv`, or the legacy `<study>.tsv` when that is the only one. It prints a
receipt with row and sample counts for each `included` study, and the reason for each
`unsupported` one (no table in either layout, or no `sample_id` column; e.g. `OhJ_2016`)
and `skipped` one (a table with no sample values). `other_files` lists files it did not
read, such as a legacy table next to a `_sample.tsv`. Check `unsupported` before pinning.
If nothing can be included, the load fails before writing.
