---
name: cmgd-triage
description: >
  Diagnose failed, stuck, or log-less Nextflow runs in the cmgd telemetry
  system. Use when runs are failing, jobs are stuck pending, there are dead-letter
  jobs, a run shows wrapper-failed or ended-no-log, tasks ABORTED with no logs, or
  the user says "lots of failures" / "no logs coming back" / "why isn't it
  running". Walks classification → root cause → the right log to pull.
  Trigger words: failed, failure, stuck, DLQ, dead letter, wrapper-failed,
  ended-no-log, ABORTED, no logs, requeue, why did it die, triage, debug run.
---

# cmgd run triage

Diagnose why cmgd_nextflow runs fail or stall. Uses `telemetry-api` for all
queries. Start with `scripts/triage.py <run_name>` for a one-shot dump, or follow
the decision tree below.

## Step 0 — orient

```bash
API=https://nf-telemetry.seandavi.workers.dev
curl -s "$API/api/workflows?status=active" | python3 -m json.tool     # which pk is live
curl -s "$API/api/workflows/<pk>/job-summary" | python3 -m json.tool  # counts
curl -s "$API/api/admin/dispatchability" | python3 -m json.tool       # is it even being claimed
curl -s "$API/api/admin/breakers" | python3 -m json.tool             # is a cluster cut off after failed launches (#560)
curl -s "$API/api/runs?limit=80" | python3 -c 'import sys,json;from collections import Counter;r=json.load(sys.stdin)["runs"];print(Counter(x["classification"] for x in r))'
```

## Fleet health report (read-only, unattended-safe)

A "how's it going + what's failing" sweep that **mutates nothing** — safe to run
on a schedule with no human present. Do NOT call the Recovery POSTs below in an
unattended run. Cluster-side detail (`sacct`/`squeue`) needs SSH — see
`alpine-daemon` → **Cluster inventory**.

