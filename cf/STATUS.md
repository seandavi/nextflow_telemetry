# STATUS — nf_telemetry v2 (Cloudflare control plane)

_Card updated 2027-01-01 (previous: 2026-09-21, kept [below](#history-the-2026-09-21-card))._

**In production.** The Worker serves every cluster (Alpine, Anvil, Bridges-2, FASRC) and the dashboard,
with its state in PlanetScale Postgres through Hyperdrive since 2026-12-18
([ADR-0014](../docs/adr/0014-control-plane-on-workers-hyperdrive-planetscale.md),
[#378](https://github.com/seandavi/nextflow_telemetry/issues/378)).

| | | anchor |
|---|---|---|
| ✓ | Control plane, submissions, historical metrics and the deadline sweep run in the Worker on Postgres | `cf/README.md` |
| ✓ | Smoke tests can't write to production | #586 |
| ✓ | Run attribution by cluster (#579), circuit breaker (#582) and the `slurm_state` check (#599): deployed 2027-01-01 (`f173399e`) | [`deploy/DEPLOY.md`](../deploy/DEPLOY.md#deploy-the-worker) |
| → | Update `nf-client` on the clusters so that claims send a cluster name. Until then #579 and #582 do nothing for them | `just deploy-clients <cluster>` |
| ○ | Planned: deploy from `main` with Workers Builds | #549 |
| ○ | Planned: move the dashboard to its own Worker (today it is a container on onclappc02) | #550 |
| ○ | Stop the v1 Python API, then move its hostname to the Worker; remove its code | #551, #595 |
| ○ | Remove the export route and import tools, then the frozen Durable Objects | #593, #594 |
| ○ | Dashboard sign-in | #176 |

Cleanup tracker: [#585](https://github.com/seandavi/nextflow_telemetry/issues/585).

---

## History: the 2026-09-21 card

_Everything below describes the Durable Object version, before the Postgres cutover. Its open items are
done or replaced; don't act on them._

v2 has now been driven end to end by the real client on a real clock: loading,
dispatch, the wrapper, every failure profile, and both timers. Nothing on a
cluster points at it yet, and the next step is the first real batch from Alpine.

### Current state

| | | anchor |
|---|---|---|
| ✓ | Worker deployed; 16 tests green; `authExempt` and `resetAllowed` unit-tested | `cf/test/lifecycle.test.ts` |
| ✓ | Loaded through unmodified `nf-client add-samples` / `add-cmd`; idempotent; cohorts appear | [#183](https://github.com/seandavi/nextflow_telemetry/issues/183) closed |
| ✓ | Local e2e: 94-run happy path, wrapper by hand, `fail-mark` / `fail-fetch` / `stochastic`, claim expiry at +5:00, liveness at +10:00 | [#181](https://github.com/seandavi/nextflow_telemetry/issues/181) closed |
| ✓ | `just v2-e2e` reproduces the loop on a fresh `just v2-local`; it refuses production (#586) | `justfile`, `cf/README.md` |
| ✓ | ADR written; sequence + state diagrams | `docs/adr/0006`, `cf/docs/diagrams.md` |
| ✓ | Both clusters: `~/.nf_tel.env` path standard, `main` checkout, housekeeping done | `docs/hpc-layout.md` |
| → | 2026-10-03: both clusters on one setup (`templates/submit_slurm.sh.j2`, `~/.nf_tel.env`) pointing at v2; token rotated; first real `cmgd_nextflow 2.2.1` batch (3 × ZellerG_2014) running on Alpine. Anvil daemon stopped during Purdue maintenance | [#178](https://github.com/seandavi/nextflow_telemetry/issues/178), `docs/hpc-layout.md` |
| ○ | 8 analytical endpoints 501; `/curated`, OAuth not built | #175, #180, #176 |

### What changed since 2026-08-18

- Reset landed (#172) and became the dev loop.
- Two bugs found by the local loop, both fixed: v2 rejected every wrapper event
  with 401 (v1 never required auth there); `nf-client` published its bearer
  token in daemon heartbeats on the open `/daemons` listing. That token should
  be rotated before it goes into a cluster config.
- `nf-client` must run from its own venv; root venv click 8.3 breaks typer 0.12.
- Branch pushed; PR #182 open.

### Key decisions

Recorded in [ADR 0006](../docs/adr/0006-cloudflare-control-plane.md). In one
line each: one ControlDO, DO alarms instead of Workflows and sweepers, NDJSON on
R2 instead of Pipelines, reprocess instead of migrating jobs, `job_counts` by
trigger, wrapper and weblog routes open.

### What changed since 2026-09-21

- **Cutover done (confirmed 2026-10-13):** clusters, `cmgd.cancerdatasci.org` and
  the fleet-health cron all use v2 (`nf-telemetry.seandavi.workers.dev`). Both
  daemons (Alpine `login-ci4`, Anvil `login07`) are on it.
- Live: 125/137 pilot jobs complete under `cmgd_mpa4.2 2.3.0` (#238), 12 running
  in one Alpine run, 0 failed, 0 dead-letter. Run states, queue-wait
  (`submitted` → `running` on the weblog `started` event) and run classification
  match SLURM (`squeue`/`/runs`, checked 2026-10-13).
- Remaining under #193: v1 retirement and Phases 1–3 (#195–#197). The sections
  below are the 2026-09-21 card and are historical.

### Your attention

0. **Production hardening deployed** (Phase 0 of #194): `POST /admin/reset` is
   now 403 in production (use `wrangler deploy --env staging --var ALLOW_RESET:true` on a
   staging deploy for the dev loop); CORS pinned to the dashboard and
   `localhost:5173`; `POST /task-logs` rejects missing/`"null"` `run_name` and
   strips NUL bytes. `just v2-reset` is loopback only (#586).
1. **Rotate the v2 operator token** (GSM + `wrangler secret put API_TOKEN`).
2. **Take #178.** Prerequisites are listed on the issue: reinstall nf-client on
   the login node from `$NF_TEL_REPO`, add `token:` to the cluster yaml,
   register `cmgd_nextflow 2.2.1` and one study.
3. **Decide #175 / #176 / #180.** None blocks #178; all block the dashboard.

### Important references

- [#170](https://github.com/seandavi/nextflow_telemetry/issues/170) — the map
- `cf/README.md` — deviations, dev loop, endpoint status, cost shape
- `cf/docs/diagrams.md` — ERD, topology, run sequence, timers, state machines
- `docs/adr/0006-cloudflare-control-plane.md` — the decision
- `docs/hpc-layout.md` — cluster paths and storage facts
