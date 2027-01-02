# nf_telemetry v2 — Cloudflare Worker control plane

**This is the production control plane**, and new control-plane work goes here. It is a drop-in
replacement for the FastAPI + Postgres server in `src/nextflow_telemetry/`.
**The wire protocol is unchanged**: nf-client, the SLURM run wrapper, the Nextflow weblog
hook and the dashboard only need a new base URL.

Storage is PlanetScale Postgres through Hyperdrive ([ADR-0014](../docs/adr/0014-control-plane-on-workers-hyperdrive-planetscale.md),
which amends 0013). The routes run SQL (`pg`, one client per request) through `ControlStore`
(`src/control-store.ts`), the TypeScript twin of the Python `services/transitions.py`,
`registry.py`, `control_reads.py` and `fleet.py`. Events write straight to Postgres, in one
transaction per request. The Durable Objects (`ControlDO`, `RunDO`, `SinkDO`) get no writes
any more and stay bound and exported until #594 (part of M10, #380) deletes them. `RunDO` is frozen: its
only code is an `alarm()` that clears its own storage, so a pending ADR-0013 timer can't
close a run in the state the export reads. `POST /admin/export`
still reads the frozen `ControlDO` and `SinkDO`. Alembic (in `src/nextflow_telemetry/`) is the
schema's source of truth.

```
HPC (Anvil / Alpine) — unchanged
nf-client · run_wrapper · nextflow -with-weblog
                 │ HTTPS, v1 paths
                 ▼
        ┌──────────────────┐        ┌──────────────────────────┐
        │  API Worker      │ pg     │ PlanetScale Postgres     │
        │  Hono; ControlStore├──────►│ via Hyperdrive           │
        └────────┬─────────┘        │ samples workflows jobs   │
                 │                  │ runs dead_letter daemons │
                 ▼                  │ task_events …            │
   R2: nextflow-logs/ task-logs/    └──────────────────────────┘
       exports/
```

## Commands

```bash
(cd cf && npm ci) # once, before anything below
just worker-db    # Postgres on 127.0.0.1:55433: nf_telemetry (wrangler dev) and nf_cf_test (vitest)
just v2-local     # worker-db + the Worker on :8787; keeps running, so give it its own terminal
just contract     # in another terminal: contract suite against just v2-local, timers included

cd cf
npm test          # vitest on miniflare + that Postgres — the full job lifecycle
npm run typecheck # not run by CI
```

The `just` recipes run from anywhere in the repo. `worker-db` and `v2-local` need Docker and
`just sync`, and both recreate the databases. CI (`.github/workflows/contract.yml`) runs `npm test` and the contract suite.

`CF_TEST_DATABASE_URL` overrides the test database. `wrangler dev` reads
`localConnectionString`, or `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`.

## Deploy

