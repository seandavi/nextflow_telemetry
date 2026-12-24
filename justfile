set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

# Show a contextual command guide for this repository.
default: help

help:
	@echo "nextflow_telemetry command guide"
	@echo ""
	@echo "Setup and environment"
	@echo "  just sync          Install/update local dev dependencies (.venv) with uv."
	@echo "  just doctor        Show key tool versions (uv, python, docker compose)."
	@echo ""
	@echo "Local API workflows"
	@echo "  just run           Run FastAPI locally on http://localhost:8000 with reload."
	@echo "  just health        Check the local health endpoint and pretty-print status."
	@echo "  just sample-post   Send a minimal telemetry payload to the local API."
	@echo ""
	@echo "Quality checks"
	@echo "  just test          Run pytest suite (tests/test_api.py and future tests)."
	@echo "  just test-offline  Run the tests that need no Docker."
	@echo "  just typecheck     Run mypy against nextflow_telemetry package."
	@echo "  just check         Run typecheck then tests (good pre-commit baseline)."
	@echo "  just ci            CI-equivalent local gate: typecheck, tests, nf-client, frontend."
	@echo ""
	@echo "Data and dispatch"
	@echo "  just seed          Register samples + workflow from ArtachoA_2021_sample.tsv."
	@echo "  just daemon        Run nf-client daemon: claim+run batches until no pending jobs."
	@echo "  just worker-db     Postgres on :55433 (nf_telemetry, nf_cf_test) for the Worker and its tests."
	@echo "  just v2-local      Run the Worker on miniflare against worker-db (no Cloudflare credentials)."
	@echo "  just pg-local      Throwaway Postgres + the Python API on :8000 for the contract suite."
	@echo "  just contract      Run the HTTP contract suite (contract/) against a running v2-local or pg-local."
	@echo "  just cmd-schema-pin <commit>   Re-pin the cMD data dictionary and regenerate cmd.yaml."
	@echo ""
	@echo "Container workflows"
	@echo "  just up-all        Start API + pgAdmin via docker compose profile 'all' (external DB)."
	@echo "  just up-api        Start API profile only (uses SQLALCHEMY_URI from .env)."
	@echo "  just down          Stop and remove compose services/containers."
	@echo "  just logs          Tail API container logs for troubleshooting."
	@echo ""
	@echo "Production deploy (onclappc02)"
	@echo "  just deploy-onclappc02   Fetch OAuth secrets from GCP SM, rebuild+restart the API."
	@echo "  just deploy-clients [alpine|anvil|bridges2|fasrc|all] [ref]   Deploy HPC daemons at a pushed commit (FORCE=1 over active runs)."

# Install project + dev dependencies into .venv using uv.
sync:
	uv sync --group dev

# Quick environment diagnostics for returning contributors.
doctor:
	@echo "uv: $$(uv --version)"
	@echo "python: $$(uv run python --version)"
	@echo "docker compose: $$(docker compose version --short)"

# Run API locally with auto-reload (expects SQLALCHEMY_URI in env; BLOB_STORE_URL defaults to ./.blobs).
run:
	BLOB_STORE_URL=${BLOB_STORE_URL:-$PWD/.blobs} uv run uvicorn nextflow_telemetry.main:app --reload --host 0.0.0.0 --port 8000 --reload-dir src

# Validate local API + DB connectivity.
health:
	curl -sS http://localhost:8000/health | uv run python -m json.tool

# Post sample telemetry event for smoke testing ingest path.
sample-post:
	curl -sS -X POST \
	  -H "Content-Type: application/json" \
	  -d '{"runId":"test123","runName":"test_run","event":"test_event","utcTime":"2024-01-01T00:00:00","metadata":{"workflow":{}},"trace":{}}' \
	  http://localhost:8000/telemetry | uv run python -m json.tool

# Run Alembic migrations against the local DB (SQLALCHEMY_URI from env).
migrate:
	uv run alembic upgrade head

# Run automated tests.
test:
	uv run pytest

# Tests that need no Docker (all but the ones using the Postgres container).
test-offline:
	uv run pytest -m "not db"

# Static type checks.
typecheck:
	uv run mypy src/nextflow_telemetry

# Fast pre-commit quality gate.
check: typecheck test

