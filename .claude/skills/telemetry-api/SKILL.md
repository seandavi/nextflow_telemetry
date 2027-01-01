---
name: telemetry-api
description: >
  Query the Nextflow telemetry/orchestration backend — job-summary, runs,
  dispatchability, reconcile, requeue. Use when checking job/run status,
  counting pending/running/failed jobs, diagnosing why work isn't dispatching,
  or kicking off runs. Trigger words: telemetry, job summary, job-summary,
  check runs, run status, dispatchability, reconcile, requeue, DLQ, dead letter,
  how many running, is it stuck.
---

# Telemetry API

The orchestration backend for the Nextflow telemetry system. This skill is the
shared reference for talking to it; `cmgd-triage`, `cmgd-release`, and
`alpine-daemon` build on it.

## Base URL

Production: `https://nf-telemetry.seandavi.workers.dev`
Local dev:  `http://localhost:8000`

All app routes are under `/api`. The single exception is `/telemetry` (the
Nextflow `-with-weblog` sink) which is **unauthenticated by design** — Nextflow's
weblog cannot send auth headers.

## Endpoint map

Path = base + `/api` + router-prefix + route. A route of `/` means the bare prefix
(`/api/runs`): the Worker answers 404 to a trailing slash, except on `/api/daemons/`.
Every POST, PATCH and DELETE below needs `Authorization: Bearer $NF_OPERATOR_TOKEN`, except
`/runs/{run_name}/event` (`cmgd-triage` → Recovery actions shows how to get the token).

### workflows (`/api/workflows`)
- `POST /` — register/update a workflow (keyed on `workflow_id`+`version`)
- `GET  /` — list; filter `?status=active|paused|retired`
- `GET  /{pk}` — one workflow
- `GET  /{pk}/job-summary` — **authoritative** job counts (see Gotchas)
- `PATCH /{pk}/status` — body `{"status":"active|paused|retired"}`
- `PATCH /{pk}/revision` — body `{"revision":"<git-tag>"}`

### admin (`/api/admin`)
- `POST /reconcile-jobs` — create pending jobs = samples × active workflows; returns `{"jobs_created":N}`
- `GET  /dispatchability` — which workflows have pending jobs but no daemon to claim them
- `GET  /stats` — global counts
- `POST /requeue-dead-letter` — move DLQ jobs back to pending; optional body filters
  `workflow_pk`, `collection`, `job_ids` (no body = all of them)
- `POST /reset-running?workflow_pk=N` — force that workflow's running and failed jobs to
  pending, even under live runs (last resort)
- `POST /job-priority` — set the claim priority of a collection's pending jobs
- `POST /close-run` — close one run, body `{"run_name":"…"}`; its unfinished jobs are
  retried or dead-lettered. Overdue runs are closed by a Cron Trigger every minute: see
  `cmgd-triage` → Deadlines and the sweep
- `GET  /breakers` — circuit breaker per cluster: `closed`, `open` (failed launches; probed) or `held` (by an admin)
- `POST /breakers/{cluster}/open` — stop a cluster's claims until it is closed; optional `{"reason":"…"}`
- `POST /breakers/{cluster}/close` — let it claim again now

