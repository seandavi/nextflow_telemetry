# 0014. Run the control plane in the Worker, on Hyperdrive and PlanetScale Postgres

- **Status:** Accepted
- **Date:** 2026-11-11, revised 2026-11-30
- **Deciders:** Sean Davis

## Context

[0013](0013-postgres-control-plane-edge-event-sink.md) moved the control plane
from Durable Objects to Postgres, served by one Python service on onclappc02.
Cloudflare stayed only as an edge event sink that appends to R2, with an ingester
pulling events into Postgres. This ADR keeps 0013's storage decision and changes
where the code runs.

The first draft of this ADR (2026-11-11) put the Python service on Cloud Run.
It was revised on 2026-11-30, before anything was deployed.

What changed since 0013:

- **Postgres no longer has to live on onclappc02.** PlanetScale Postgres is
  billed through Cloudflare and has a documented Hyperdrive integration. 0013
  rejected "Postgres behind Hyperdrive" only because Tunnel from onclappc02 was
  blocked. That reason doesn't apply to a hosted database.
- **onclappc02 can't open outbound TCP 5432 or 6432.** Measured 2026-11-11: the
  campus firewall blocks them, and 443 is open. Nothing on onclappc02 can reach a
  hosted Postgres over the Postgres protocol.
- **We don't want an always-on service.** 0013's service runs four loops
  in-process: history warm-up, deadline sweep, R2 ingester and retired-job
  archive. Hosting them anywhere means one pinned instance, and paying for and
  watching it.

What the code has today:

