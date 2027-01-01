# AGENTS.md

Guidance for coding agents in this repository; `CLAUDE.md` is a symlink to this file.

Cross-repo skills (release, config, pipeline-change, ADRs) live in ../cmgd_home; start sessions there.

## Where things run

| Piece | Code | Runs on | State |
|---|---|---|---|
| **Control plane (Worker)** | `cf/` | Cloudflare, `https://nf-telemetry.seandavi.workers.dev` (routes work with or without `/api`) | PlanetScale Postgres through Hyperdrive, log blobs in R2. **Production** since 2026-12-18 ([ADR-0014](docs/adr/0014-control-plane-on-workers-hyperdrive-planetscale.md), #378) |
| **Dashboard** | `frontend/` | nginx container on onclappc02, `cmgd.cancerdatasci.org` | reads the Worker; moving it to Cloudflare is planned (#550) |
| **HPC client** | `packages/nf_client/` | cluster login nodes | claims from the Worker |
| **Data tools** | `nf-etl`, `nf-meta` in `src/nextflow_telemetry/{etl,meta}/` | onclappc02 host | shared lake; source catalog in `nf_telemetry` on `pg_main` |
| **v1 API (FastAPI)** | `src/nextflow_telemetry/{main.py,routers/,services/}`, `Dockerfile` | container on onclappc02, `nf-telemetry.cancerdatasci.org` | **retiring** (#551, code removal #595). Serves no clusters and no dashboard; it still answers, with frozen pre-cutover data, so never use its hostname to check production |

**New control-plane work goes in `cf/`** (TypeScript). Don't add features to the v1 routers and
services. Python stays for both Alembic chains, `nf-etl`, `nf-meta` and `nf-client`.

Merged is not deployed: nothing deploys `cf/`, the dashboard or the clients automatically (#549 would
deploy `cf/` from `main`). Deploy steps: [`deploy/DEPLOY.md`](deploy/DEPLOY.md). What is merged but not deployed:
[`cf/STATUS.md`](cf/STATUS.md).

## Commands

```bash
just sync                  # uv sync --group dev

# Control plane (cf/). Needs Docker for the Postgres.
just worker-db             # Postgres on 127.0.0.1:55433 at the PlanetScale head; recreated every time
(cd cf && npm ci)          # once
(cd cf && npm test)        # vitest on miniflare + worker-db
(cd cf && npm run typecheck)   # not in CI: run it yourself
just v2-local              # worker-db + the Worker on http://127.0.0.1:8787, token contract-token
just contract              # HTTP contract suite against a running v2-local
just v2-e2e                # Nextflow smoke test against a fresh v2-local (needs nextflow and Java)

# Python
just typecheck             # mypy src/nextflow_telemetry
just test                  # pytest (the tests marked db need Docker)
just test-offline          # pytest -m "not db"
just check                 # typecheck then test
just ci                    # all of .github/workflows/checks.yml: mypy, pytest, nf-client, frontend

# Dashboard
(cd frontend && npm ci && npm run build && npm run check)
(cd frontend && VITE_API_URL=http://127.0.0.1:8787 npm run dev)   # against v2-local

# v1 API, only while it exists (#595)
just pg-local              # throwaway Postgres + the API on :8000, for `just contract http://127.0.0.1:8000`
```

Single tests: `uv run pytest tests/test_api.py::test_name -v`, `cd cf && npx vitest run test/breaker.test.ts`.

CI is `checks.yml` (the same as `just ci`) and `contract.yml`: the Worker's `npm test`, then the
contract suite against `v2-local` and `pg-local`. `just ci` runs nothing from `contract.yml`.

`just run`, `migrate`, `seed`, `daemon`, `health`, `sample-post`, `up-api` and `up-all` are for the v1 API.
`seed` and `daemon` also fail after `just sync`, which doesn't install `nf-client`; use `just v2-seed`
and `just v2-run` instead.

### Health probes

| Probe | Checks the database? |
|---|---|
| Worker `GET /health` | **No.** A fixed reply that always says `"database": "Connected"`; it shows only that the Worker answers |
| Worker `GET /health/db` | **Yes**, through Hyperdrive. 200 with the Alembic revision, 503 if it can't read it |
| v1 `GET /health` | Yes: `SELECT 1` on `pg_main`, 503 on failure. v1 has no `/health/db`, so its uptime check stays on `/health` until #551 moves the hostname to the Worker |

## Architecture

### Worker layout (`cf/`)

- **`src/index.ts`** — Hono routes and the Cron Trigger handler (`scheduled`).
- **`src/control-store.ts`** — `ControlStore`: all control-plane SQL and job/run transitions.
- **`src/process-metrics.ts`**, **`src/completion-timeline.ts`** — metrics SQL over `task_events` and `jobs`.
- **`src/schemas.ts`** — Zod request and response shapes; `contract/schemas.py` mirrors them.
- **`src/{control,run,sink}-do.ts`** — frozen Durable Objects, kept bound until #594. Don't build on them.

Endpoint status, staging, the dev loop and where v2 differs from v1: `cf/README.md`.

### Python layout (`src/nextflow_telemetry/`)

- **`etl/`**, **`meta/`** — `nf-etl` and `nf-meta` (kept).
- **`db.py`**, **`control_db.py`** — SQLAlchemy Core table definitions (no ORM) that Alembic imports.
- **`migrations/`** — the `pg_main` chain (`alembic upgrade head`): source catalog, plus v1's tables.
- **`migrations_planetscale/`** — the production control plane (`alembic -n planetscale`). Applied with the
  `ops` Actions workflow, because onclappc02 can't reach PlanetScale.
- Name format: `YYYYMMDD_<hash>_<description>.py`. A control-plane schema change goes in **both**
  chains and `control_db.py`; `tests/test_planetscale_migrations.py` fails if they differ.
- **`main.py`**, **`routers/`**, **`services/`**, **`config.py`**, **`models.py`** — the v1 API (retiring):
  `create_X_router(engine)` factories over `@dataclass` services.

### SQL style

- **Worker:** `pg` with `$1` placeholders. Hyperdrive pools in transaction mode: no session state, no
  session advisory locks, no named prepared statements.
- **Python:** SQLAlchemy Core for simple typed CRUD; raw `text()` for Postgres-specific shapes (JSONB
  operators, `ON CONFLICT ON CONSTRAINT`, analytical queries).
- **Always pass user-derived values as bind parameters**, never by string interpolation. Interpolating
  static SQL fragments (an optional `AND foo = :foo`) is fine.

### Job lifecycle

```
pending → claimed → submitted → running → completed
                                        ↘ failed → dead_letter
```

- `pending`: created by `reconcile_jobs()` (cross-product of samples × active workflows)
- `claimed`: `POST /dispatch/batch` atomically selects jobs with `SELECT ... FOR UPDATE SKIP LOCKED` and creates a `runs` row
- `submitted`: `POST /dispatch/submitted` confirms the executor accepted the job. Distinct from `running`: a SLURM job that's queued but not yet started sits in `submitted` for the queue-wait duration. The gap between `submitted` and `running` is the scheduler queue wait; surfacing it separately is what allows dashboards to distinguish "slow pipeline" from "slow cluster."
- `running`: set when Nextflow sends a `started` weblog event to `POST /telemetry` (transitions from `submitted` in the normal flow; defensively also accepts `claimed` for out-of-order events).
- `completed`: set when Nextflow sends `process_completed` for the `MARK_COMPLETE` sentinel process with `status=COMPLETED`
- When a run ends, its unfinished jobs (`claimed`, `submitted` or `running`) are retried within the `max_retries` budget or dead-lettered. A run ends on the weblog `completed` event, `wrapper_exited`, `close-run` or an expired deadline.
- Deadlines (claim TTL, submit backstop, liveness) are columns on `runs`; the Worker's every-minute Cron Trigger expires them. A claim that expires uses no retry.

The transitions are in `cf/src/control-store.ts`; `services/transitions.py` is the v1 copy.

### nf-client

Config via YAML (`ClientConfig`); `${NAME}` in string values is expanded from the environment at load (unset fails). Profile (e.g. `anvil`, `alpine`) lives in the client config — the same workflow runs on different HPC systems. Submission modes: `local`, `slurm`, `pbs`, `lsf`. The submit script is rendered via Jinja2 from the path in `submission.template_path`. **All submit templates live in the repo's top-level `templates/` directory**: `submit_slurm.sh.j2` serves every SLURM cluster (cluster values come from `~/.nf_tel.env`, see `docs/hpc-layout.md`), and `submit_example.sh.j2` is the `run_wrapper` reference. There is no separate template folder inside `packages/nf_client/`.

### Other files

- `nf_testing/`: Nextflow test workflow (`main.nf`) for checking event publishing.
- Root: `docker-compose.yml`, `Dockerfile`, `init.sql` and `env` (template) are for the v1 API; `telemetry.json` is an example payload.
- `deploy/cloudrun.yaml`, `cloudbuild.yaml`, `firebase.json`, `.firebaserc`: retired GCP stack, historical.
- Architecture decision records are in `docs/adr/`.

## Metadata source catalog

- `src/nextflow_telemetry/meta/catalog/`: source/asset inventory and immutable
  whole-file snapshots, independent of processing and lake field-value loads.
- Read its local `AGENTS.md` and `docs/source-catalog.md` for work in this area.
- Run `uv run pytest tests/test_source_catalog.py` and
  `uv run mypy src/nextflow_telemetry`; do not run production migrations or seed sources.

## Coding style

- Python: PEP 8, 4-space indentation, `snake_case`, SQLAlchemy Core, `logging` rather than `print`.
- Keep route handlers thin, in both servers: parse and validate, then call `ControlStore` (Worker) or a
  service (Python). No SQL in handlers.
- Every route has an explicit response schema (Zod in `cf/src/schemas.ts`), which keeps OpenAPI and the clients
  stable. Changing a response shape also means changing `contract/schemas.py`.
- RESTful paths and status codes. Configuration comes from the environment or `wrangler.jsonc`; no hardcoded
  connection details.
- Start with plain SQL; add views or materialized views only if query latency requires it.

## Testing

- **Worker:** `cf/test/*.test.ts` run the real routes on miniflare against a real Postgres. A change to the
  wire protocol also needs a test in `contract/`.
- **Python:** `tests/test_*.py`. Tests marked `db` start a real Postgres with `testcontainers` (Docker);
  `just test-offline` skips them. `test_api.py` mocks the database with `TELEMETRY_SKIP_DB_INIT=1`.
- **Before a PR that touches `cf/`:** `npm run typecheck` and `npm test` in `cf/`, then `just contract`
  against `just v2-local`.
- **Before a PR that touches Python, `packages/` or `frontend/`:** `just ci`.

## Commits and pull requests

- Keep commits focused and imperative (examples from history: `feature: ...`, `add config`, `refactor`).
- Prefer one logical change per commit and mention impacted area (`api`, `docker`, `models`, etc.).
- PRs should include:
  - What changed and why.
  - Local verification steps/commands run.
  - Any schema/env changes (for example `.env` keys, DB init updates).
  - Sample request/response when API behavior changes.

## Security and configuration

- Do not commit secrets; use `.env` locally.
- GCP Secret Manager (`cdsci-infra`) is the source of truth; Worker secrets are set from it.
- Python tools that open Postgres need `SQLALCHEMY_URI`; the v1 API also needs `BLOB_STORE_URL`.

## Key gotchas

- **Pydantic v2**: `Optional[X]` fields require explicit `= None` default or the model will reject missing fields with a 422.
- **Weblog auth**: Nextflow's `-with-weblog` does not support sending auth tokens. The `/telemetry` endpoint is intentionally unauthenticated.
- **`MARK_COMPLETE` sentinel**: Per-sample completion is signalled by a Nextflow process named `MARK_COMPLETE` (checked via `.endswith("MARK_COMPLETE")`). The pipeline must emit this process with `status=COMPLETED` for a job to be marked complete.
- **Migrate before you deploy**: a Worker that is ahead of its database fails claims and run reads. See [`deploy/DEPLOY.md`](deploy/DEPLOY.md).

## Cheap status checks (use scripts, not agents)

- Fleet state: `python3 .claude/skills/cmgd-triage/scripts/health_report.py` (read-only, deterministic, ~45 s; note `just health` is a different thing — a local-server check). It covers every active registration (throughput + ETA), live runs (age, heartbeat, hidden past the 50-run cap), and per cluster over ssh the queue waits and each run's log (weblog loss / hung Nextflow, #350); `--no-ssh` for API only. A run's jobs are batched, so API job counts exceed SLURM wrapper jobs; `nf-*` SLURM jobs are Nextflow tasks.
- The fleet-health issue (#256) body is a once-a-day snapshot and can be hours old; run the health_report.py script for live state before calling anything stuck.
- Stale-reference sweeps: plain `grep -rnI`; read the hits yourself. Issue status: `gh issue view N --json ...`.
- Model-written summaries of mechanical output added noise and unverified claims when tried (2026-10-13); prefer a script.