> [!IMPORTANT]
> **Migrate before you deploy.** Compare the database's revision with the code's, and run additive
> migrations first: a Worker that is ahead of its database fails claims and run closes. The steps are
> in [`deploy/DEPLOY.md`](../deploy/DEPLOY.md#deploy-the-worker).

Staging deploys with `npm run deploy` (`wrangler deploy --env staging`), production from main with
`npm run deploy:production` (`wrangler deploy`). Production has
served from PlanetScale through Hyperdrive since the M8 cutover on 2026-12-18 (#378). Nothing
deploys `cf/` automatically; #549 plans that. New Cron Triggers take about 10 minutes to start firing after a
deploy; the sweep's outage grace covers the gap. To roll back a bad deploy, follow
[the steps for that environment](../deploy/DEPLOY.md#roll-back-the-worker): without `--env staging`, Wrangler
rolls back production.

**Health probes:** `GET /health` is a fixed reply that always says `"database": "Connected"`, so it only
shows that the Worker answers. `GET /health/db` queries the database through Hyperdrive: 200 with
its Alembic revision, 503 if it can't. Check `/health/db` after a deploy.

First deploy of a new Worker (already done for production; the database has to be migrated first):

```bash
export CLOUDFLARE_API_TOKEN=$(gcloud secrets versions access latest \
  --secret=cdsci-cloudflare-workers-token --project=cdsci-infra)
npx wrangler r2 bucket create nf-telemetry
npm run deploy:production
npx wrangler secret put API_TOKEN     # required; writes answer 503 while it is unset
```

Then point a client at it — the only change on the HPC side:

```yaml
server_url: https://nf-telemetry.<subdomain>.workers.dev/api
weblog_url: https://nf-telemetry.<subdomain>.workers.dev/telemetry
```

Every route is served at both `/` and `/api`, matching v1's split mount.

**API reference:** [`/docs`](https://nf-telemetry.seandavi.workers.dev/docs) (Scalar) over
[`/openapi.json`](https://nf-telemetry.seandavi.workers.dev/openapi.json). The document is
built from the router at request time by `hono-openapi`, so it cannot list a route that does
not exist; `test/openapi.test.ts` fails if a route exists that it does not list. Request and
response shapes are Zod in `src/schemas.ts`, and the lifecycle suite parses live responses
through them, so a handler that changes shape fails a test before it breaks a client (#184;
the rest of the contract work, generated TS types and validation on every route, is #173).

## The dev loop

Teardown and rebuild is the supported cycle on a staging deploy. **Reset is
disabled in production** (`ALLOW_RESET="false"` in `wrangler.jsonc`;
`POST /admin/reset` returns 403). To use it, deploy a disposable copy with
`npx wrangler deploy --env staging --var ALLOW_RESET:true`, never the production
Worker. The `staging` environment in `wrangler.jsonc` deploys as `nf-telemetry-staging`
with its own bindings: R2 bucket `nf-telemetry-staging`, Hyperdrive
`nf-telemetry-staging-db`, and the `API_TOKEN` secret (`npx wrangler secret put
API_TOKEN --env staging`, value in GSM `cdsci-nf-telemetry-staging-api-token`).

```bash
# on the staging deploy
curl https://nf-telemetry-staging.seandavi.workers.dev/api/health/db
```

The loop against the staging deploy, from the repo root:

```bash
B=https://nf-telemetry-staging.seandavi.workers.dev
export NF_OPERATOR_TOKEN=$(gcloud secrets versions access latest --secret=cdsci-nf-telemetry-staging-api-token --project=cdsci-infra)

curl -s -X POST -H "Authorization: Bearer $NF_OPERATOR_TOKEN" $B/api/admin/reset   # wipe everything
V2_DISPOSABLE_HOST=nf-telemetry-staging.seandavi.workers.dev just v2_url=$B v2-seed   # light corpus
```

Don't seed staging with `scripts/migrate_from_v1.py`: its `BASE` and token are production's.

`POST /admin/reset` truncates the control tables (`task_events`, `dead_letter`, `jobs`,
`runs`, the registry, `submissions`, `daemons` and `deadline_sweep`, so the next sweep
applies no outage grace) and deletes every object under the R2 prefixes (except the [frozen event archive](#frozen-event-archive)) this
service writes. It doesn't touch the Durable Objects.

It is guarded by `ALLOW_RESET`, which must be exactly the string `"true"`; the
check fails closed on any other value, including unset. That is deliberately a
separate control from the bearer token, which every other write route shares.
**A production deployment keeps `ALLOW_RESET` at `"false"`** (the default in `wrangler.jsonc`; the test suite enables it in `vitest.config.ts`).

Jobs are never migrated (issue #171) — v2 reprocesses from scratch, so run
`POST /api/admin/reconcile-jobs` when you want work to become dispatchable.

### Local end-to-end (the pre-cluster gate, #181 / #183)

The recommended way to seed a corpus is the same command an operator uses, not
the migration script:

```bash
just v2-local                     # terminal A: the Worker on a new, empty database
just v2-e2e                       # terminal B: seed via nf-client → happy path + 3 failure shapes, checked
just v2-run test,fail-mark SRR…   # one sample, one run, one profile
```

These recipes run `scripts/v2_smoke.py` and need `nextflow` and Java, but no client YAML or
secret: the script writes a temporary YAML with every URL on `v2_url` (default
`http://127.0.0.1:8787`) and uses `v2-local`'s fixed token. `v2-e2e` wants an empty catalog; restart
`just v2-local` to get one. The script refuses production always, and any other non-loopback host
unless `V2_DISPOSABLE_HOST` names it (then it uses `NF_OPERATOR_TOKEN`). `just v2-reset` is
loopback only and needs a Worker started with `--var ALLOW_RESET:true`, which `v2-local` doesn't set.

`v2-seed` loads `ArtachoA_2021_sample.tsv` and one curatedMetagenomicData study
through unmodified `nf-client add-samples` / `add-cmd`, which is the #183
acceptance. Cohorts have no write endpoint in either version: a collection
exists once a sample is registered into it.

Verified 2026-09-21 against the deployed worker (then on Durable Objects): 94-sample
happy path, `fail-mark` and `fail-fetch` (requeue once, then dead-letter at
`max_retries=1`), `stochastic` (Nextflow task retries leave `retry_count` at 1), claim
expiry at exactly `CLAIM_TTL_MINUTES`, liveness closure at exactly last heartbeat +
`LIVENESS_MINUTES` with reason `presumed dead`. Deadline expiry is the `* * * * *` Cron Trigger sweep: it
takes due rows with `SKIP LOCKED`, and if more than `LIVENESS_MINUTES` passed since the last
sweep (`deadline_sweep.last_swept_at`), it first pushes every open deadline out by the gap.
So a deadline fires up to a minute late. Two things the recipe does not automate:

- **Timers.** Claim expiry: claim with `curl POST /api/dispatch/batch`, never
  confirm, wait 5 min. Liveness: `nf-client run-wrapper --run-name R
  --heartbeat-seconds 5 -- sleep 900`, `kill -9` the wrapper, wait 10 min.
- **The wrapper.** `submission.mode: local` runs nextflow directly, so wrapper
  events, `.nextflow.log` upload and `wait_seconds` only appear when the run
  wrapper runs, as it does under SLURM. Drive it by hand as above, wrapping the
  real `nextflow run` command. Task logs are only posted by `nf-client
  upload-logs`, never by the daemon.

Things the loop found, so you do not find them again:

- `nf-client` must run from its own venv (`uv run --project packages/nf_client`);
  the root venv's click 8.3 breaks typer 0.12 option parsing.
- The run wrapper carries no bearer token, and v1 never required one on
  `POST /runs/{run}/event`. v2 exempts that route (`authExempt` in `index.ts`).
  The daemon does need `token:` in its client yaml when `API_TOKEN` is set.
- `add-samples --reconcile` and `daemon` with `continuous: false` drain every
  pending job, so a one-run test (`just v2-run`) needs exactly one pending job.

## How this differs from the v2 spec, and why

*Historical: this section describes the Durable Object design (ADR-0013), which ADR-0014
replaced with Postgres through Hyperdrive. The Durable Objects are frozen until M10.*

The spec's shape was followed where it earns its keep and collapsed where it
didn't. Each deviation below removes a moving part without changing observable
behaviour.

**One ControlDO instead of DispatchDO-per-workflow-version + four registry DOs.**
The sharding in the spec exists to spread claim contention, but contention is
what a Durable Object already eliminates: it is single-threaded, and
`storage.sql.exec` is synchronous, so any method that doesn't `await` mid-way is
atomic by construction. One DO also means samples ⋈ collections ⋈ jobs stay
joinable in SQL — cohort summaries and job counts are one query, not a fan-out.
The claim path already scopes every query to one workflow version, so sharding
later is mechanical. `ponytail:` note in `control-do.ts` marks the ceiling.

**No RunWorkflow.** The spec ran a Workflow instance *and* a RunDO per run, with
the DO poking the instance on anomaly. A DO alarm is the same durable timer with
one less object and no cross-object event routing, and it satisfies the same
acceptance criterion (no cron sweepers). RunDO holds the deadline; when it fires
it calls ControlDO, which owns every status write. `closeRun` is idempotent, so
the weblog, the alarm and an operator all reach terminal state through one path.

**NDJSON on R2 instead of Pipelines.** Neither Cloudflare token in `cdsci-infra`
carries Pipelines scope. SinkDO batches events (500 rows or 60s) and flushes
gzipped NDJSON partitioned by UTC date — the same layout Parquet would use, and
DuckDB reads it directly:

```sql
select * from read_json_auto('r2://nf-telemetry/telemetry/events/**/*.ndjson.gz');
```

**Daily snapshot instead of an anti-entropy diff.** The spec's diff reconciles
DO state against the ledger because they were independent stores. With one
authoritative DO the ledger is derived, so there is nothing to diff — what's
actually worth having is the recovery path, which is the cron's job:
`snapshots/YYYY-MM-DD.json.gz` is a full dump of every table.

**wrapper_exited closes the run immediately.** v1 waited for the submit script's
separate `close-run` call. The exit code is authoritative and already in hand, so
waiting out the liveness window buys nothing. `close-run` still works and is a
no-op on an already-closed run.

## Endpoint status

| Route | Status |
|---|---|
| `/dispatch/batch`, `/dispatch/submitted` | full |
| `/telemetry`, `/api/runs/{run}/event`, `/runs`, `/runs/{run}` | full; a `slurm_state` run event takes `state` and an optional `reason`, and without a non-blank `state` is a 422 (the Python server accepts it) |
| `/samples*` (including `POST /samples/bulk`: NDJSON, ≤ 16 MiB and 100,000 rows, one transaction), `/workflows*`, `/daemons*`, `/task-logs*`, `/cohorts`, `/cohorts/leaderboard`, `/cohorts/{id}/summary` | full |
| `/submissions`, `/submissions/{id}` | full (ENA lookup in the Worker, one transaction, no write-through; #445) |
| `/admin/{reconcile-jobs,reset-running,close-run,dead-letter,requeue-dead-letter,job-priority,dispatchability,stats}` | full; `dead-letter` is a GET with `workflow_pk`, `collection` and `resolved` filters, and `requeue-dead-letter` takes optional `workflow_pk`, `collection` and `job_ids` (no body requeues everything; an unknown key is a 422) |
| `/jobs/completion-timeline` | Worker only (#117): jobs completed and jobs left per UTC day for the active versions, and the rolling 24 h, prior 24 h and 7 d counts. One pass over `jobs` (`src/completion-timeline.ts`) |
| `/metrics/processes/running` | full (reads `task_events` of the runs with `status = 'running'`) |
| `/admin/breakers`, `/admin/breakers/{cluster}/{open,close}` | Worker only (#560): the circuit breaker of each cluster, see below |
| `/admin/export` | full, reads the frozen `ControlDO`/`SinkDO` (the M8 `v2_import` source) |
| `/admin/archive-retired` | full: archives retired versions' jobs to `archive/jobs/<pk>/` (also the `0 6 * * *` Cron Trigger) |
| `/dispatch/requeue-expired`, `/admin/expire-stale-runs`, `/admin/heartbeat-watchdog` | **deprecated no-ops** — expiry is the `* * * * *` Cron Trigger. v1-shaped success bodies + `Deprecation: true`. |
| `/metrics/processes/{summary,retries,resources-by-attempt,failures,failure-signatures,tasks,timeline}`, `/cohorts/{id}/failures` | full (SQL over `task_events`, `src/process-metrics.ts`) — historical tier, see below |
| `/curated*`, `/auth/*` | **not built** — see below |

Writes answer 503 while `API_TOKEN` is unset (`/telemetry`, `/runs/{run}/event`, `/task-logs`
and GETs stay open). Event routes keep the raw run-level `started`/`completed` events in
`runs.started_payload`/`completed_payload`, and typed per-task rows in `task_events`.

### Historical tier

The seven analytical endpoints and the cohort failure drill-down are SQL over `task_events` joined
to `runs` (`src/process-metrics.ts`, ported from the Python `services/process_metrics.py`), in v1's
response shapes. They differ from the DuckDB original in five places, all listed in
`docs/specs/446-pg-hyperdrive-historical-metrics-as-sql.md` (Departures 1–3, 5 and 6): `event_mix`
counts five event types, `telemetry_id` is a row position, ranked lists have deterministic tie-breaks, 4xx
bodies are `{"detail": …}`, and history is per `(run_name, task_id, event)`, so duplicate event lines and
task events without a `task_id` aren't counted. History from before the cutover comes from the one-time backfill of the R2
event log (`python -m nextflow_telemetry.history_backfill`, ADR-0014 §5).

### Frozen event archive

`r2://nf-telemetry/telemetry/events/dt=YYYY-MM-DD/<hhmmss>-<suffix>.ndjson.gz` holds the raw events v2
received before the cutover. It is kept indefinitely and gets no new events (#592, ADR-0014 §5). Payloads
can contain paths, usernames and command lines, so keep it private and don't paste records into issues.

| Checked 2027-01-02 | |
|---|---|
| Coverage | 2026-10-03 to 2026-12-18 03:25 UTC; no objects on Oct 5, 6 and 11 or Dec 13–16. Nothing after the cutover |
| Size | 86,769 objects, 1,180,031,249 bytes |
| Completeness | The backfill read the same 86,769 objects (#378). Since 2026-11-01 the suffix is a counter in hex: 1 to 59,508 (`e874`), no gaps, and two numbers used twice. Earlier names have no counter to check |
| Access | No r2.dev URL, custom domain or CORS rules |
| Lifecycle | Only the default rule that aborts incomplete multipart uploads. No bucket lock |

`task_events` is not a copy of it: the backfill kept typed columns only, and left out run events,
duplicates and task events without a `task_id`.

Each line is a JSON object with `run_name`, `event`, `source` (`weblog` or `run_event`), `utc_time`,
`received_at` and `payload`. Reading it needs only R2 credentials, nothing from this repo:

```bash
rclone cat r2:nf-telemetry/telemetry/events/dt=2026-12-18/032555-0000e874.ndjson.gz | gunzip | jq -r .event
# Inventory. Without --use-server-modtime rclone sends one HEAD per object and takes many minutes.
rclone lsjson -R --files-only --fast-list --no-mimetype --use-server-modtime r2:nf-telemetry/telemetry/events
```

The curated endpoints and Google OAuth exist only in v1. Nothing calls `/curated*`, and it isn't being
ported (ADR-0014 §6). The dashboard has no sign-in until #176 decides how. `submit-study`, `submission`,
`add-samples` (bulk) and `requeue-dlq` are served here, as is everything the dispatch
daemon and run wrapper touch.

## Semantics preserved from v1

- Job: `pending → claimed → submitted → running → completed | failed`, dead-letter at retry budget.
- Run: `claimed → submitted → running → completed | expired | failed`.
- Claim TTL 5 min; a claim that expires burns no retry (nothing was attempted).
- A failed launch burns no retry either, up to 3 times per job (new in v2, see below).
- `MARK_COMPLETE` sentinel completes a sample the moment it lands; a late one never flips a terminal job.
- Sample identity is the content address of its sorted, deduplicated SRR set.
- Collection membership rows are the truth, never a `metadata.cohort` key (ADR-0005).
- Run classification (`active` / `stalled` / `wrapper-failed` / `ended-no-log` / …) ported verbatim.

## Circuit breaker per cluster (#560)

*Added in #582; [`STATUS.md`](STATUS.md) says whether it is deployed. It acts on a cluster only once
that cluster's `nf-client` sends its name (#579).*

A **failed launch** is a wrapper that exits non-zero within 10 minutes of starting Nextflow
(`duration_seconds`), when no `started` or task event arrived from Nextflow. Its jobs return to
`pending` without using a retry, up to 3 times each (`jobs.launch_failures`); after that they pay,
so a sample that breaks the launch still ends in dead letter.

`cluster_breakers` has one row per cluster:

- **closed**: claims work. Two failed launches in a row open it.
- **open**: `POST /dispatch/batch` answers 204 with the reason in `X-Claim-Refused`. After 30 minutes
  the next claim gets one sample as a probe, preferring a job with few failed launches over a high
  priority. Only one probe is in flight at a time. If it ends without launching, the wait doubles, up
  to 4 hours. Any run that launches on the cluster closes the breaker, on the first sign of its launch:
  `started`, a task event, a `MARK_COMPLETE` that completes a sample (also the shutdown watchdog's replay,
  which has no `task_id`), `completed` or a wrapper exit of 0. A non-zero exit after 10 minutes with none
  of these uses a retry but is no proof of a launch, so a probe that ends that way doubles the wait.
  If the probe's run is gone or closed but the breaker still waits for it (a rolled-back Worker closed
  it), the next claim is a new probe.
- **held**: opened by an admin (`POST /admin/breakers/{cluster}/open`, optional `{"reason": …}`). No
  probes, and a launch doesn't close it; only `POST /admin/breakers/{cluster}/close` does.

Only claims that name their `cluster` take part. Runs without one never open a breaker, and their
failed launches use a retry as before. The thresholds are constants in `src/control-store.ts`, chosen
as starting points. The health report flags every breaker that isn't closed.

## Sample keys: md5 and readset ids (ADR-0007)

Every sample has two ids: the md5 `sample_id` the client registers it under,
and a `readset_id` (`RS.…`, [ADR-0007](../docs/adr/0007-readset-identity.md))
that the Worker computes from the stored run list (`src/readset.ts`). `readset_id` is null
when the run list holds anything other than SRR/ERR/DRR run accessions, and such a sample
isn't found by `GET /samples/by-srr/{srr}` (which reads `readset_runs`). Registering a
sample whose runs already belong to another readset answers 409.

The cutover is per registration: `workflows.sample_key` names the id the
pipeline is handed as the `sample_id` column of `metadata.tsv`, which becomes
`meta.sample`, the output folder and the `MARK_COMPLETE` tag.

- Registrations that existed before ADR-0007 (`cmgd_nextflow 2.2.1`) read
  `sample_id`: their batches carry md5 ids and their output folders do not move.
- Every registration created since reads `readset_id`. It is set on insert and
  never changed by re-registering, because it names the output folders.

Jobs, `collection_samples` and `dead_letter` stay keyed by the md5 id for both,
so cohorts, the leaderboard and job summaries join as before. The key is
translated in two places: `claimBatch` swaps in the readset id for a
readset-keyed registration, and the `MARK_COMPLETE` handler accepts a tag
in either form. A readset-keyed registration gets one job per readset (two md5
ids can name the same run set) and none for a sample without one.
`GET /samples/{id}` and `?search=` take either id.

## Export for the Postgres migration (M6)

`POST /api/admin/export` (bearer) writes a consistent snapshot of every ControlDO table
to R2 for the Postgres import (ADR-0013 §8, #376; `src/nextflow_telemetry/v2_import.py`).
Since #443 nothing writes the Durable Objects, and `RunDO`'s pending alarms only clear their
own storage, so the export reads the state as it was at deploy time. The
cutover (#378, 2026-12-18) used it once; #593 removes the route and the import tools.

- **Layout.** `exports/<export_id>/manifest.json` and
  `exports/<export_id>/<table>/<nnnn>.ndjson.gz` (up to 10,000 rows per object, rowid
  order, rows exactly as SQLite holds them). The manifest is written last: its presence
  means the export is complete. `POST /admin/reset` clears `exports/` too.
- **Event cursor.** The route flushes SinkDO first, then snapshots ControlDO.
  `events_cursor` is `{stream, object_key, line_offset}` of the last event object.
- **Recipes.** `just v2-export DIR` calls the route and `rclone copy`s the export to
  `DIR/<export_id>`; `just v2-import DIR/<export_id> [--replace]` imports it into
  `$SQLALCHEMY_URI` and prints the verification report.

## Cost shape

Each request that touches the database opens one `pg` `Client` through Hyperdrive, which
pools in transaction mode (nothing in `src/` keeps session state: no named prepared
statements, session settings, session locks, notifications or temp tables). The heaviest event route runs one transaction of about 3–6
statements. `jobs` is the table that grows, as samples × workflow versions; the claim take
uses `ix_jobs_pending_claim`. Worker-to-database latency is measured in M7 (#377); Smart
Placement is the lever if it matters.

## Tunables

`wrangler.jsonc` vars: `CLAIM_TTL_MINUTES` (5), `SUBMIT_BACKSTOP_HOURS` (168; code default 48),
`LIVENESS_MINUTES` (10), `CORS_ORIGINS`. Secret `API_TOKEN` — bearer auth is required on
every mutating route except `/telemetry`, `/runs/{run}/event` and `/task-logs`, which must
stay open because their reporters cannot send headers. While it is unset, those writes
answer 503.
