# AGENTS.md

Guidance for coding agents in this repository; `CLAUDE.md` is a symlink to this file.

Cross-repo skills (release, config, pipeline-change, ADRs) live in ../cmgd_home; start sessions there.

## Commands

```bash
# Install dependencies
just sync                  # uv sync --group dev

# Run server locally (requires SQLALCHEMY_URI in env; `just run` defaults BLOB_STORE_URL to ./.blobs)
just run                   # uvicorn with --reload on http://localhost:8000

# Tests and type checks
just test                  # pytest
just typecheck             # mypy src/nextflow_telemetry
just test-offline          # pytest -m "not db" (no Docker needed)
just check                 # typecheck then test
just ci                    # the Python and nf-client jobs of .github/workflows/checks.yml

# Migrations
just migrate               # alembic upgrade head

# Seed sample data
just seed                  # scripts/seed_from_tsv.py from ArtachoA_2021_sample.tsv

# Run dispatch daemon locally
just daemon                # nf-client daemon --config client-local.yaml --batch-size 10

# Docker
just up-all                # API + pgAdmin with external DB (uses SQLALCHEMY_URI from .env)
just up-db                 # postgres only
just down
```

Run a single test: `uv run pytest tests/test_api.py::test_name -v`

Without `just`: `uv run uvicorn nextflow_telemetry.main:app --reload --host 0.0.0.0 --port 8000`
(`BLOB_STORE_URL` is required: a local directory or `r2://<bucket>`). Docker: `docker compose --profile all up -d`
(API + pgAdmin, external Postgres) or `docker compose --profile api up -d` (API only). Send a sample
event with `curl -X POST ... http://localhost:8000/telemetry` (full payload in `README.md`).

CI also builds and checks `frontend/` (`npm ci && npm run build && npm run check`), tests the Worker
(`npm test` in `cf/`) and runs the contract suite against both servers (`.github/workflows/contract.yml`);
`just check` and `just ci` cover none of those three.

## Architecture

Two packages in one repo:

- **`src/nextflow_telemetry/`** — FastAPI server (the telemetry/orchestration backend)
- **`packages/nf_client/`** — CLI client (`nf-client`) that runs on HPC nodes to claim and submit jobs

Plus a third, in-progress implementation:

