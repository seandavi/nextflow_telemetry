# Repository Guidelines

Cross-repo skills (release, config, pipeline-change, ADRs) live in ../cmgd_home; start sessions there.

## Metadata source catalog
- `src/nextflow_telemetry/meta/catalog/`: source/asset inventory and immutable
  whole-file snapshots, independent of processing and lake field-value loads.
- Read its local `AGENTS.md` and `docs/source-catalog.md` for work in this area.
- Run `uv run pytest tests/test_source_catalog.py` and
  `uv run mypy src/nextflow_telemetry`; do not run production migrations or seed sources.

## Project Structure & Module Organization
- `nextflow_telemetry/`: FastAPI application code.
  - `main.py` defines routes (`/health`, `/telemetry`) and database table setup.
  - `models.py` contains request/telemetry models.
  - `config.py` reads runtime settings (for example `SQLALCHEMY_URI`).
  - `routers/` defines API surface area and request/query parameter handling.
  - `services/` contains SQL and aggregation logic used by routers.
- `nf_testing/`: Nextflow test workflow (`main.nf`) for event publishing checks.
- Root infra files: `docker-compose.yml`, `Dockerfile`, `init.sql`, `env` (template), `pyproject.toml`.
- Example payloads and sample data: `telemetry.json`.
- Use modern fastapi patterns including dependency injection, pydantic models for validation, and async/await for I/O operations, and routers for modular route organization as the codebase grows.

## Build, Test, and Development Commands
- `docker compose --profile all up -d`: Start API + pgAdmin (external Postgres).
- `docker compose --profile api up -d`: Start API service only (external DB expected).
- `uv sync --group dev`: Install Python dependencies for local development.
- `uv run uvicorn nextflow_telemetry.main:app --reload --host 0.0.0.0 --port 8000`: Run API locally (`BLOB_STORE_URL` is required: a local directory or `r2://<bucket>`; `just run` defaults it to `./.blobs`).
- `curl -X POST ... http://localhost:8000/telemetry`: Send a sample telemetry event (see `README.md` for full payload).
- `uv run mypy src/nextflow_telemetry`: Type-check core package.
- `uv run pytest`: Run API tests in `tests/`. Without Docker, `uv run pytest -m "not db"`; CI runs the rest.

## Coding Style & Naming Conventions
- Follow PEP 8 with 4-space indentation.
- Use `snake_case` for functions/variables and module names.
- Keep route handlers small and move schema/model logic to `models.py`.
- Prefer explicit environment-driven configuration via `config.py`; avoid hardcoded connection details.
- Use SQLAlchemy Core queries (non-ORM) for database interactions.
- Follow RESTful principles for API design (clear endpoints, appropriate HTTP methods, status codes).
- Use logging for important events and errors instead of print statements.

## Testing Guidelines
- Current coverage is mostly integration/manual.
- Minimum checks before a PR:
  - API health endpoint responds: `GET /health`.
  - Telemetry ingest writes to Postgres via `POST /telemetry`.
  - `uv run mypy src/nextflow_telemetry` passes.
- Add new tests under a `tests/` directory using `test_*.py` naming when introducing non-trivial logic.

## Commit & Pull Request Guidelines
- Keep commits focused and imperative (examples from history: `feature: ...`, `add config`, `refactor`).
- Prefer one logical change per commit and mention impacted area (`api`, `docker`, `models`, etc.).
- PRs should include:
  - What changed and why.
  - Local verification steps/commands run.
  - Any schema/env changes (for example `.env` keys, DB init updates).
  - Sample request/response when API behavior changes.

## Security & Configuration Tips
- Do not commit secrets; use `.env` locally.
- Validate required DB variables (at minimum `SQLALCHEMY_URI`) before starting services.

## Architecture Decisions
- Keep API handlers in routers thin: parsing/validation only, no embedded SQL.
- Put telemetry metric queries in `services/` to keep logic testable and reusable.
- Align queries to production telemetry schema (`utc_time`, `metadata_`, `trace`).
- Define explicit Pydantic response models for endpoints to keep OpenAPI and TypeScript client types stable.
- Start with Python-managed SQL; add database views/materialized views only if query latency requires it.