# Same checks as .github/workflows/checks.yml (the Worker and contract suites are in contract.yml).
ci:
	uv sync --group dev --frozen
	uv run mypy src/nextflow_telemetry
	uv run pytest
	uv run --project packages/nf_client --group dev --frozen pytest packages/nf_client/tests
	cd frontend && npm ci && npm run build && npm run check

# Start postgres only (for local dev without full stack).
up-db:
	docker compose --profile db up -d

# Start full stack (API + DB + admin UI) via compose profiles.
up-all:
	docker compose --profile all up -d

# Start API service only.
up-api:
	docker compose --profile api up -d

# Stop compose services.
down:
	docker compose down

# Tail API service logs.
logs:
	docker compose logs -f nextflow_telemetry_api

# ── v2 (Cloudflare control plane) local loop — issues #181 / #183 ─────────────
# nf-client runs from its own venv: the root venv's click 8.3 breaks typer 0.12.
v2_url := "https://nf-telemetry.seandavi.workers.dev"
nfc := "uv run --project packages/nf_client nf-client"

# Wipe v2 (needs ALLOW_RESET=true on the worker) and export the operator token.
v2-reset:
	curl -sf -X POST -H "Authorization: Bearer $(gcloud secrets versions access latest --secret=cdsci-nf-telemetry-v2-api-token --project=cdsci-infra)" {{v2_url}}/api/admin/reset
	@echo

# Register nf_testing + load ArtachoA_2021 and one curated study through unmodified nf-client (#183).
v2-seed:
	{{nfc}} register-workflow --server {{v2_url}}/api --id nf_testing --version 0.1.0 \
	  --repo {{justfile_directory()}}/nf_testing/main.nf --revision local --max-retries 1 --description "Stub pipeline for v2 E2E"
	{{nfc}} add-samples --server {{v2_url}}/api --tsv ArtachoA_2021_sample.tsv --collection ArtachoA_2021 --reconcile
	{{nfc}} add-cmd --server {{v2_url}}/api --study WirbelJ_2018 --limit 25 --reconcile

# One sample, one run, under a nextflow profile (test | test,fail-mark | test,fail-fetch | test,stochastic).
# Prints the resulting job counts for the `v2test` collection.
v2-run profile srr:
	printf 'ncbi_accession\tstudy_name\n{{srr}}\tv2test\n' > /tmp/v2-one.tsv
	{{nfc}} add-samples --server {{v2_url}}/api --tsv /tmp/v2-one.tsv --collection v2test --reconcile
	sed 's|^profile:.*|profile: {{profile}}|' client-local-v2.yaml > /tmp/v2-client.yaml
	{{nfc}} daemon --config /tmp/v2-client.yaml --batch-size 1
	curl -s {{v2_url}}/api/cohorts/v2test/summary | python3 -c 'import sys,json;print(json.load(sys.stdin)["job_status_counts"])'

# Whole loop from an empty catalog. Timer tests (claim expiry, liveness kill) stay manual: cf/README.md.
v2-e2e: v2-reset v2-seed
	just v2-run test SRR9990001
	just v2-run test,fail-mark SRR9990002
	just v2-run test,fail-fetch SRR9990003
	just v2-run test,stochastic SRR9990004
	curl -s {{v2_url}}/api/admin/stats

# M6 (#376): export v2's ControlDO to R2 and copy it to dir/<export_id> (prints the path).
v2-export dir:
	id=$(curl -sf -X POST -H "Authorization: Bearer $(gcloud secrets versions access latest --secret=cdsci-nf-telemetry-v2-api-token --project=cdsci-infra)" {{v2_url}}/api/admin/export | python3 -c 'import sys,json;print(json.load(sys.stdin)["export_id"])'); \
	  rclone copy r2:nf-telemetry/exports/$id {{dir}}/$id && echo {{dir}}/$id

# M6 (#376): import an export into $SQLALCHEMY_URI (alembic head) and print the verification report.
v2-import dir *flags:
	uv run python -m nextflow_telemetry.v2_import {{dir}} {{flags}}

# M5 (#375): replay the events between two exports into $SQLALCHEMY_URI (a scratch database) and compare with the second.
v2-replay before after events:
	uv run python -m nextflow_telemetry.v2_replay {{before}} {{after}} {{events}}

