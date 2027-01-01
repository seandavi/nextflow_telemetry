# Deployment guide

What runs in production, and how each piece is deployed. The design is
[ADR-0014](../docs/adr/0014-control-plane-on-workers-hyperdrive-planetscale.md); the cutover was 2026-12-18
([#378](https://github.com/seandavi/nextflow_telemetry/issues/378)).

| Piece | Runs on | Deploy |
|---|---|---|
| Control plane: Worker `nf-telemetry` | Cloudflare, `https://nf-telemetry.seandavi.workers.dev` | [Worker](#deploy-the-worker), by hand |
| Control-plane database | PlanetScale Postgres `nf_telemetry`, through Hyperdrive | `ops` Actions workflow, [before the Worker](#deploy-the-worker) |
| Dashboard | nginx container `nf_telemetry_frontend` on onclappc02, `https://cmgd.cancerdatasci.org` | [by hand on onclappc02](onclappc02/README.md#deploy-the-dashboard) |
| HPC clients | cluster login nodes | `just deploy-clients <cluster>` ([HPC layout](../docs/hpc-layout.md)) |
| `nf-etl`, `nf-meta` | onclappc02 host, from a checkout | `git pull` there ([runbook](../docs/etl-runbook.md)) |
| Source catalog | `nf_telemetry` on `pg_main`, onclappc02 | [`pg_main` migrations](onclappc02/README.md#pg_main-migrations) |
| v1 Python API, **retiring** | container `nf_telemetry_api` on onclappc02, `https://nf-telemetry.cancerdatasci.org` | [don't, normally](onclappc02/README.md#v1-api-retiring) |

Nothing deploys automatically, so **merged is not deployed**.

## Deploy the Worker

> [!IMPORTANT]
> **Before the next Worker deploy, run the PlanetScale migration.** On 2027-01-01 production was at
> revision `e5f2b8c4`. Two merged migrations were not applied yet: `f6a3c9d5` (#579, which cluster claimed
> a run) and `a7b4d0e6` (#582, circuit breaker). Without them, the Worker on `main` fails claims, run
> reads and run closes. Neither feature is live until both steps are done. Check `/health/db` for
> the current state.

Staging and production have separate databases, so one can be migrated when the other isn't. Finish
[staging](#staging) before you start [production](#production). Run everything from the root of an
up-to-date checkout of `main`, with the Cloudflare token set:

```bash
export CLOUDFLARE_API_TOKEN=$(gcloud secrets versions access latest \
  --secret=cdsci-cloudflare-workers-token --project=cdsci-infra)
```

onclappc02 can't reach PlanetScale, so migrations run in GitHub Actions. Migrating before the deploy is for
migrations that only add things. Drop a column only after the Worker that stopped using it is live.

**Planned, not in place:** Workers Builds deploying `cf/` from `main` (#549). Migrations will then have to
run before the merge. The dashboard moves to its own Worker after that (#550).

### Staging

1. Compare staging's database with the code:

   ```bash
   curl -sS https://nf-telemetry-staging.seandavi.workers.dev/health/db   # alembic_revision
   uv run alembic -n planetscale heads   # what main expects
   ```

2. If they differ, migrate **first**. (A 503 is not a difference: find out why the database can't be read.)
   The last command waits for this run and fails if the run fails. Don't go on until it succeeds:

   ```bash
   run=$(gh workflow run ops.yml --ref main -f target=staging -f task=migrate)   # prints the run's URL
   gh run watch "${run##*/}" --exit-status
   ```

3. Deploy:

   ```bash
   (cd cf && npm ci && npm run typecheck && npm run deploy)
   ```

4. Check the same `/health/db` again: 200, with the expected revision. If it isn't, or the
   deploy failed, stop here: don't deploy production.

### Production

Only after staging passed its last step.

1. Compare production's database with the code:

   ```bash
   curl -sS https://nf-telemetry.seandavi.workers.dev/health/db   # alembic_revision
   uv run alembic -n planetscale heads   # what main expects
   ```

2. If they differ, migrate **first**. (A 503 is not a difference: find out why the database can't be read.)
   The last command waits for this run and fails if the run fails. Don't go on until it succeeds:

   ```bash
   run=$(gh workflow run ops.yml --ref main -f target=production -f task=migrate)   # prints the run's URL
   gh run watch "${run##*/}" --exit-status
   ```

3. Deploy:

   ```bash
   (cd cf && npm ci && npm run typecheck && npm run deploy:production)
   ```

4. Check the same `/health/db` again: 200, with the expected revision. New Cron Triggers take
   about 10 minutes to start firing.

5. If `nf-client` changed too, deploy the clusters last: `just deploy-clients <cluster>`.

### Roll back the Worker

Without `--env staging`, Wrangler acts on **production**. List the versions of the Worker that is broken, pick
one that is known to be good, and roll back to it by ID.

Staging:

```bash
(cd cf && npx wrangler deployments list --env staging)
(cd cf && npx wrangler rollback <version-id> --env staging)
```

Production:

```bash
(cd cf && npx wrangler deployments list)
(cd cf && npx wrangler rollback <version-id>)
```

This leaves the database alone; an older Worker ignores added columns and tables. Never roll back to a
version that reads the frozen Durable Objects instead of Postgres. In production, that is any version
from before the cutover on 2026-12-18.

## Which health probe to use

| Probe | Checks the database? |
|---|---|
| Worker `/health` | **No.** A fixed reply, always `"database": "Connected"` |
| Worker `/health/db` | **Yes**, through Hyperdrive: 200 with the Alembic revision, or 503 |
| v1 `https://nf-telemetry.cancerdatasci.org/health` | Yes, `pg_main`: 200 or 503. It says nothing about the production control plane |

Leave the uptime check on the v1 hostname at `/health`: v1 has no `/health/db`. #551 switches the check when it
moves that hostname to the Worker.

## Secrets

GCP Secret Manager (`cdsci-infra`) is the source of truth.

| Used by | Secret | Set with |
|---|---|---|
| Worker, production | `cdsci-nf-telemetry-v2-api-token` | `npx wrangler secret put API_TOKEN` in `cf/` |
| Worker, staging | `cdsci-nf-telemetry-staging-api-token` | `npx wrangler secret put API_TOKEN --env staging` |
| `ops` workflow | `cdsci-nf-telemetry-database-url`, `cdsci-nf-telemetry-staging-database-url` | read at run time |
| onclappc02 containers | see the [onclappc02 runbook](onclappc02/README.md#secrets) | `fetch-secrets.sh` |

---

## Historical: Cloud Run + Cloud SQL + Firebase (retired May 2026)

**Do not use these commands.** They belong to the original GCP stack, which ran the v1 API. Going back
to it is not a rollback for the current system. They stay in the repo until the points under "Still to
verify" are settled; removing them is a separate change.

Files: `deploy/cloudrun.yaml`, `cloudbuild.yaml`, `firebase.json`, `.firebaserc`, and the `just build-api`,
`deploy-api` and `deploy-frontend` recipes.

| Component | Resource |
|-----------|----------|
| API | Cloud Run service `nf-telemetry`, region `us-central1` |
| Frontend | Firebase Hosting, project `curatedmetagenomicdata` |
| Container registry | Artifact Registry `us-central1-docker.pkg.dev/curatedmetagenomicdata/nextflow-telemetry/` |
| Database | Cloud SQL `main` (Postgres 17), database `cmgd_prod` |
| DB secret | `nextflow-telemetry-db-uri` (GCP SM) → Cloud Run `SQLALCHEMY_URI` |

### Still to verify

None of this was checked when these docs were corrected (2027-01-01, #591):

- [ ] Whether a Cloud Build trigger still builds an image on pushes to `main` (`cloudbuild.yaml` says one did).
- [ ] Whether the Cloud Run service, its domain mapping, Cloud SQL `main`, Artifact Registry and the Firebase site still exist. The teardown commands are in the
  [onclappc02 runbook](onclappc02/README.md#cloud-run-and-cloud-sql-teardown-status-unknown).
- [ ] Whether anything still calls the `run.app` or Firebase URLs.
- [ ] Whether Cloud SQL holds data that needs a final backup.
- [ ] That nobody needs this stack as a rollback.