- **The Worker already speaks the full wire protocol.** `cf/src/index.ts` (Hono)
  serves every control route the daemons, the run wrapper, the weblog and the
  dashboard call. The v2 semantics are in `cf/src/control-do.ts`: readsets,
  registrations as bundles, exact deadlines and priority (#420). Only its storage
  is the problem (0013 Context).
- **The Postgres schema exists and is tested.** M1 (#371) defined it, and M3–M6
  implemented the transitions against it in Python
  (`services/transitions.py`, `services/deadlines.py`, `services/registry.py`).
  M2 (#372) is an HTTP contract suite that runs against either backend.
- **Python routes that the Worker doesn't serve, by caller** (audit 2026-11-30):
  - `POST /submissions` and `GET /submissions/{id}`: the add-study bot
    (`.github/workflows/add-study.yml` → `nf-client submit-study`).
  - `POST /samples/bulk`: `nf-client` (it falls back to one POST per sample on 404).
  - Seven historical `/metrics/processes/*` routes and `/cohorts/{id}/failures`:
    the dashboard. The Worker proxies them to `CATALOG_URL`.
  - `GET`/`POST /admin/dead-letter`: operators (#299). The post-cutover requeue
    of the #318 burst needs them.
  - `/auth/*`: dashboard sign-in. The frontend already handles a 404 from
    `/auth/me` (#176).
  - `/curated/*` and a few admin and lookup routes have no callers.
- **The R2 event log** (`telemetry/events/`) held 70,032 objects and 1.0 GB of
  gzipped NDJSON on 2026-11-30, covering August to November 2026.

## Decision

We will keep the control plane in the **Cloudflare Worker**, and change its
storage from Durable Objects to **PlanetScale Postgres through Hyperdrive**.
There is no always-on service and no R2 event log.

1. **Hosting.**
   - **Database:** `nf_telemetry` on the shared `cdsci` PlanetScale Postgres
     cluster (Postgres 18, AWS `us-east`, `PS_40_AWS_ARM`, no replicas), next to
     `bioc_registry`. One database and one role per app, as on `pg_main`. The
     role `nf-telemetry` has CONNECT, CREATE and TEMP on its database and nothing
     on any other. `nf_telemetry_staging` has its own role, which can't connect
     to production.
   - **Hyperdrive:** `nf-telemetry-db` and `nf-telemetry-staging-db`, query
     caching disabled, because claims must read their own writes.
   - **Database URLs:** GSM `cdsci-nf-telemetry-database-url` and
     `cdsci-nf-telemetry-staging-database-url`. Provisioned 2026-11-30 (#442).
   - **Worker:** the existing `nf-telemetry` Worker, with a Hyperdrive binding to
     that database. Same hostname, so SLURM scripts that already embed it keep
     working. 0013's drain period and `nf-client`'s `event_url` aren't needed.
   - **Secrets:** GCP Secret Manager in `cdsci-infra` stays the source of truth.
     The Hyperdrive configuration and Worker secrets are set from it.
2. **One write path. Events go straight to Postgres.** This reverses 0013
   decisions 2 and 3. `/telemetry`, `/runs/{run}/event` and `/task-logs` write
   directly to Postgres in the request, through the same transition logic as the
   control calls. There is no SinkDO, no R2 NDJSON and no ingester. Job and run
   state is current as soon as the event is acknowledged.
3. **Port the storage, not the API.** The Worker's routes and payloads stay as
   they are. `ControlDO` and `RunDO` storage is replaced by SQL against the M1
   schema, with the Python transitions (M3/M4) as the reference implementation.
   The **M2 contract suite is the acceptance gate**. Hyperdrive pools in
   transaction mode: claims use `FOR UPDATE SKIP LOCKED` inside one transaction,
   and nothing uses session-level advisory locks or SQL-level `PREPARE`.
4. **Loops become Cron Triggers.**
   - **Deadline sweep:** every minute. It keeps 0013's outage grace: if the time
     since the previous sweep is longer than the liveness window, open deadlines
     are pushed out by the gap first.
   - **Retired-job archive:** daily.
   - The ingester and the history warm-up go away.
5. **History moves into Postgres.** This reverses 0013 decision 5.
   - Task events go to a **typed** table: run, task hash, process, status,
     attempt, timings, resources, exit code.
   - No copy of the full event is kept. The baseline had a `raw jsonb` column;
     the M7 rehearsal measured it at 62% of the database (about 5 GB/month, not the
     1 GB estimated), so it was dropped on 2026-12-17 (#381). Raw history up to
     cutover stays in the frozen R2 event log.
   - Partition the table by month if retention or vacuum need it. Measure first.
   - The historical `/metrics/processes/*` and `/cohorts/{id}/failures` routes
     become SQL in the Worker. They replace the DuckDB-over-R2 queries (#175).
   - The existing R2 history is backfilled once into the typed table.
   - *Amended 2027-01-02 (#592):* `telemetry/events/` is kept indefinitely, in
     place, as a private, frozen archive of raw events up to the 2026-12-18
     cutover. This replaces the original instruction to delete it at M10. Raw
     writes don't resume, and `/admin/reset` doesn't clear it. Contents and how
     to read it: [`cf/README.md`](../../cf/README.md#frozen-event-archive).
   - Large log blobs (`/task-logs` bodies, Nextflow logs) stay in R2.
6. **Port only what is called.**
   - Port to the Worker: `/submissions` (POST and GET), `/samples/bulk`, the
     dead-letter admin, and the historical routes.
   - Drop: `/curated/*`, and the unused admin and lookup routes.
   - Dashboard sign-in waits for #176. Cloudflare Access is the likely answer.
     Until then the dashboard is read-only and anonymous, as it is today against
     v2.
7. **The source catalog stays on `pg_main`.**
   - `metadata_source*` stay next to the lake and `nf-meta`, which can't reach
     PlanetScale.
   - `submissions.source_snapshot_*` stay plain columns. The cross-database
     foreign key `fk_submissions_source_snapshot` is dropped, and the
     all-or-none check stays. Snapshots are immutable and content-addressed, so
     a recorded triple stays valid. Nothing writes these columns today.
8. **Python stays for batch and operator work. It no longer serves the API.**
   - Alembic stays the schema source of truth.
   - `alembic upgrade`, `v2_import` and the history backfill run from **GitHub
     Actions**, which can reach PlanetScale. `v2_replay` only runs against a
     scratch database with non-production credentials.
   - `nf-etl`, `nf-meta` and `nf-client` don't change. They already use HTTPS.
9. **Backups are PlanetScale's.** Before cutover, confirm the retention and
   point-in-time recovery against PlanetScale's documentation, and test one
   restore. That replaces #84 for dispatch state. Losing the R2 log also loses
   0013's "replay events since the last dump" recovery path, so PITR is the
   recovery plan.
10. **Auth is unchanged from 0013 decision 6.** GETs are public, and writes need
    a bearer token, except the event routes, because reporters can't send headers.
    The Worker refuses control writes when the token isn't configured. It must
    not fail open.

## Alternatives considered

- **Python service on Cloud Run** (this ADR's first draft). It reuses M3–M6 as
  written, but it needs one pinned instance with CPU always on, a third platform
  (GCP), an image pipeline, and still the R2 sink plus ingester with about a
  minute of lag. The Worker already has the API. Moving it to SQL is a smaller
  change than it looks.
- **Python service on onclappc02 (0013 as written).** A single host on the
  dispatch path, and onclappc02 can't reach a hosted database anyway.
- **Keep the R2 event log as a backup.** Replay after a restore, at the cost of
  a second write on every event and code to read it back. PITR covers the same
  failure.
- **Cloudflare Containers running the Python service.** They sleep when idle,
  which is a poor fit for in-process loops. Cron Triggers remove those loops.
- **Python Workers.** Not evaluated in depth. The TypeScript Worker already
  exists and has the semantics.
- **Move the source catalog to PlanetScale too.** It keeps the foreign key, but
  `nf-meta` couldn't reach it from onclappc02.

## Consequences

- **Dispatch depends on Cloudflare and PlanetScale, not on onclappc02.** An
  outage on onclappc02 stops publishing, loads and the dashboard container, not
  claims.
- **An outage of PlanetScale or Hyperdrive now loses events.** Before, the R2
  sink absorbed them. The reporters don't retry, so a `MARK_COMPLETE` lost then
  turns into a liveness failure and a retry (#350, #86). We accept this for the
  availability of a managed database. Revisit with a Queue as a buffer if it
  happens in practice.
- **TypeScript becomes the main language for the control plane.** The Python
  M3–M5 service code is retired at M10 once the Worker passes the contract
  suite: routers, transitions, deadlines, ingester and event archive. The schema
  (Alembic), `v2_import`, `nf-etl`, `nf-meta` and `nf-client` stay in Python.
  The SQL the transitions run is defined twice until then. The contract suite
  keeps the two in step.
- **Two Alembic chains until M10.** PlanetScale has its own fresh baseline
  (`alembic -n planetscale`, #442), without `metadata_source*` or the cross-database
  FK. `pg_main` keeps the original chain, which keeps the catalog tables.
- **Task history in Postgres is typed columns only.** Events can't be reparsed for
  fields that weren't extracted at write time.
- **The `cdsci` cluster is one node with no replicas, and other apps share it.**
  That's acceptable at this scale: 4 HPC clusters and about 76k jobs. Load from
  other apps can affect claims. Revisit if availability matters more.
- **Database admin needs Cloud Shell or a Worker.** onclappc02 can't reach the
  cluster. Ad hoc SQL runs through Cloud Shell, migrations through the Actions
  ops workflow.
- **Superseded work:** #435 and PR #437 (Cloud Run image and ops jobs), and
  seandavi/monode#143 and #144 (Cloud Run OpenTofu). M5's ingester and
  `event_url` (#375) are not deployed.
- Status changes: 0013 is **amended by 0014**, decisions 1, 2, 3, 5 and 7. It
  stays Accepted for the rest: Postgres as the store, deadlines as columns, jobs
  and runs migrated, and source values in the lake.

## References

- This ADR: #434. Plan and tracking: #381.
- Amends: [0013](0013-postgres-control-plane-edge-event-sink.md).
- Code: `cf/src/index.ts`, `cf/src/control-do.ts`, `cf/src/sink-do.ts`,
  `src/nextflow_telemetry/services/{transitions,deadlines,registry}.py`,
  `src/nextflow_telemetry/migrations/versions/20261030_fa0b1c2d_control_plane_schema.py`,
  `contract/`.
- Hyperdrive and PlanetScale: <https://developers.cloudflare.com/hyperdrive/planetscale/>;
  unsupported features (session advisory locks, SQL `PREPARE`):
  <https://developers.cloudflare.com/hyperdrive/reference/supported-databases-and-features/>.
- Issues: #84, #175, #176, #299, #350, #413.
- Constraint: onclappc02 firewall, outbound 5432 and 6432 blocked, 443 open
  (measured 2026-11-11).