# Postgres for the Worker (#443): nf_telemetry (wrangler dev) and nf_cf_test (cf vitest),
# both at the planetscale head, on 127.0.0.1:55433. Recreated on every run.
worker-db:
	docker rm -f nf-worker-pg >/dev/null 2>&1 || true
	docker run -d --rm --name nf-worker-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55433:5432 postgres:16-alpine
	until docker exec nf-worker-pg pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do sleep 1; done
	for db in nf_telemetry nf_cf_test; do \
	  docker exec nf-worker-pg createdb -U postgres $db && \
	  SQLALCHEMY_URI=postgresql://postgres:postgres@127.0.0.1:55433/$db uv run alembic -n planetscale upgrade head || exit 1; \
	done

# Local v2 for the contract suite (#372): miniflare, no Cloudflare credentials,
# 6 s claim TTL and liveness, no catalog proxy. Miniflare never fires Cron Triggers, so a
# ticker hits wrangler's /__scheduled once a second (--test-scheduled) and the deadline sweep
# runs every second (#444). Same flags as .github/workflows/contract.yml.
v2-local: worker-db
	(while sleep 1; do curl -s -o /dev/null --max-time 5 'http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*' || true; done) & \
	  ticker=$!; trap 'kill $ticker' EXIT; \
	  cd cf && npx wrangler dev --ip 127.0.0.1 --port 8787 --test-scheduled \
	  --var CLAIM_TTL_MINUTES:0.1 --var LIVENESS_MINUTES:0.1 --var API_TOKEN:contract-token

# Postgres control plane for the contract suite (#373): a throwaway postgres:16 on
# 127.0.0.1:55432, migrated to head, then the API on :8000. Same env as the CI pg-local job.
pg-local:
	docker rm -f nf-pg-local >/dev/null 2>&1 || true
	docker run -d --rm --name nf-pg-local -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:16-alpine
	until docker exec nf-pg-local pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do sleep 1; done
	d=$(mktemp -d); mkdir -p "$d/events" "$d/blobs"; \
	export SQLALCHEMY_URI=postgresql://postgres:postgres@127.0.0.1:55432/postgres DISPATCH_TOKEN=contract-token OPERATOR_TOKEN=contract-token \
	  CLAIM_TTL_MINUTES=0.1 LIVENESS_MINUTES=0.1 DEADLINE_SWEEP_ENABLED=1 DEADLINE_SWEEP_SECONDS=1 BLOB_STORE_URL="$d/blobs" EVENTS_ARCHIVE_URL="$d/events" \
	  V2_API_URL=http://127.0.0.1:8000/api; \
	uv run alembic upgrade head && uv run uvicorn nextflow_telemetry.main:app --host 127.0.0.1 --port 8000

# HTTP contract suite against a running target; defaults match `just v2-local`.
# An empty fast_clock leaves the timer tier skipped; just has no named recipe arguments, so pass all three
# positionally. Both `v2-local` and `pg-local` fire every deadline within 20 s.
contract url="http://127.0.0.1:8787" token="contract-token" fast_clock="20":
	CONTRACT_BASE_URL={{url}} CONTRACT_TOKEN={{token}} CONTRACT_ALLOW_WRITES=1 CONTRACT_FAST_CLOCK_SECONDS={{fast_clock}} \
	  uv run pytest contract -v

# Seed samples + workflow from the ArtachoA_2021 TSV and reconcile jobs.
seed:
	uv run nf-client register-workflow --server http://localhost:8000/api \
	  --id nf_testing --version 0.1.0 --repo {{justfile_directory()}}/nf_testing/main.nf \
	  --revision local --max-retries 1 --description "Stub metagenomics pipeline for E2E testing"
	uv run nf-client add-samples --server http://localhost:8000/api \
	  --tsv ArtachoA_2021_sample.tsv --collection ArtachoA_2021 --reconcile