### runs (`/api/runs`)
- `GET  /` — list runs newest-first, each with derived `classification`,
  and the `cluster` and `agent_id` that claimed it (null = the client didn't say)
- `GET  /{run_name}` — full row + `task_status_counts` + log availability
- `POST /{run_name}/event` — lifecycle events (clients use this, not you)

### task-logs (`/api/task-logs`)
- `GET  /{run_name}/{task_hash}` — per-task logs; `?log_type=command_err|command_out|command_sh|command_log`

### daemons (`/api/daemons`)
- `GET  /` — registered daemons + last heartbeat
- `DELETE /{agent_id}` — deregister

### jobs (`/api/jobs`)
- `GET /completion-timeline?window_days=30` — jobs completed and jobs left per UTC
  day (active versions), plus completions in the last 24 h, the 24 h before and 7 d

### dispatch (`/api/dispatch`) — clients only
- `POST /batch` `/submitted`

### Retired: don't call
`POST /api/dispatch/requeue-expired`, `/api/admin/expire-stale-runs` and
`/api/admin/heartbeat-watchdog` do nothing. They answer 200 with zero counts and a
`Deprecation: true` header, only so old crontabs don't fail.

### process metrics (`/api/metrics/processes`) — per-process aggregates
The backbone of any health/failure report. All GET. Common filters:
`workflow_version`, `process`, `status` (`COMPLETED|FAILED`), `window_hours` /
`window_days`, `limit`.
- `GET /running` — live counts of in-flight/queued tasks by process (the "what
  stage is the batch in" view)
- `GET /summary` — KPI cards: totals, success/failure/retry rates, worst processes
- `GET /failure-signatures` — failures grouped by `process` + `exit_code` +
  `error_action` (the "what's breaking and how" table)
- `GET /failures` — failure rate by process
- `GET /timeline?bucket=hour|day|week` — success/failed counts per bucket (spike
  vs steady-state)
- `GET /tasks` — individual task rows (run_name, task_hash, exit_code, `attempt`,
  wall/RSS). Filter to a process+status; `total` gives the count. `attempt`
  distribution tells you whether retries are recovering.

## Read-only vs. mutating (important for unattended runs)

Everything above is **GET / read-only** and safe to poll on a schedule. These
**mutate dispatch state** and must never fire in an unattended report —
gate them behind a human:
`POST /api/admin/reconcile-jobs`, `/reset-running`, `/requeue-dead-letter`,
`/close-run`, `/job-priority`, `/breakers/{cluster}/open|close`, and all `PATCH /api/workflows/*`.

## Quick recipes

```bash
API=https://nf-telemetry.seandavi.workers.dev

# Active workflows + their pks (pk is the {workflow_pk} in PATCH/job-summary)
curl -s "$API/api/workflows?status=active" | python3 -m json.tool

# AUTHORITATIVE job counts for workflow pk 12
curl -s "$API/api/workflows/12/job-summary" | python3 -m json.tool

# Anything stuck? (pending jobs with no daemon to claim them)
curl -s "$API/api/admin/dispatchability" | python3 -m json.tool

# Kick off newly-created work
curl -s -X POST -H "Authorization: Bearer $NF_OPERATOR_TOKEN" "$API/api/admin/reconcile-jobs"
```

## Gotchas

- **`/api/runs` returns the newest 50 by default.** It takes `limit` (up to 500),
  `offset`, `status` and `workflow_id`, and silently ignores anything else
  (`workflow_pk`, `revision`). `total` and `classification_counts` cover every match,
  not just the page.
- **Job-summary `running` ≠ number of `running` runs.** It counts jobs, and one run
  holds a batch of them. Use `/api/workflows/{pk}/job-summary` for job counts.
- **`{pk}` is the integer `id`, not the `workflow_id` string.** `cmgd_nextflow` is
  the workflow_id; its active 2.0.6 row is pk 12. Get the pk from
  `GET /api/workflows`.
- **`reconcile-jobs` is a cross-product of samples × *active* workflows.** Retire
  old revisions (`PATCH /{pk}/status {"status":"retired"}`) BEFORE reconciling or
  you double-dispatch every sample across both versions.
- **Dispatchability `stuck` often lists `nf_testing` (pk 1).** That's the dead
  `onclappc02` daemon — pre-existing, irrelevant to cmgd. Only act on
  `cmgd_nextflow` appearing there.
- JSONB status lives at `trace->>'status'`; if writing server SQL, bind the
  `.astext` expression once and reuse it (raw GROUP BY on the JSON path errors).

## Run classification (`classifyRun` in `cf/src/control-store.ts`)

`/api/runs` annotates each run with one of:
`queued` · `active` · `stalled` · `completed` · `failed` · `expired` · `wrapper-failed` · `ended-no-log`

Decision order: `wrapper_exit_code` non-zero → `wrapper-failed`; else claimed or submitted
with no heartbeat → `queued`; else non-terminal + last signal older than 15 min →
`stalled`, otherwise `active`; else terminal but no `.nextflow.log`
uploaded → `ended-no-log`. See `cmgd-triage` for what each means and what to do.