**Ready-made:** `scripts/health_report.py` runs this whole sweep, applies the
signal-vs-noise rules below, prints a report, and exits `0`=GREEN / `1`=ATTENTION
(a regression signal fired) / `2`=API unreachable — the natural hook for an LLM
deep-dive. Stdlib only. Beyond the API sweep it reports every active registration's
completions per 6h and ETA, unresolved dead letters by collection (flag: `--dlq-pct`,
3% of the collection's jobs), live runs older than 18h, failed or expired runs by cluster
in the newest 50, circuit breakers (flag: any not closed), and, with one read-only ssh
per cluster (`--clusters`, `--no-ssh` to skip), queue waits (flag: 24h median over
60 min) and each live run's `.nextflow.log`: more MARK_COMPLETE lines than the
server has completed = lost weblog events (#350), log idle over 60 min = possible
hang. The scheduled copy in `~/.local/share/cmgd-health/` is older; redeploying it
rotates the GitHub issue (post_github keys it on the report's first word + version). `scripts/run_daily_report.sh` wraps it for scheduling
(logs to `~/.cmgd-health/`, drops `attention-latest.txt` when non-green) and, via
`scripts/post_github.py`, publishes to a **per-(workflow, version) GitHub tracking
issue** in `seandavi/nextflow_telemetry`:

- **One issue per version** (`cmgd_nextflow 2.2.1 — fleet health`), auto-rotating
  when a new version goes active after a release (the old issue is closed with a
  pointer). The issue is that version's whole-rollout health record.
- **Body is rewritten each run** (status + rolling table + latest report) —
  editing an issue body does **not** notify: a silent daily heartbeat.
- **A comment is posted only on non-green or recovery**, `@`-mentioning on
  ATTENTION/ERROR — so notification volume == bad days. Toggle with `CMGD_GITHUB=0`;
  override `CMGD_REPO` / `CMGD_MENTION`. `gh` token in `~/.config/gh/hosts.yml`
  works headless.
- **A flipping `status:green|attention|error` label** is kept in sync each run
  (label edits don't notify) so the issue list / project board is scannable at a
  glance. Set `CMGD_PROJECT=<number>` to auto-add each new version-issue to a
  GitHub Project; group that board's Board view by **Labels** (view creation is
  UI-only). Current deployment: project 19, owner `seandavi`.

On the onclappc02-adjacent workstation the wrapper runs as the
`cmgd-health-report.timer` systemd **user** timer (daily 08:00 MT, linger on;
`systemctl --user list-timers`). The timer runs a stable copy under
`~/.local/share/cmgd-health/`, so **re-copy all three scripts there after editing
them here**. The manual recipe below is the same read-only sweep by hand:

```bash
API=https://nf-telemetry.seandavi.workers.dev
PK=$(curl -s "$API/api/workflows?status=active" | python3 -c 'import sys,json;print([w["id"] for w in json.load(sys.stdin) if w["workflow_id"]=="cmgd_nextflow"][0])')
V=$(curl -s "$API/api/workflows/$PK" | python3 -c 'import sys,json;print(json.load(sys.stdin)["version"])')

curl -s "$API/api/workflows/$PK/job-summary"                    # completion %, failed, dead_letter (authoritative)
curl -s "$API/api/admin/stats"                                  # global; watch dead_letter_unresolved trend
curl -s "$API/api/admin/dispatchability"                        # cmgd_nextflow must NOT be in stuck[]
curl -s "$API/api/daemons/"                                     # both cluster daemons: fresh last_seen_at
curl -s "$API/api/metrics/processes/running"                    # what stage the batch is in
curl -s "$API/api/metrics/processes/failure-signatures?workflow_version=$V&window_hours=24"
curl -s "$API/api/metrics/processes/timeline?workflow_version=$V&bucket=hour&window_hours=24"   # spike vs steady
# per suspect process, is the retry recovering? (failures by attempt)
curl -s "$API/api/metrics/processes/tasks?workflow_version=$V&process=<p>&status=FAILED&window_hours=24&limit=200"
```

Interpret failures against **Expected background failures** below before flagging
anything. `dead_letter_unresolved` in `/stats` is **global across all versions** —
compare to the active workflow's own `job-summary.dead_letter` to isolate the
current batch.

## Expected background failures (signal vs noise)

At 100k scale a few % of tasks fail-and-recover every hour. These are **normal**
— a daily report should NOT page on them:

- **metaphlan `*` exit 137 (OOM), action RETRY.** `bowtie2-align` OOM-killed
  (stderr: `bowtie2-align exited with value 137` + a downstream `BrokenPipeError`).
  Memory scales `N.GB * task.attempt`, so the retry gets more RAM and succeeds.
  **Healthy iff the failures are attempt-1 only** (check the `attempt` field). Page
  only if attempt-2+ failures appear (scaling not keeping up) or its DLQ grows.
- **metaphlan `*` exit 1, action RETRY.** Not OOM. Mostly a tempdir cleanup error
  on shared scratch (`OSError: [Errno 39] Directory not empty`) that recovers on
  retry. Exit 1 that is *not* retried leaves the sample without a profile, e.g.
  `no reads longer than 70 bp` (#299): `health_report.py` flags 10 or more of those
  per process (`--min-unknown`).
- **fasterq_dump exit 3 (SRA/ENA download).** Interrupted read download; retried,
  then per-sample `ignore`. Persistently-undownloadable accessions exhaust job
  retries → land in the **DLQ**. That's a *data* problem (withdrawn/embargoed
  accession), not a pipeline bug. Page only if the *rate* spikes (ENA/SRA outage)
  or one study is ~100% failing.
- **Baseline:** ~0.5–2%/hr steady task-failure is normal; a `timeline` spike
  usually tracks a stage transition into compute-heavy metaphlan/resistome — cross
  check `failure-signatures` before assuming an incident.

**Regression signals — DO investigate:** `resistome_kma_*` failing at all (fixed
2.2.1, expect 0); any process ~100% failing across many samples; a brand-new exit
code dominating a process; DLQ climbing fast; a cluster daemon with a stale
`last_seen_at`; `cmgd_nextflow` in `dispatchability.stuck`.

## Decision tree by classification

### `wrapper-failed` (wrapper_exit_code ≠ 0)
The Nextflow driver finished but exited non-zero — i.e. at least one task failed
and `errorStrategy = finish` let siblings drain before exit.
1. `GET /api/runs/{run_name}` → read `task_status_counts`. The signal is the small
   `FAILED` count amid many `COMPLETED` (e.g. `{COMPLETED:130, FAILED:1}` = the
   pipeline ran nearly to the end and died on one process).
2. Find the failing process, pull its task logs:
   `GET /api/task-logs/{run_name}/{task_hash}?log_type=command_err` (and
   `command_out` — kraken2/metaphlan report on **stdout**, so `.command.err` may be
   empty).
3. The `.nextflow.log` is attached on the `wrapper_exited` event when present.

### `ended-no-log` (terminal, but no `.nextflow.log` uploaded)
The driver died before/without uploading its log — usually the driver job itself
was killed, not a task.
- **Tasks ABORTED + 0 FAILED + no logs ⇒ the driver (wrapper) SLURM job was
  killed, classically OOM.** Do NOT look in telemetry for a failed task — there
  isn't one. Check SLURM directly (SSH to the right cluster — `alpine-daemon` →
  Cluster inventory for the `ssh` alias + user): `sacct -j <driver_jobid> --format=JobID,State,ExitCode,MaxRSS,ReqMem`. Exit `1:0` / `OUT_OF_MEMORY` → bump driver mem in the
  client yaml (`submission.defaults.mem`) and resubmit.

### `queued` (claimed or submitted, no heartbeat yet)
Read the run's `status`; the two cases differ:
- `claimed`: the daemon hasn't confirmed a submission, so this is not queue wait. The sweep
  returns the jobs to `pending` 5 min after `claimed_at`. If the run is still `claimed` well after
  that, check the sweep (**Deadlines and the sweep** below).
- `submitted`: look up its `executor_job_id` on the cluster with `squeue -j <executor_job_id>`.
  PENDING is queue wait, not a bug, for up to 7 days. RUNNING for more than a few minutes means
  the wrapper's heartbeats aren't arriving. If the job is gone, find out why with `sacct -j`; the run
  stays open until the 7-day deadline unless someone closes it (`close-run` below).

### `stalled` (non-terminal, last signal > 15 min old)
The sweep fails a run 10 min after its last heartbeat, so a run shouldn't get this far.
- `last_heartbeat_at` is set: either the sweep missed the run, or it moved the deadline out after
  an outage. Tell which before acting (**Deadlines and the sweep** below).
- `last_heartbeat_at` is null: Nextflow started but the wrapper never sent a heartbeat.
  Only the 7-day submit deadline applies. Check `squeue -j <jobid>` and the wrapper's
  captured stdout (`wrapper_output_log`).

### stuck `pending` (dispatchability says so)
No active daemon claims this workflow_id.
- Is the daemon up + heart-beating? `GET /api/daemons/`.
- Does the daemon's `dispatch.workflow_id` filter include this workflow?
- Ignore `nf_testing` in the stuck list — that's the retired onclappc02 daemon.

## Failure-mode ledger (`failure-mode` label)

One GitHub issue per distinct failure cause, open or closed:
`gh issue list --label failure-mode --state all`. Before calling a failure new,
match its stderr / log line against the **Fingerprint** blocks there.
New cause → file one with the same sections: Fingerprint (process, exit code,
log pattern, trigger), Cause, Fix (PR + version), Impact / recovery. Close when
fixed; closed issues stay in the ledger.

## Container / pipeline failure fingerprints (hard-won)

- **`manifest unknown` at image pull** → a biocontainer tag that doesn't exist.
  Verify the exact tag on quay.io before trusting it (RGI cost us this:
  `6.0.5--pyha8f3691_0` didn't exist; `6.0.5--pyh05cac1d_0` did). One bad tag
  fails the process at pull and (pre-`finish`) terminated the whole run.
- **"no <X> mapping/db found" when the file was definitely downloaded** → a
  `find <staged-symlink-dir>` that won't descend a symlink without `-L`. Nextflow
  stages `path` inputs as symlinks. Reference the file by known name instead of
  `find`-ing for it.
- **`unrecognized arguments` from a vendored `bin/` script** → the container bakes
  an OLDER copy of the same-named script into `/usr/local/bin`, which shadows the
  pipeline's `bin/` on PATH. Confirm with
  `docker run --rm <image> which <script>.py` and `--help`. Fix: rename the
  vendored script to something unique (e.g. `cmgd_*`).

## Deadlines and the sweep

Every open run has one deadline. A Cron Trigger on the Worker closes the overdue ones
every minute (`sweepDeadlines` in `cf/src/control-store.ts`). There is nothing to trigger by hand:
`/dispatch/requeue-expired`, `/admin/expire-stale-runs` and `/admin/heartbeat-watchdog`
do nothing and answer 200 with zeros, which looks like "nothing was stale".

| Run | Deadline | When it passes |
|---|---|---|
| `claimed`, no heartbeat | `claimed_at` + 5 min | run `expired`, jobs back to `pending`, no retry used |
| `submitted`, or `running` with no heartbeat | `submitted_at` + 7 days (`started_at` if it was never confirmed submitted) | run `failed`, jobs retried or dead-lettered |
| any, once it has a heartbeat | `last_heartbeat_at` + 10 min | run `failed`, jobs retried or dead-lettered |

The windows are `CLAIM_TTL_MINUTES`, `SUBMIT_BACKSTOP_HOURS` and `LIVENESS_MINUTES` in
`cf/wrangler.jsonc`. A closed run's `slurm_reason` says which deadline closed it.

**Inspect (read-only).** The API doesn't return the stored deadlines. Timestamps plus the windows
above give only a nominal estimate: after an outage the sweep moves the stored deadlines later
(`deadline.sweep.grace` below) and the timestamps don't show it.

```bash
for s in claimed submitted running; do
  curl -s "$API/api/runs?status=$s&limit=500" | python3 -c '
import sys, json
for r in json.load(sys.stdin)["runs"]:
    print(r["run_name"], r["status"], *(f"{k}={r[k]}" for k in ("claimed_at", "submitted_at", "started_at", "last_heartbeat_at")))'
done; date -u +now=%FT%TZ
```

With SQL access to the Worker's Postgres, read the stored deadlines:

```sql
select now() - last_swept_at as since_last_sweep from deadline_sweep;  -- healthy: about a minute or less
select run_name, status, claim_expires_at, submit_deadline, liveness_deadline from runs
 where least(claim_expires_at, submit_deadline, liveness_deadline) < now() - interval '2 minutes';  -- healthy: no rows
```

**A stored deadline is more than 2 min overdue, or a nominal one is and you have no SQL.** A nominal
deadline alone doesn't prove a missed sweep: look for the cause in the sweep logs before reporting it
or closing the run. Watch the Worker for a few minutes: `cd cf && npx wrangler tail`
(needs `CLOUDFLARE_API_TOKEN`, see `cf/README.md`). Each sweep is a `* * * * *` scheduled event;
one that finds nothing due, or only runs whose rows are locked, logs nothing else. `tail` shows
only new events; for earlier ones, search the Worker's logs in the Cloudflare dashboard.
- An event every minute, with no exception and none of the messages below: the trigger is firing, but
  that says nothing about your run. Its stored deadline may be later (look for an earlier
  `deadline.sweep.grace`), or another transaction may hold its row, in which case every sweep skips it
  without logging. Recheck the run after a few minutes. If it is still open and overdue and the logs
  don't explain it, have someone with SQL access read its stored deadline before you call it healthy
  or close it. A stored deadline that stays overdue here points to a locked row.
- No `* * * * *` event: the Cron Trigger isn't firing. It can take about 10 min to start after
  a deploy. Otherwise check the Worker's Cron Triggers in the Cloudflare dashboard.
- The event ends in an exception: usually the database. Check `GET /api/health/db`.
- `deadline.sweep.transition_failed <run>`: closing that run fails; the others still go through.
- `deadline.sweep` with `"skipped":true` every minute: another transaction holds the `deadline_sweep` row.
- `deadline.sweep.grace`: sweeps had stopped for over 10 min, so the first one back moved every
  deadline out by the gap. Those runs close later than the table says; that is intended. It is
  logged once, when sweeps resume, so look for it in the earlier logs.

Report a missing sweep; redeploying the Worker is the owner's call. To free one run
meanwhile, use `close-run` below.

## Recovery actions

**These mutate dispatch state — never run them in an unattended report.** Reserve
for a human-driven recovery; after any of them, confirm via `job-summary`. They need
the operator token (401 without it).

```bash
API=https://nf-telemetry.seandavi.workers.dev
export NF_OPERATOR_TOKEN=$(gcloud secrets versions access latest --secret=cdsci-nf-telemetry-v2-api-token --project=cdsci-infra)
op() { curl -s -X POST -H "Authorization: Bearer $NF_OPERATOR_TOKEN" -H "Content-Type: application/json" "$@"; }

op "$API/api/admin/requeue-dead-letter" -d '{"workflow_pk": <pk>}'   # DLQ → pending; also collection, job_ids; no body = every version's
op "$API/api/admin/close-run" -d '{"run_name": "<run_name>"}'        # one dead run the sweep hasn't closed
op "$API/api/admin/breakers/<cluster>/close"                         # cluster fixed: claim now, don't wait for the probe
op "$API/api/admin/reset-running?workflow_pk=<pk>"                   # last resort: all running AND failed jobs → pending
```
- `close-run`: first check with `squeue -j <executor_job_id>` that the driver job is gone; this
  doesn't cancel it. The run is marked `completed`, and its unfinished jobs use a retry or go to the DLQ.
- `reset-running` takes the jobs away from live runs too, so their samples get processed
  twice. Use it only when none of that workflow's runs is alive.

After requeue/reset, run `reconcile-jobs` is NOT needed (jobs already exist); the
daemon will reclaim on its next poll. Confirm via job-summary.

## Gotchas

- **`errorStrategy` is tiered, not plain `finish`.** Per-sample processes: retry
  OOM/kill (exit 137–140) up to 4×, else retry twice, then **`ignore`** — drop
  just that sample so its batch-mates finish. DB-setup and finalize processes
  (publish/manifest, MARK_COMPLETE) end in **`finish`** instead — a broken shared
  DB or failed publish must stop the run rather than silently corrupt output. Net:
  one bad per-sample task no longer aborts the batch, so `wrapper-failed` with a
  high `COMPLETED` count is "almost worked," not "catastrophe."
- Per-task `.command.out` (stdout) is uploaded since pipeline 2.0.1; before that,
  stdout-only tools (kraken2) were log-less. If a run predates 2.0.1, missing
  stdout is expected.
- A job is only `completed` when the `MARK_COMPLETE` sentinel process emits
  `status=COMPLETED`. All tasks green but no MARK_COMPLETE ⇒ job won't flip to
  completed.