# Run nf-client daemon: claim and run batches of 10 until no pending jobs remain.
# Re-pin the cMD data dictionary at an upstream commit, regenerate cmd.yaml, show the diff.
# Capture the same commit into the source catalog and set pin.json catalog_snapshot to it.
cmd-schema-pin commit:
	d=src/nextflow_telemetry/meta/schema; \
	curl -fsSL "https://raw.githubusercontent.com/waldronlab/curatedMetagenomicDataCuration/{{commit}}/inst/extdata/cMD_data_dictionary.csv" -o "$d/cMD_data_dictionary.csv"; \
	sha=$(sha256sum "$d/cMD_data_dictionary.csv" | cut -d' ' -f1); \
	uv run python -c "import json; p='$d/pin.json'; j=json.load(open(p)); j.update(commit='{{commit}}', sha256='$sha'); open(p,'w').write(json.dumps(j, indent=2) + '\\n')"; \
	uv run python scripts/cmd_schema.py; \
	git diff --stat -- "$d"; \
	echo "Now capture cmd-curation at {{commit}} and update pin.json catalog_snapshot."

daemon:
	uv run nf-client daemon --config client-local.yaml --batch-size 10

# ── LEGACY Cloud Run deployment (RETIRED May 2026) ─────────────────────────────
# Production now runs on onclappc02 via `just deploy-onclappc02` (see
# deploy/onclappc02/README.md). The build-api / deploy-api / deploy-frontend
# recipes below target the retired Cloud Run + Firebase stack and are kept only
# for historical reference / possible rollback while the GCP resources exist.
# Set GCP_PROJECT and REGION env vars (or export them) before using these.

GCP_PROJECT := env_var_or_default("GCP_PROJECT", "curatedmetagenomicdata")
REGION      := env_var_or_default("REGION", "us-central1")
AR_REPO     := "nextflow-telemetry"
IMAGE       := REGION + "-docker.pkg.dev/" + GCP_PROJECT + "/" + AR_REPO + "/api"
GIT_SHA     := `git rev-parse --short HEAD`

# Build and push the API image tagged with the current git SHA.
build-api:
	gcloud builds submit --tag {{IMAGE}}:{{GIT_SHA}} --project {{GCP_PROJECT}} .

# Deploy the git-SHA-tagged image to Cloud Run.
deploy-api:
	gcloud run deploy nf-telemetry \
	  --image {{IMAGE}}:{{GIT_SHA}} \
	  --region {{REGION}} \
	  --project {{GCP_PROJECT}} \
	  --service-account nextflow-telemetry-api@{{GCP_PROJECT}}.iam.gserviceaccount.com \
	  --set-secrets SQLALCHEMY_URI=nextflow-telemetry-db-uri:latest \
	  --min-instances 1 --max-instances 4 \
	  --memory 512Mi --cpu 1 --port 8000 \
	  --allow-unauthenticated

# Build frontend and deploy to Firebase Hosting.
deploy-frontend:
	cd frontend && VITE_API_URL=https://nf-telemetry-819875667022.us-central1.run.app npm run build
	firebase deploy --only hosting

# Run Alembic migrations against a target DB.
# Usage: SQLALCHEMY_URI=postgresql://... just migrate-prod
migrate-prod:
	uv run alembic upgrade head

# ── onclappc02 (self-hosted) ──────────────────────────────────────────────────

# End-to-end deploy of a code change to the onclappc02 stack:
#   1. fetch OAuth/session secrets from GCP Secret Manager → .env.secrets
#   2. rebuild the API image with the current working tree
#   3. recycle the API container
#
# Run from any branch — the build context is the repo root, so whatever
# you have checked out is what gets deployed. Migrations are NOT run here;
# do `SQLALCHEMY_URI=$(grep ^SQLALCHEMY_URI deploy/onclappc02/.env | cut -d= -f2-) just migrate-prod`
# from this host first if you've added one.
deploy-onclappc02:
	cd deploy/onclappc02 && ./fetch-secrets.sh
	cd deploy/onclappc02 && docker compose build nf_telemetry_api
	cd deploy/onclappc02 && docker compose up -d nf_telemetry_api
	@echo ""
	@echo "Container restarted. Watch it become healthy:"
	@echo "  docker ps --filter name=nf_telemetry_api"

# Deploy the HPC nf-client daemons at one pushed commit and verify the heartbeat
# reports it (#254). Refuses while the daemon has active runs unless FORCE=1.
deploy-clients cluster="all" ref="origin/main":
	scripts/deploy_clients.sh {{cluster}} {{ref}}
