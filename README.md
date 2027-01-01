# Nextflow Telemetry

Orchestration, telemetry and data tooling for the curatedMetagenomicData (cMGD) compendium.
It dispatches the curatedMetagenomics Nextflow pipeline to HPC clusters, records every run
and task, shows progress on a live React dashboard, and turns pipeline outputs and sample
metadata into versioned, published data.

The repo has four active parts, and one that is being retired:

| Part | Where | What it does |
|------|-------|--------------|
| **Control plane** | [`cf/`](cf/) | Cloudflare Worker on PlanetScale Postgres. Dispatch, registration, submissions, runs, deadlines, events, metrics and task logs. Production ([ADR 0014](docs/adr/0014-control-plane-on-workers-hyperdrive-planetscale.md)). |
| **Dashboard** | [`frontend/`](frontend/) | React app at [cmgd.cancerdatasci.org](https://cmgd.cancerdatasci.org), served from `onclappc02`. Reads the Worker. |
| **HPC client** | [`packages/nf_client/`](packages/nf_client/) | `nf-client` daemon on each cluster login node (Alpine, Anvil, Bridges-2, FASRC). Claims batches and submits SLURM jobs. |
| **Data tooling** | `nf-etl`, `nf-meta` | Pipeline outputs and sample metadata into the shared DuckLake, public releases and deliverables. |
| *v1 API (retiring)* | `src/nextflow_telemetry/{main.py,routers/,services/}` | FastAPI server that the Worker replaced. No cluster or dashboard uses it ([#551](https://github.com/seandavi/nextflow_telemetry/issues/551)). |

### Where to start

| If you want to... | Read |
|---|---|
| Add a study for processing | [Adding studies](docs/adding-studies.md): request an SRA study/BioProject by accession; maintainers review, approve and dispatch |
| Use the published data | [Data access](docs/data-access.md) |
| Run or debug the cluster daemons | [HPC deployment](docs/hpc-deployment.md), [HPC layout](docs/hpc-layout.md) |
| Work on the control plane | [`cf/README.md`](cf/README.md), [development](#development) |
| Deploy something | [Deployment guide](deploy/DEPLOY.md) |
| Load outputs, publish, deliver | [nf-etl runbook](docs/etl-runbook.md) |
| Track metadata sources | [Metadata source catalog](docs/source-catalog.md) |
| Understand a design decision | [ADRs](docs/adr/README.md) and the [roadmap](docs/roadmap.md) |

![Dashboard overview](docs/dashboard-overview.png)

---

## Dashboard

The dashboard is the primary interface for the cMGD team to monitor pipeline progress and
diagnose problems. It auto-refreshes every 30 seconds (configurable).

### Overview

The landing page gives a pipeline health summary for the last 30 days:

- **KPI cards** — total task runs, success rate, failure count, retry rate, and retry
  recovery rate across all Nextflow processes
- **In Flight** — live counts of tasks currently executing or queued in SLURM, broken down
  by process name. Updates each poll cycle so you can watch a batch progress in real time.
- **Top Failing Processes** — processes ranked by absolute failure count, with bar-chart
  failure rates. The most actionable view for triage.
- **Exit Codes** — frequency chart of the most common failure exit codes (e.g. 137 = OOM
  kill, 1 = generic error) to identify systemic resource or configuration problems.
- **Event Mix** — donut chart of raw Nextflow weblog event types (process_submitted,
  process_started, process_completed, etc.) — useful for spotting stalls.
- **Most Retried Processes** — processes that most often fail and get retried, with counts
  of how many retries ultimately recovered vs. exhausted all attempts.

### Process Metrics

Detailed task-level analytics with four tabs:

| Tab | What it shows |
|-----|--------------|
| **Failures** | Every process ranked by failure rate, with success/failure counts and most common exit code |
| **Retries** | Retry breakdown by attempt number and by process — how often does a second try succeed? |
| **Resources** | CPU and memory utilisation (average and P95) vs. what was requested, plus disk I/O |
| **Signatures** | Heatmap of (process × exit code) combinations — reveals whether a failure mode is process-specific or global |

### Workflows

Registry of pipeline versions. Each workflow card shows:

- Status (active / paused / retired) with colour coding
- A progress bar of jobs across the full sample queue: pending → running → completed / failed / dead-letter
- Configuration detail (repository, revision, profile, max retries) on expand

### Samples

Paginated catalog of all registered BioSample IDs with metadata and substring filtering by
sample_id or cohort.

### Studies

cMD study progress: one row per study, with progress under the active pipeline version
and study facets from the catalog. Collections that the Worker knows but the study catalog does
not are marked with `*`.

### Cohorts

Collection-level summary (`/api/cohorts`) for any registered group of samples — a
BioProject, an SRA Study, or a manually-tagged cohort. Each cohort shows:

- Completion percentage and counts (pending / claimed / submitted / running / completed /
  failed) across the cohort's samples for a chosen workflow
- A failure-by-process bar chart: which Nextflow process is killing samples, and how many
- Click a process row to drill down to the failing task list, with deep-links into the
  log viewer

### Runs, Infrastructure, Dispatch & Admin

- **Runs**: workflow runs with a derived state, including how a run died
  ([ADR 0002](docs/adr/0002-run-death-classification.md)), and per-run detail.
- **Infrastructure**: the daemon fleet, active vs stale, from daemon heartbeats.
- **Dispatch & Admin**: operator buttons that make the live dispatch and admin calls
  (claim a batch, report submitted, requeue dead-lettered jobs, reconcile). Expired claims
  and dead runs need no button: the Worker closes them every minute.

---

## Key Concepts

**Sample** — a BioSample ID (e.g. `SAMN01234567`) plus associated NCBI accessions and
metadata. Each sample is processed once per active workflow version.

**Job** — one processing attempt for a (sample, workflow version) pair. Lifecycle:
`pending → claimed → submitted → running → completed | failed`. The gap between `submitted`
(executor accepted) and `running` (Nextflow actually started) is the scheduler queue
wait — kept separate so dashboards can distinguish a slow pipeline from a slow cluster.
A job can be retried up to `max_retries` times before being written to the dead-letter
table.

**Workflow run** — a single Nextflow execution that processes a batch of samples together.
The server dispatches runs in configurable batch sizes.

**Registration** — one pipeline version plus its configuration, e.g. `cmgd_mpa4.2/2.3.0`
([ADR 0010](docs/adr/0010-registrations-are-bundles.md)). Jobs, lake tables and public
datasets are all per registration.

**Readset id** — the stable sample key (`RS.…`) shared by the control plane and the lake
([ADR 0007](docs/adr/0007-readset-identity.md)). The older md5 `sample_id` remains as an alias.

**Process metrics** — task-level data from individual Nextflow process executions
(`FETCH_READS`, `PROFILE_TAXA`, etc.). A sample's job can succeed even if some tasks failed
and were rescued by retry. Process metrics and job outcomes are complementary views.

**MARK\_COMPLETE** — the pipeline's completion sentinel. When the `MARK_COMPLETE` process
fires successfully for a sample, that sample's job is marked `completed`. If a run ends
without it, the job is failed (or re-queued if retries remain).

---

## Architecture

One Cloudflare Worker is the control plane. It keeps its state in PlanetScale Postgres through
Hyperdrive ([ADR 0014](docs/adr/0014-control-plane-on-workers-hyperdrive-planetscale.md)), and
a Cron Trigger enforces its deadlines. The data tools run separately on `onclappc02`, next to the lake and
the metadata source catalog. The two sides share one key, the readset id
([ADR 0007](docs/adr/0007-readset-identity.md)), and talk over HTTPS only.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/figures/architecture-dark.svg">
  <img alt="System architecture: HPC daemons, Worker control plane, PlanetScale Postgres, R2, dashboard, data tools, DuckLake" src="docs/figures/architecture-light.svg">
</picture>

*Figure 1. System architecture. Amber: external (HPC clusters); green: our command-line tools; blue: services; violet: data stores. Generated by [`docs/figures/make_figures.py`](docs/figures/make_figures.py).*

**Data flow**

1. A study is requested by accession and approved ([Adding studies](docs/adding-studies.md)).
   The Worker registers its samples, their collection and the submission in one transaction.
2. `nf-client`, running on each cluster's login node, claims batches of pending samples
   from the Worker and submits a SLURM wrapper job per batch. It only makes outbound HTTPS calls
   ([ADR 0001](docs/adr/0001-pull-mode-orchestration.md)).
3. The wrapper (`nf_client.run_wrapper`) posts run-lifecycle events (`wrapper_started`,
   `pre_nextflow` with queue wait, heartbeats), then runs Nextflow.
4. Nextflow submits per-sample tasks to SLURM and posts weblog events as each task starts
   and finishes. Outputs are published to R2 ([ADR 0008](docs/adr/0008-object-storage-on-r2.md)).
5. When `MARK_COMPLETE` fires for a sample, the Worker marks that job `completed`. If a run ends or
   its deadline passes without it, the job fails or is re-queued within the retry budget.
6. On exit the wrapper posts `wrapper_exited` and uploads `.nextflow.log`, so a run that
   dies before any weblog event is still diagnosable. It retries this event for up to
   3 minutes; the last try leaves the logs out.
7. `nf-etl` loads finished outputs into the shared DuckLake and builds public releases;
   `nf-meta` loads sample metadata from cataloged sources
   ([ADR 0011](docs/adr/0011-results-storage-and-publication.md),
   [ADR 0012](docs/adr/0012-multi-source-sample-metadata-in-the-lake.md)).

**Storage**

| What | Where |
|------|-------|
| Jobs, runs, samples, collections, submissions, daemons | PlanetScale Postgres, database `nf_telemetry` |
| Task events | the same database, as typed columns (`task_events`); no raw copy is kept |
| Task logs, `.nextflow.log` | R2 |
| Raw Nextflow events up to 2026-12-18 | R2 `telemetry/events/`, a frozen archive that gets no new events |
| Metadata source catalog | Postgres `nf_telemetry` on the shared `pg_main` cluster (onclappc02) |
| Pipeline outputs | R2 (`publishDir`) |
| Analysis tables (results and sample metadata) | shared cdsci DuckLake: catalog in Postgres, data in R2 |
| Original metadata source files | private R2 bucket `cmgd-private`, content-addressed |

The old Durable Objects are still bound to the Worker but get no writes; #594 removes them. The v1
FastAPI server still runs on onclappc02 until #551 stops it.

---

## Data sources and publication

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/figures/data-flow-dark.svg">
  <img alt="Data flow: pipeline outputs and metadata sources into the DuckLake, then public releases, mirrors and deliverables" src="docs/figures/data-flow-light.svg">
</picture>

*Figure 2. Data flow and publication routes. Pipeline outputs and metadata sources (left) are loaded into the shared DuckLake by `nf-etl` and `nf-meta` (middle), then published (right). Colours as in Figure 1.*

**Metadata sources.** Each upstream source is registered in the
[source catalog](docs/source-catalog.md). Its original files are kept byte-for-byte as
checksummed snapshots before anything interprets them. `nf-meta` then loads values per
source release into `lake.cmgd_meta`. The target schema is the cMD data dictionary,
pinned in `src/nextflow_telemetry/meta/schema/` with a generated LinkML schema
(`cmd.yaml`).

| Source | Loaded into the lake | Notes |
|---|---|---|
| curatedMetagenomicData curation | yes (`nf-meta load cmd`) | authoritative curated metadata; also defines the target schema |
| Olm Lab Microbiome Repo | yes (`nf-meta load olm`) | CC-BY-4.0 data packages from Zenodo |
| ZOE PREDICT open metadata | yes (`nf-meta load zoe`, `link zoe`) | CC-BY-4.0; sample IDs linked to ENA |
| ENA read-run listings | used for linkage | dated observations of a mutable source |
| ASAP-MAC Parkinson's curation and inventory | cataloged only | |
| Shared study tracker | cataloged only | restricted |

*Table 1. Metadata sources in the catalog as of 2026-10-19.*

**Publication routes.**

| Route | Command | What a consumer gets |
|---|---|---|
| Public releases | `nf-etl publish --sync` | Immutable, dated snapshots per registration (pipeline version + config) at <https://cmgd-public.cancerdatasci.org>: Parquet tables, a DuckDB views database (`cmgd.duckdb`), per-study downloads and provenance. See [Data access](docs/data-access.md). |
| Mirrors | `nf-etl mirror --to zenodo\|hf` | A built release copied to Zenodo (draft deposition, for a DOI) or Hugging Face. |
| Deliverables | `nf-etl deliver --sync` | A scoped, expiring hand-off for one requester: chosen collections, completed samples, wide TSVs plus METHODS.md. Not a release. |
| Gene-family files | (published with each HUMAnN release) | Per-sample HUMAnN gene families served straight from `cmgd-raw.cancerdatasci.org`, indexed in each release. |

*Table 2. Publication routes. Details in the [nf-etl runbook](docs/etl-runbook.md).*

---

## Command-line tools

| Tool | Runs on | Install | Does |
|---|---|---|---|
| `nf-client` | cluster login nodes, operator laptops | `uv pip install -e packages/nf_client` | Daemon that claims and submits batches; `run-wrapper` for SLURM jobs; operator commands (`stats`, `reconcile`, `requeue-dlq`, `register-workflow`); study registration (`submit-study`, `add-cmd`, `add-samples`, `submission`) |
| `nf-etl` | onclappc02 | `uv sync` (this repo) | Pipeline outputs into `lake.cmgd` (`status`, `ingest`, `tick`, `parse`, `volumes`) and the publication routes above (`publish`, `mirror`, `deliver`) |
| `nf-meta` | onclappc02 | `uv sync` (this repo) | Source catalog (`sources validate/apply/list/show/history/capture`), metadata loads (`load cmd/olm/zoe/xref`), linkage (`link zoe`), lake views (`views`) |
| `just` | anywhere | | Repo task runner: `just help` lists dev, deploy and data recipes (for example `just deploy-clients`, `just cmd-schema-pin`) |

*Table 3. Command-line tools. Each prints full usage with `--help`.*

`nf-etl` and `nf-meta` write to the shared cdsci DuckLake. With
`CU_OPENALEX_LAKE_BACKEND=postgres` they read the lake credentials from GCP Secret
Manager through `gcloud`. Without it they use a local file catalog for dev and tests.
`nf-meta sources` uses only the Postgres catalog (`SQLALCHEMY_URI`) and never opens the lake.

---

## Development

### Prerequisites

- Node 22 with npm (the version CI uses)
- Python 3.11+ with [uv](https://docs.astral.sh/uv/)
- Docker, for the local Postgres databases
- [just](https://github.com/casey/just) command runner
- Nextflow and Java, only for the smoke tests (`just v2-seed`, `v2-run`, `v2-e2e`)

### Quick start

Control-plane work goes in `cf/`. From the repo root:

```bash
just sync                     # Python dependencies (the schema migrations need them)
(cd cf && npm ci)             # Worker dependencies
just v2-local                 # terminal A: Postgres on :55433 + the Worker on http://127.0.0.1:8787
just contract                 # terminal B: the HTTP contract suite against it

# the dashboard on http://localhost:5173, reading the local Worker
cd frontend && npm ci && VITE_API_URL=http://127.0.0.1:8787 npm run dev
```

`just v2-local` starts from an empty database every time. `just v2-seed` loads a small corpus and
`just v2-e2e` runs Nextflow through it; see [the dev loop](cf/README.md#the-dev-loop).

### Checks before a pull request

| Changed | Run | In CI |
|---|---|---|
| `cf/` | `just worker-db`, then in `cf/`: `npm run typecheck` and `npm test`; then `just v2-local` and `just contract` | `contract.yml` (all but the type check) |
| Python, `packages/nf_client/`, `frontend/` | `just ci` (mypy, pytest, nf-client tests, frontend build and check) | `checks.yml` |
| Python, without Docker | `just typecheck` and `just test-offline` | |
| v1 API | `just pg-local`, then `just contract http://127.0.0.1:8000` | `contract.yml` |

`just help` lists every recipe. `just run`, `migrate`, `seed`, `daemon`, `up-api` and `up-all` are for the v1 API.

### HTTP contract suite

`contract/` is a black-box pytest + httpx suite for the control-plane API (#372, ADR-0013
M2). It needs only a base URL and a token. It passes against the Worker on miniflare and, until
#595 removes it, against the v1 Python service. Response shapes are
checked against Pydantic mirrors of `cf/src/schemas.ts`.

```bash
just v2-local   # terminal A: local Worker, 6 s claim and liveness deadlines, swept every second
just contract   # terminal B: the whole suite, timers included

just pg-local   # terminal A: throwaway Postgres + the Python API on :8000
just contract http://127.0.0.1:8000                      # terminal B: the whole suite, timers included
```

| Variable | Default | Meaning |
|---|---|---|
| `CONTRACT_BASE_URL` | required | Origin root, no `/api`, no trailing slash |
| `CONTRACT_EVENT_URL` | `CONTRACT_BASE_URL` | Root that receives `/telemetry`, run events and task logs, if it isn't the base URL |
| `CONTRACT_TOKEN` | unset | Bearer token for origin writes; enables `test_auth.py` |
| `CONTRACT_ALLOW_WRITES` | unset | `1` enables the tests marked `writes`; the target must be loopback or `CONTRACT_DISPOSABLE_HOST` |
| `CONTRACT_DISPOSABLE_HOST` | unset | A non-loopback host that is safe to write to (never a production host) |
| `CONTRACT_FAST_CLOCK_SECONDS` | unset | Longest time the target takes to fire any deadline; enables `test_timers.py` |
| `CONTRACT_EVENT_LAG_SECONDS` | `5` | How long to poll for state driven by an event |

Against production the suite is read-only: `CONTRACT_BASE_URL=https://nf-telemetry.seandavi.workers.dev uv run pytest contract`.
The write tier registers samples and runs `admin/reconcile-jobs` and `admin/requeue-dead-letter`,
which act on the whole catalog, so it needs a disposable target; the suite exits with
code 2 if `CONTRACT_ALLOW_WRITES=1` is set for a production host. CI runs the whole suite
against both local servers on every PR (`.github/workflows/contract.yml`).

### API reference

The production API's reference is generated from its routes:
<https://nf-telemetry.seandavi.workers.dev/docs>. Its endpoint status is in
[`cf/README.md`](cf/README.md#endpoint-status). Every route works with and without `/api`.
Control writes need `Authorization: Bearer <token>`; GETs and the event routes do not.

**Health:** the Worker's `GET /health` is a fixed reply, even where it says the database is connected.
`GET /health/db` queries the database: 200 with its Alembic revision, or 503
([all probes](deploy/DEPLOY.md#which-health-probe-to-use)).

The table below is the v1 wire protocol, which the Worker kept. The Worker has no `/curated` or
`/auth`, and it has routes that aren't listed here.

| Group | Endpoints |
|-------|-----------|
| Telemetry ingest | `POST /telemetry` (Nextflow `-with-weblog`) |
| Run-lifecycle events | `POST /api/runs/{run_name}/event` (wrapper, pipeline hooks, daemon sacct polling) |
| Health | `GET /health`, `GET /api/health` |
| Dispatch | `POST /dispatch/batch`, `/dispatch/submitted` |
| Samples | `GET/POST /samples`, `POST /samples/bulk` (NDJSON or TSV), `GET /samples/{id}`, `GET /samples/by-srr/{srr}`, `GET /samples/by-biosample/{id}` |
| Workflows | `GET/POST /workflows`, `PATCH /workflows/{pk}/status`, `/revision`, `GET /workflows/{pk}/job-summary`, `/jobs` |
| Cohorts | `GET /cohorts`, `/cohorts/{id}/summary`, `/cohorts/{id}/failures` |
| Process metrics | `GET /metrics/processes/running`, `/summary`, `/failures`, `/retries`, `/resources-by-attempt`, `/failure-signatures`, `/timeline`, `/tasks` |
| Task logs | `POST /task-logs`, `GET /task-logs/{run_name}/{task_hash}` |
| Daemons | `GET /daemons/`, `PUT /daemons/heartbeat` |
| Curated | `GET/POST /curated/studies`, `/curated/samples` |
| Admin | `POST /admin/reconcile-jobs`, `/admin/close-run`, `/admin/requeue-dead-letter`, `/admin/job-priority`, `GET /admin/dead-letter`, `/admin/stats`; `POST /admin/expire-stale-runs`, `/admin/heartbeat-watchdog` and `/dispatch/requeue-expired` are deprecated no-ops: don't call them (each run has a deadline, checked every minute) |
| Submissions | `POST /submissions` (study by accession), `GET /submissions/{submission_id}` |
| Auth | `GET /auth/login`, `/auth/callback`, `/auth/me`, `POST /auth/logout` (Google OAuth) |

### nf-client (HPC orchestration)

The `nf-client` CLI dispatches Nextflow runs against the server's job queue. It is only
needed by whoever operates the HPC submission daemon — not by dashboard consumers.

```bash
uv pip install -e packages/nf_client
nf-client daemon --config config/client-alpine.yaml
```

Daemons talk to the Worker (`https://nf-telemetry.seandavi.workers.dev`).
`just deploy-clients [alpine|anvil|bridges2|fasrc|all] [ref]` deploys them at a pushed commit.

The daemon's SLURM template invokes `python -m nf_client.run_wrapper` rather than
`nextflow run` directly. The wrapper emits run-lifecycle events (wrapper_started,
pre_nextflow with queue wait, periodic heartbeats, wrapper_exited with exit code and
`.nextflow.log` upload), all best-effort and incapable of failing the run. This makes
crashes visible end-to-end — including pre-Nextflow failures (module load, container
pull) that the weblog stream can't see. If Nextflow finishes its work but hangs at
shutdown on a stalled weblog POST (#350), the wrapper replays the run's `MARK_COMPLETE`
events and kills it after 10 idle minutes (`--hang-timeout-seconds`, 0 disables). It takes
a JVM thread dump first, which lands in the job output, and acts only if Nextflow is
waiting on the weblog; this needs Linux, a `nextflow` that runs the JVM itself and a log
file that didn't exist before the run (Nextflow normally rotates an old one). The run then closes as `failed` with
exit code 137 or 143, while its completed jobs stay completed.

For SLURM deployment details see
[docs/hpc-deployment.md](docs/hpc-deployment.md).

### Test pipeline

`nf_testing/main.nf` is a stub metagenomics pipeline (no real tools required) that
exercises the full telemetry contract. `v0.2.0` includes a `STOCHASTIC_STEP` that fails
with configurable probability (default 30%) to generate realistic retry telemetry.

---

## Production deployment

**The [deployment guide](deploy/DEPLOY.md) has the steps.** Nothing deploys automatically, so a merged
change isn't live until someone deploys it.

| Component | Where it runs |
|-----------|---------|
| Control plane | Cloudflare Worker `nf-telemetry.seandavi.workers.dev`, on PlanetScale Postgres (`cdsci` cluster, database `nf_telemetry`) through Hyperdrive |
| Dashboard | `nf_telemetry_frontend` container (nginx) on `onclappc02`, `cmgd.cancerdatasci.org` (Cloudflare-proxied). A move to its own Worker is planned (#550) |
| Data tooling | `nf-etl` and `nf-meta` on the `onclappc02` host ([nf-etl runbook](docs/etl-runbook.md)) |
| Metadata source catalog | shared `pg_main` cluster on `onclappc02`, database `nf_telemetry` |
| v1 API, retiring | `nf_telemetry_api` container on `onclappc02`, `nf-telemetry.cancerdatasci.org` (#551) |

> **Migrate before you deploy the Worker.** A Worker that is ahead of its database fails claims.
> The [deployment guide](deploy/DEPLOY.md#deploy-the-worker) has the order.

`just deploy-onclappc02` rebuilds only the retiring v1 API. It deploys neither the Worker nor the
dashboard. [`deploy/onclappc02/README.md`](deploy/onclappc02/README.md) covers that host.

### Secrets

Source of truth is **GCP Secret Manager** (project `cdsci-infra`). Worker secrets, the Hyperdrive
configuration and the `.env` files on `onclappc02` are derived from it. Never hand-maintain a parallel copy.

> **Important — weblog URL stability:** the weblog URL (`-with-weblog <url>`, today the
> Worker) is baked into SLURM scripts at submission time. Changing that hostname mid-batch will silently
> drop telemetry for all in-flight jobs. Always keep the old hostname resolving (or
> redirect it) until all running Nextflow jobs have finished before cutting DNS over.
> The same goes for the wrapper events that `nf_client.run_wrapper` posts.

### CORS

The Worker allows the browser origins in `CORS_ORIGINS` (`cf/wrangler.jsonc`, comma-separated): the
dashboard and local Vite. Nextflow weblog POSTs and `nf_client.run_wrapper` events are server-to-server and
don't need an entry.

### Legacy: Cloud Run + Cloud SQL (retired May 2026)

The original stack ran on Cloud Run, Cloud SQL and Firebase Hosting. The `just build-api` / `deploy-api` /
`deploy-frontend` recipes, `deploy/cloudrun.yaml`, `cloudbuild.yaml`, `firebase.json` and `.firebaserc` are
historical: don't run them. What has to be checked before they are removed is listed in the
[deployment guide](deploy/DEPLOY.md#still-to-verify).