- **`cf/`** — v2 of the server: same wire protocol, Cloudflare Workers + Durable
  Objects + R2 instead of FastAPI + Postgres. **Live**: clusters and
  `cmgd.cancerdatasci.org` use it (`https://nf-telemetry.seandavi.workers.dev`; routes work with or
  without `/api`); the v1 FastAPI container no longer runs orchestration but still
  serves the production Worker's historical-tier routes until the M8 deploy (ADR-0014); the
  Worker has the historical tier as SQL over `task_events` (#446). See `cf/README.md` for what is and isn't implemented
  (`/curated*` and `/auth/*` are not) and for the
  places where it deliberately diverges from the v2 spec. TypeScript, `npm test`.

### Server layout

- **`db.py`** — SQLAlchemy Core table definitions (`telemetry_tbl`, `samples_tbl`, `workflows_tbl`, `jobs_tbl`, `workflow_runs_tbl`, `dead_letter_tbl`). No ORM. Alembic imports `metadata` directly from here.
- **`models.py`** — Pydantic v2 request/response models only (no SQLAlchemy).
- **`config.py`** — Dataclass `Settings` loaded from env vars. `SQLALCHEMY_URI` auto-upgrades `postgresql://` → `postgresql+asyncpg://`.
- **`main.py`** — Creates `AsyncEngine`, instantiates services, wires routers via factory functions.
- **`routers/`** — Each module exports a `create_X_router(engine)` factory; the engine is injected so routers are testable without global state.
- **`services/`** — Business logic as `@dataclass` classes holding an `AsyncEngine`. All DB work is done with `async with engine.begin() as conn`.
- **`migrations/`** — Alembic async migrations. Name format: `YYYYMMDD_<hash>_<description>.py`. `migrations_planetscale/` is a second tree (`alembic -n planetscale`).

### SQL style: SQLAlchemy Core vs raw `text()`

Both styles are used and that's deliberate. Pick by the SQL, not by file:

- **Core constructs** (`insert(tbl)`, `select(tbl.c.x)`, `update(tbl)`) for simple typed CRUD where you want column references and `.returning(*tbl.c)`. See `services/telemetry.py`, `routers/dispatch.py`.
- **Raw `text()`** when the query leans on Postgres-specific shapes Core handles awkwardly: `ON CONFLICT ON CONSTRAINT`, JSONB operators (`trace->>'process'`), `INSERT…SELECT` with cross joins, conditional WHERE chunks built by f-string, multi-aggregate analytical queries. See `services/process_metrics.py`, `services/cohort.py`, `services/reconcile.py`, `routers/task_logs.py`.

When using raw `text()`, **always pass user-derived values as `:name` bind parameters** — never f-string interpolation. F-strings are fine for static SQL fragments (e.g. optionally appending `AND foo = :foo` based on whether `foo` was supplied), but the values themselves go through bind params.

### Job lifecycle

```
pending → claimed → submitted → running → completed
                                        ↘ failed → dead_letter
```

- `pending`: created by `reconcile_jobs()` (cross-product of samples × active workflows)
- `claimed`: `POST /dispatch/batch` atomically selects jobs with `SELECT ... FOR UPDATE SKIP LOCKED` and creates a `workflow_run` record
- `submitted`: `POST /dispatch/submitted` confirms the executor accepted the job. Distinct from `running`: a SLURM job that's queued but not yet started sits in `submitted` for the queue-wait duration. The gap between `submitted` and `running` is the scheduler queue wait; surfacing it separately is what allows dashboards to distinguish "slow pipeline" from "slow cluster."
- `running`: set when Nextflow sends a `started` weblog event to `POST /telemetry` (transitions from `submitted` in the normal flow; defensively also accepts `claimed` for out-of-order events).
- `completed`: set when Nextflow sends `process_completed` for the `MARK_COMPLETE` sentinel process with `status=COMPLETED`
- On run `completed` event: `sweep_run_incomplete()` retries jobs within `max_retries` budget or routes to DLQ. Sweep covers `claimed`, `submitted`, *and* `running` jobs.

### nf-client

Config via YAML (`ClientConfig`); `${NAME}` in string values is expanded from the environment at load (unset fails). Profile (e.g. `anvil`, `alpine`) lives in the client config — the same workflow runs on different HPC systems. Submission modes: `local`, `slurm`, `pbs`, `lsf`. The submit script is rendered via Jinja2 from the path in `submission.template_path`. **All submit templates live in the repo's top-level `templates/` directory**: `submit_slurm.sh.j2` serves every SLURM cluster (cluster values come from `~/.nf_tel.env`, see `docs/hpc-layout.md`), and `submit_example.sh.j2` is the `run_wrapper` reference. There is no separate template folder inside `packages/nf_client/`.

### Other files

- `nf_testing/`: Nextflow test workflow (`main.nf`) for checking event publishing.
- Root: `docker-compose.yml`, `Dockerfile`, `init.sql`, `env` (template), `pyproject.toml`; `telemetry.json` is an example payload.
- Architecture decision records are in `docs/adr/`.

## Metadata source catalog

- `src/nextflow_telemetry/meta/catalog/`: source/asset inventory and immutable
  whole-file snapshots, independent of processing and lake field-value loads.
- Read its local `AGENTS.md` and `docs/source-catalog.md` for work in this area.
- Run `uv run pytest tests/test_source_catalog.py` and
  `uv run mypy src/nextflow_telemetry`; do not run production migrations or seed sources.

## Coding style

- Use modern FastAPI patterns: dependency injection, Pydantic models for validation, async/await for I/O, and routers to keep routes modular.
- Follow PEP 8 with 4-space indentation.
- Use `snake_case` for functions/variables and module names.
- Keep route handlers small and move schema/model logic to `models.py`.
- Prefer explicit environment-driven configuration via `config.py`; avoid hardcoded connection details.
- Use SQLAlchemy Core queries (non-ORM) for database interactions.
- Follow RESTful principles for API design (clear endpoints, appropriate HTTP methods, status codes).
- Use logging for important events and errors instead of print statements.

## Design rules

- Keep API handlers in routers thin: parsing/validation only, no embedded SQL.
- Put telemetry metric queries in `services/` to keep logic testable and reusable.
- Align queries to production telemetry schema (`utc_time`, `metadata_`, `trace`).
- Define explicit Pydantic response models for endpoints to keep OpenAPI and TypeScript client types stable.
- Start with Python-managed SQL; add database views/materialized views only if query latency requires it.

## Testing

Integration tests (`test_integration.py`, `test_e2e.py`) spin up a real Postgres via `testcontainers` — no mocking. The session-scoped fixture creates schema once; each test gets a fresh `AsyncEngine`. `test_api.py` uses unit-style mocking with `TELEMETRY_SKIP_DB_INIT=1`.

- Add tests under `tests/` as `test_*.py` for non-trivial logic.
- Before a PR: `uv run mypy src/nextflow_telemetry` and the tests pass. When API or ingest behavior
  changes, also check that `GET /health` responds and `POST /telemetry` writes to Postgres.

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
- Validate required DB variables (at minimum `SQLALCHEMY_URI`) before starting services.

## Key gotchas

- **Pydantic v2**: `Optional[X]` fields require explicit `= None` default or the model will reject missing fields with a 422.
- **Weblog auth**: Nextflow's `-with-weblog` does not support sending auth tokens. The `/telemetry` endpoint is intentionally unauthenticated.
- **`MARK_COMPLETE` sentinel**: Per-sample completion is signalled by a Nextflow process named `MARK_COMPLETE` (checked via `.endswith("MARK_COMPLETE")`). The pipeline must emit this process with `status=COMPLETED` for a job to be marked complete.
- **Server restart after code changes**: uvicorn caches modules at startup — always restart after a `git pull` on a deployed instance.

## Cheap status checks (use scripts, not agents)

- Fleet state: `python3 .claude/skills/cmgd-triage/scripts/health_report.py` (read-only, deterministic, ~45 s; note `just health` is a different thing — a local-server check). It covers every active registration (throughput + ETA), live runs (age, heartbeat, hidden past the 50-run cap), and per cluster over ssh the queue waits and each run's log (weblog loss / hung Nextflow, #350); `--no-ssh` for API only. A run's jobs are batched, so API job counts exceed SLURM wrapper jobs; `nf-*` SLURM jobs are Nextflow tasks.
- The fleet-health issue (#256) body is a once-a-day snapshot and can be hours old; run the health_report.py script for live state before calling anything stuck.
- Stale-reference sweeps: plain `grep -rnI`; read the hits yourself. Issue status: `gh issue view N --json ...`.
- Model-written summaries of mechanical output added noise and unverified claims when tried (2026-10-13); prefer a script.
