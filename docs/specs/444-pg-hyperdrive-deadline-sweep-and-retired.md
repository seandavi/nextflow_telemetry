# Spec #444: deadline sweep and retired-job archive as Cron Triggers

Issue: [#444](https://github.com/seandavi/nextflow_telemetry/issues/444). Parent:
[#381](https://github.com/seandavi/nextflow_telemetry/issues/381), plan of 2026-11-30. The
control plane stays in the Worker, on Hyperdrive and PlanetScale. Governing decision:
[ADR-0014](../adr/0014-control-plane-on-workers-hyperdrive-planetscale.md) §4 ("Loops become
Cron Triggers"), which amends 0013. 0007, 0010 and 0012 aren't touched. Blocked by #443
(merged as `82b2a3c`). M7 (#377) needs this step.

**Reference implementation.** ADR-0014 §3: `src/nextflow_telemetry/services/deadlines.py`
(`sweep_deadlines`), `services/retired_archive.py` (`RetiredJobArchive`) and
`services/transitions.py` (`expire_claim`). Spec #374
(`docs/specs/374-pg-migration-m4-deadline-sweep-with.md`) recorded their semantics and tests.
Where this spec says "as Python", the TypeScript does what that function does, with the same
SQL semantics.

**Schema.** No migration. The `planetscale` baseline `7f3c2a10` already has the singleton
`deadline_sweep (id smallint primary key, last_swept_at timestamptz null, check id = 1)`, the
three partial indexes `ix_runs_{claim_expires_at,submit_deadline,liveness_deadline}`, and
`ck_runs_one_deadline` / `ck_runs_terminal_closed`.

Checked while writing this spec (`cf/`, `npm ci`: wrangler 3.114.17, miniflare 3.20241230.0,
@cloudflare/vitest-pool-workers 0.5.41, pg 8.23.1, hono 4.13.2):
- **Miniflare 3 never fires Cron Triggers on its own.** `wrangler dev` warns "Miniflare 3 does
  not currently trigger scheduled Workers automatically. Use `--test-scheduled` to forward
  fetch triggers." With `--test-scheduled`, wrangler's dev-only middleware
  (`templates/middleware/middleware-scheduled.ts`) answers `GET /__scheduled?cron=<cron>` by
  awaiting the Worker's `scheduled(controller, env, ctx)` with `controller.cron = <cron>`. It
  runs before the Worker's own `fetch`, so the Hono auth middleware never sees it. The
  middleware isn't loaded by `wrangler deploy`.
- **`triggers` is inheritable in wrangler 3** (`triggers: inheritable(...)` in the config
  normalizer), so `env.staging` gets the top-level crons without repeating them.
- **`cloudflare:test` exports `createScheduledController({ cron, scheduledTime })`**, and
  `worker.scheduled(controller, env, ctx)` type-checks against `satisfies ExportedHandler<Env>`.
  `Pick<R2Bucket, "put">` accepts `env.STORE`. Checked with `tsc --noEmit` on a throwaway test
  file, deleted afterwards.
- `cf/src/util.ts` already has `gzip(string): Promise<ArrayBuffer>` and `ndjson(rows)`, which
  v2's archive used.

## Goal

1. **Deadline sweep, every minute** (`* * * * *`). It expires `claim_expires_at`,
   `submit_deadline` and `liveness_deadline` with `FOR UPDATE SKIP LOCKED`, applying Python's
   transitions:
   - an expired claim makes the run `expired`, and its claimed jobs go back to `pending`
     without using up a retry;
   - an expired submit backstop or liveness window fails the run. Its in-flight jobs retry
     within budget, or fail to the dead-letter queue.
2. **Outage grace.** The sweep records its time in `deadline_sweep.last_swept_at`. If the time
   since the previous sweep is longer than the liveness window, every open deadline is first
   pushed out by the gap.
3. **Retired-job archive, daily** (`0 6 * * *`, v2's schedule). It also runs on demand through
   `POST /admin/archive-retired?workflow_pk=`, which #443 removed. A retired version's jobs,
   with their dead letters, are written to R2 as gzipped NDJSON under v2's keys, and then
   deleted.
4. **The timer tier runs against the local Worker again.** The README, `justfile` comments,
   `cf/README.md` and CI (`contract.yml`, `CONTRACT_FAST_CLOCK_SECONDS`) agree on how
   (issue comment, left over from the #451 review, code-r2-1).
5. **Done when** (from the issue): the contract suite's deadline cases and #374's test cases
   pass against staging, including a simulated gap longer than the liveness window. See
   Departure 1 for how that's split between CI and staging.

## Non-goals

- **No Alembic migration and no Python change.** `services/deadlines.py`,
  `services/retired_archive.py` and the Python lifespan stay as they are until M10 (#380).
- **No new contract test.** `contract/test_timers.py` already covers claim expiry and liveness
  expiry with retry and to the DLQ.
- **No daily snapshot.** v2's cron also wrote a `ControlDO` snapshot to R2. ADR-0014 §9 makes
  PlanetScale PITR the recovery path instead.
- **No sweep over HTTP.** The deprecated no-ops (`/dispatch/requeue-expired`,
  `/admin/expire-stale-runs`, `/admin/heartbeat-watchdog`) stay no-ops.
- **#350 and #367 are unchanged** (see spec #374). A run whose wrapper keeps heartbeating keeps
  its liveness deadline moving. A heartbeat on a terminal run leaves its deadlines alone
  (`refreshLiveness` already guards that, #443).
- **`/admin/reset` clears `deadline_sweep`** (it is in `RESET_TABLES`), so a reset also forgets the
  last sweep and the next sweep applies no outage grace. Tests that sweep still delete the row in
  `beforeEach`, because the grace depends on its age within a file too.
- **No deploy by the implement stage** (see Rollout).

### Departures from the issue and the design record

1. **#374's tests run in CI against local Postgres. Staging gets the contract timer tier plus
   one manual gap check.** The issue asks for "#374's tests pass against staging". Those are
   Python tests of the Python sweep with an injected clock. Here they're ported to
   `cf/test/deadline-sweep.test.ts` and `cf/test/archive-retired.test.ts`, against the
   Worker's own code (§5). They run in `npm test`, locally and in CI's `v2-local` job.
   No HTTP route writes `deadline_sweep`, and onclappc02 can't reach PlanetScale. So the gap
   case on staging is a Cloud Shell `psql` step in Rollout, with a pass/fail check that
   discriminates: without the grace, the run fails on the next sweep; with it, it has exactly
   5 minutes left.
2. **The sweep's transaction shape differs from Python's.** Python ran one transaction with a
   savepoint per run. The Worker runs a short "tick" transaction, then one transaction per due
   run (§3). That keeps every transaction short under Hyperdrive's transaction-mode pooling,
   and uses no savepoints. `last_swept_at` is written in the tick, before the per-run work. A
   sweep whose per-run work fails still counts as a sweep, and those runs keep their deadlines
   for the next minute. Python left `last_swept_at` alone when the whole sweep failed. Here a
   failed tick (the database is down) writes nothing, which gives the same grace.
3. **The clock is the database's `now()`,** as every timestamp in #443. Python passed the
   service's clock.
4. **At most `SWEEP_RUNS_MAX = 500` runs per sweep.** The rest are taken the next minute. This
   bounds one cron invocation. Python had no cap.
5. **The interval rule is documented, not enforced.** Python refused to start when
   `DEADLINE_SWEEP_SECONDS × 2 > LIVENESS_MINUTES`, because then every sweep's own gap trips the
   grace and nothing ever expires. A deployed Worker sweeps every 60 s and can't see its trigger
   interval, so `LIVENESS_MINUTES` must stay at least 2 on a deployed Worker. The rule is a
   comment in `wrangler.jsonc` (§4). Locally the ticker fires every second, so 0.1 (6 s) is fine.
6. **The local timer tier is driven by a ticker.** Because Miniflare doesn't fire crons,
   `just v2-local` and CI start `wrangler dev --test-scheduled` and run a background loop that
   hits `/__scheduled?cron=*+*+*+*+*` once a second.
7. **Archive behavior follows Python, not v2, in one way:** the in-flight check runs before
   every chunk, inside that chunk's transaction, with the workflow row locked. v2 checked once
   per version. Keys, chunk size, line order and the "R2 first, then delete" rule are v2's.

## Design

### 1. Files

| File | Change |
|---|---|
| `cf/src/control-store.ts` | `SweepResult`, `ArchiveResult`, `SWEEP_CRON`, `ARCHIVE_CRON`, constants; `ControlStore.sweepDeadlines`, `ControlStore.archiveRetiredJobs`, private `expireClaim` |
| `cf/src/index.ts` | imports the cron constants; a `scheduled` handler on the default export; `POST /admin/archive-retired` restored; comment on the deprecated no-ops updated |
| `cf/wrangler.jsonc` | top-level `"triggers": { "crons": ["* * * * *", "0 6 * * *"] }` with its comment |
| `cf/test/deadline-sweep.test.ts` | **new** (§5) |
| `cf/test/archive-retired.test.ts` | **new** (§5) |
| `cf/test/lifecycle.test.ts` | header comment only: expiry is covered in `deadline-sweep.test.ts` |
| `justfile` | `v2-local` adds `--test-scheduled` and the ticker; comments on `v2-local` and `contract` |
| `.github/workflows/contract.yml` | `v2-local` job: ticker, `--test-scheduled`, `CONTRACT_FAST_CLOCK_SECONDS: "20"` |
| `README.md` | the "HTTP contract suite" block (§6) |
| `cf/README.md` | Commands, the Timers paragraph, Endpoint status (§6) |

No new dependency, env var, secret or binding. `STORE` (R2) and `HYPERDRIVE` already exist, and
the deadline values come from the existing `CLAIM_TTL_MINUTES`, `SUBMIT_BACKSTOP_HOURS` and
`LIVENESS_MINUTES` vars through `deadlinePolicy(env)`.

### 2. Constants and types (`cf/src/control-store.ts`)

Add next to the existing constants:

```ts
const CLAIM_EXPIRED_REASON = "claim expired without submitted confirmation";
const BACKSTOP_REASON = "no wrapper activity within submit backstop";
const LIVENESS_REASON = "presumed dead: heartbeats stopped";
/** Runs one sweep takes at most; the rest wait for the next minute. */
const SWEEP_RUNS_MAX = 500;
/** Jobs per archive object, as v2. */
export const ARCHIVE_CHUNK = 5_000;

export interface SweepResult {
  skipped: boolean;            // another sweep holds the deadline_sweep row
  gap_seconds: number | null;  // since the previous sweep; null on the first
  shifted: number;             // runs whose deadlines the outage grace pushed out
  expired_claims: number;
  backstop_failures: number;
  liveness_failures: number;
  errors: number;              // runs whose transition threw; they keep their deadline
}

export interface ArchiveResult {
  workflows_archived: number;
  jobs_archived: number;
}
```

The three reasons are Python's strings. The contract checks `"presumed dead"` in `slurm_reason`.
Import `gzip` and `ndjson` from `./util`.

### 3. `ControlStore.sweepDeadlines(limit = SWEEP_RUNS_MAX): Promise<SweepResult>`

It runs its own transactions, so the caller doesn't wrap it. It uses `this.policy.livenessSeconds`.

**Tick** (one `tx`):
1. `insert into deadline_sweep (id) values (1) on conflict (id) do nothing`
2. ```sql
   select extract(epoch from now() - last_swept_at)::float8 as gap_seconds,
          coalesce(now() - last_swept_at > make_interval(secs => $1::float8), false) as outage
     from deadline_sweep where id = 1 for update skip locked
   ```
   with `$1 = livenessSeconds`. If no row comes back, another sweep holds it: return
   `{ skipped: true, gap_seconds: null, shifted: 0, …zeros }`.
3. If `outage`:
   ```sql
   update runs r
      set claim_expires_at  = r.claim_expires_at  + (now() - d.last_swept_at),
          submit_deadline   = r.submit_deadline   + (now() - d.last_swept_at),
          liveness_deadline = r.liveness_deadline + (now() - d.last_swept_at)
     from deadline_sweep d
    where d.id = 1 and num_nonnulls(r.claim_expires_at, r.submit_deadline, r.liveness_deadline) > 0
   ```
   `shifted` is its `rowCount`. Null plus an interval stays null. The shift is computed entirely
   in SQL, so it's exact to the microsecond, and a run keeps exactly the time it had left at the
   previous sweep. This `UPDATE` waits on row locks instead of skipping them, so no open run
   misses the shift.
4. `update deadline_sweep set last_swept_at = now() where id = 1`
5. ```sql
   select run_name from runs
    where claim_expires_at <= now() or submit_deadline <= now() or liveness_deadline <= now()
    order by run_name limit $1
   ```
   These are the due runs. `now()` is the tick's transaction time, after any shift.

**Per due run** (one `tx` each, in order). Catch any error, `console.error("deadline.sweep.transition_failed", runName, err)`,
add 1 to `errors`, and go on with the next run:
1. ```sql
   select claim_expires_at <= now() as claim_due, submit_deadline <= now() as submit_due,
          liveness_deadline <= now() as liveness_due
     from runs
    where run_name = $1
      and (claim_expires_at <= now() or submit_deadline <= now() or liveness_deadline <= now())
    for update skip locked
   ```
   If no row comes back, another transaction holds the run, or a heartbeat moved its deadline
   since the tick. Skip it; the next sweep sees it again.
2. `ck_runs_one_deadline` means exactly one of the three is true:
   - `claim_due` → `this.expireClaim(runName)`; `expired_claims += 1`;
   - `submit_due` → `this.close(runName, "failed", BACKSTOP_REASON)`; `backstop_failures += 1`;
   - `liveness_due` → `this.close(runName, "failed", LIVENESS_REASON)`; `liveness_failures += 1`.
3. **Disarm:** `update runs set claim_expires_at = null, submit_deadline = null, liveness_deadline = null where run_name = $1`.
   That's RunDO's `deleteAll()` after every alarm, as Python does. It matters when the
   transition was a no-op, for example a claim deadline on a run that's no longer `claimed`.
   Otherwise the row would be selected on every sweep. The counters count the branch taken,
   no-op or not, as Python does.

`close` is #443's private terminal write. It locks the run row (already locked here), then the
jobs, then `dead_letter`, so the lock order stays runs → jobs → dead_letter.

**`private async expireClaim(runName: string): Promise<boolean>`** (Python `expire_claim`), inside
the caller's transaction:
1. ```sql
   update runs set status = 'expired', completed_at = now(), slurm_reason = $2,
          claim_expires_at = null, submit_deadline = null, liveness_deadline = null
    where run_name = $1 and status = 'claimed'
   ```
   with `$2 = CLAIM_EXPIRED_REASON`. Zero rows → return false.
2. `update jobs set status = 'pending', run_name = null where run_name = $1 and status = 'claimed'`.
   `retry_count` doesn't change. Return true.

### 4. `ControlStore.archiveRetiredJobs(bucket, workflowPk, chunk = ARCHIVE_CHUNK): Promise<ArchiveResult>`

Signature: `archiveRetiredJobs(bucket: Pick<R2Bucket, "put">, workflowPk: number | null, chunk: number = ARCHIVE_CHUNK)`.
The callers pass `env.STORE`. `chunk` is a parameter so the test can use 2.

1. **Targets:** `select id from workflows where status = 'retired' and ($1::int is null or id = $1) order by id`.
   A pk that isn't retired, or doesn't exist, gives no targets and `{0, 0}`.
2. For each `pk`, set `n = 0` and loop. Each chunk is its own `tx`:
   1. `select id from workflows where id = $1 and status = 'retired' for update`. No row means
      the version was re-activated: stop this `pk`. The lock makes a concurrent
      `PATCH /workflows/{pk}/status` wait for the chunk.
   2. `select exists(select 1 from jobs where workflow_pk = $1 and status in ('claimed','submitted','running')) as busy`.
      If it's true, stop this `pk`; tomorrow's run gets it. Retiring doesn't cancel in-flight runs.
   3. `select * from jobs where workflow_pk = $1 order by id limit $2 for update`. If it's empty, stop.
   4. `select * from dead_letter where job_id = any($1::int[])` with the chunk's ids.
   5. `key = \`archive/jobs/${pk}/${new Date().toISOString().replace(/[:.]/g, "")}-${n}.ndjson.gz\``.
      That's v2's key, for example `archive/jobs/7/2026-12-01T060000123Z-0.ndjson.gz`.
   6. `await bucket.put(key, await gzip(ndjson([...jobs, ...deadLetters])))`. Job lines come
      first, then dead-letter lines, as v2. `pg` returns `timestamptz` as `Date`, which
      `JSON.stringify` writes as ISO 8601. **R2 first:** if the put throws, the transaction rolls
      back, nothing is deleted, and the error propagates.
   7. `delete from dead_letter where job_id = any($1::int[])`, then `delete from jobs where id = any($1::int[])`.
   8. After the commit, `n += jobs.length`.

   When `n > 0`, add 1 to `workflows_archived` and `n` to `jobs_archived`.
3. Return the result.

A failure between the put and the commit leaves a duplicate object on the next run, never lost
rows. That's v2's trade. `runs` rows are never deleted.

### 5. `cf/src/index.ts`

**Crons:** defined in `cf/src/control-store.ts` and imported by `index.ts`, because workerd rejects
a non-handler export from the main module (it may export only handlers).

```ts
// cf/src/control-store.ts
/**
 * wrangler.jsonc `triggers.crons`: the deadline sweep and the daily retired-job archive (ADR-0014 §4).
 * They live here, not in index.ts: workerd rejects a non-handler export from the main module.
 */
export const SWEEP_CRON = "* * * * *";
export const ARCHIVE_CRON = "0 6 * * *";
```

**Default export:**

```ts
export default {
  fetch: app.fetch,
  async scheduled(controller, env, _ctx) {
    const client = await connect(env);
    try {
      const store = new ControlStore(client, deadlinePolicy(env));
      if (controller.cron === SWEEP_CRON) {
        const r = await store.sweepDeadlines();
        if (r.shifted) console.warn(JSON.stringify({ event: "deadline.sweep.grace", gap_seconds: r.gap_seconds, shifted: r.shifted }));
        if (r.skipped || r.expired_claims || r.backstop_failures || r.liveness_failures || r.errors) {
          console.log(JSON.stringify({ event: "deadline.sweep", ...r }));
        }
      } else if (controller.cron === ARCHIVE_CRON) {
        console.log(JSON.stringify({ event: "retired_archive.done", ...(await store.archiveRetiredJobs(env.STORE, null)) }));
      } else {
        console.error(`scheduled: unknown cron '${controller.cron}'`);
      }
    } finally {
      await client.end().catch(() => {});
    }
  },
} satisfies ExportedHandler<Env>;
```

An error from either job propagates, so Cloudflare records the invocation as failed. The next
minute retries the sweep, and the next day retries the archive. The Worker has
`observability.enabled`, so these lines are searchable in Workers Logs.

**Route**, next to `/admin/requeue-dead-letter`:

```ts
api.post("/admin/archive-retired", describeRoute({ summary: "Archive retired versions' jobs to R2 now instead of at the daily 06:00 UTC cron (?workflow_pk=)", tags: ["admin"], responses: { "200": { description: "OK" }, "422": { description: "workflow_pk is not an integer" } } }), async (c) => {
  const pk = c.req.query("workflow_pk");
  if (pk !== undefined && !/^\d+$/.test(pk)) return c.json({ detail: "workflow_pk must be an integer" }, 422);
  return c.json(await (await store(c)).archiveRetiredJobs(c.env.STORE, pk === undefined ? null : Number(pk)));
});
```

- **Path, method and query** are v2's.
- **Response:** 200 `{"workflows_archived": int, "jobs_archived": int}`.
- **Auth:** the bearer token. The route isn't in `authExempt`, so it's 401 without the token and
  503 while `API_TOKEN` is unset.
- **Errors:** an R2 failure is a 500, and nothing is deleted.

The comment above the deprecated no-ops becomes: "Both of these were cron-driven sweeps in v1.
The `* * * * *` Cron Trigger does it now (`scheduled`, below), so they have nothing to do. They're
kept so existing crontabs and scripts don't 404."

### 6. Config, local loop, CI and docs

**`cf/wrangler.jsonc`**, top level, after `hyperdrive`:

```jsonc
  // Cron Triggers (ADR-0014 §4, #444): the deadline sweep every minute, the retired-job archive
  // daily at 06:00 UTC. env.staging inherits them. LIVENESS_MINUTES must stay at least 2 (twice
  // the sweep interval), or every sweep's own gap trips the outage grace and nothing expires.
  // `wrangler dev` never fires them; `just v2-local` runs it with --test-scheduled and a
  // once-a-second ticker on /__scheduled.
  "triggers": { "crons": ["* * * * *", "0 6 * * *"] },
```

**`justfile`**, `v2-local`. Comment and recipe:

```make
# Local v2 for the contract suite (#372): miniflare, no Cloudflare credentials,
# 6 s claim TTL and liveness, no catalog proxy. Miniflare never fires Cron Triggers, so a
# ticker hits wrangler's /__scheduled once a second (--test-scheduled) and the deadline sweep
# runs every second (#444). Same flags as .github/workflows/contract.yml.
v2-local: worker-db
	(while sleep 1; do curl -s -o /dev/null --max-time 5 'http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*' || true; done) & \
	  ticker=$!; trap 'kill $ticker' EXIT; \
	  cd cf && npx wrangler dev --ip 127.0.0.1 --port 8787 --test-scheduled \
	  --var CLAIM_TTL_MINUTES:0.1 --var LIVENESS_MINUTES:0.1 --var CATALOG_URL: --var API_TOKEN:contract-token
```

The justfile's shell is `bash -eu -o pipefail -c`, and the backslash-joined lines run as one
`bash -c`. `+` decodes to a space in `searchParams`, so `controller.cron` is `* * * * *`.

The `contract` recipe doesn't change. Its comment becomes: "HTTP contract suite against a
running target; defaults match `just v2-local`. An empty fast_clock leaves the timer tier
skipped; just has no named recipe arguments, so pass all three positionally. Both `v2-local`
and `pg-local` fire every deadline within 20 s."

**`.github/workflows/contract.yml`**, job `v2-local`:
- In "Start local v2", add `--test-scheduled` to the `wrangler dev` line. Before the health
  poll, start the ticker:
  ```bash
  (while sleep 1; do curl -s -o /dev/null --max-time 5 'http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*' || true; done) > /dev/null 2>&1 &
  ```
  Change the step name to "Start local v2 and the cron ticker (flags match `just v2-local`)".
- In "Contract suite", replace the `# #444 restores …` comment with
  `CONTRACT_FAST_CLOCK_SECONDS: "20"`, the same as `pg-local`.
- No other change. `pg-local` doesn't change.

**`README.md`**, "HTTP contract suite": the block keeps the bare `just contract`, which is now
right again. The first sentence after the heading stays. Change the `v2-local` comment to
`# terminal A: local Worker, 6 s claim and liveness deadlines, swept every second`, and the
`just contract` comment to `# terminal B: the whole suite, timers included`.

**`cf/README.md`**:
- **Commands:** `just contract   # contract suite against just v2-local, timers included`.
- **The Timers paragraph** (the sentence "Deadline expiry is a Cron Trigger sweep from #444;
  until then …"): replace it with "Deadline expiry is the `* * * * *` Cron Trigger sweep: it
  takes due rows with `SKIP LOCKED`, and if more than `LIVENESS_MINUTES` passed since the last
  sweep (`deadline_sweep.last_swept_at`), it first pushes every open deadline out by the gap.
  So a deadline fires up to a minute late."
- **Endpoint status:** `/admin/archive-retired` becomes "full: archives retired versions'
  jobs to `archive/jobs/<pk>/` (also the `0 6 * * *` Cron Trigger)". The deprecated row says
  "expiry is the `* * * * *` Cron Trigger".

### 7. Tests

Both new files call `resetDb()` in `beforeAll`, and `sql("delete from deadline_sweep")` in
`beforeEach`. They build a store on their own client:
`const client = await connect(env); const store = new ControlStore(client, deadlinePolicy(env));`,
and end it in `afterEach`. `deadlinePolicy(env)` gives 300 s, 168 h and 600 s from
`wrangler.jsonc`. Seed through HTTP with `support.ts` (`post`, `weblog`, `runEvent`), and move
deadlines with `sql`. Each test uses its own workflow id and collection, and claims with
`{ limit, workflow_id }`.

Local helper in `deadline-sweep.test.ts`:
`seedRun(name: string, stage: "claimed" | "submitted" | "running", maxRetries = 1, samples = 1): Promise<{ runName: string; pk: number; tags: string[] }>`.
It registers workflow `name` (`collections: [name]`, `max_retries: maxRetries`), registers
`samples` samples into collection `name`, reconciles, claims with `workflow_id: name`, and then:
- for `submitted`, `POST /api/dispatch/submitted`;
- for `running`, also weblog `started` and a `heartbeat` run event, so that only
  `liveness_deadline` is set.

**`cf/test/deadline-sweep.test.ts`** (the #374 cases, ported):

| Test | Setup | Expect |
|---|---|---|
| `claim expiry requeues without burning a retry` | claimed; `claim_expires_at = now() - 1 s` | run `expired`, `slurm_reason` = claim reason, `completed_at` set, no deadlines; job `pending`, `run_name` null, `retry_count` 0; `expired_claims` 1 |
| `an unexpired deadline is left alone` | claimed, untouched | nothing changes; all counters 0 |
| `liveness expiry retries within budget` | running, `max_retries` 1; `liveness_deadline = now() - 1 s` | run `failed`, reason contains `presumed dead`; job `pending`, `retry_count` 1; no `dead_letter` row |
| `liveness expiry dead-letters` | running, `max_retries` 0 | job `failed` with `failed_at`/`failure_reason`; one unresolved `dead_letter` row with the run name and the reason |
| `backstop expiry fails the run` | submitted; `submit_deadline = now() - 1 s` | run `failed` with the backstop reason; jobs swept the same way; `backstop_failures` 1 |
| `a failed run keeps its completed jobs` | running, 2 samples; `MARK_COMPLETE` for one tag; then liveness expiry | that job stays `completed` |
| `outage grace pushes open deadlines out by the gap` | one run per stage. `insert into deadline_sweep values (1, now() - interval '2 hours')`, then set each run's single deadline to `(select last_swept_at from deadline_sweep) + interval '5 minutes'` (claimed: `'1 minute'`) | `shifted` 3; nothing expires; each run's `(deadline - (select last_swept_at from deadline_sweep))::text` is `00:05:00` (claimed: `00:01:00`); `gap_seconds` ≈ 7200 |
| `the shifted deadline still fires` | continuing: `last_swept_at = now() - 30 s`, the running run's `liveness_deadline = now() - 1 s` | `shifted` 0; that run `failed` |
| `a gap within the liveness window does not shift` | `last_swept_at = now() - 9 minutes`; claim deadline `now() - 1 s` | `shifted` 0; claim expired |
| `the first sweep does not shift` | no `deadline_sweep` row | `gap_seconds` null; `shifted` 0; afterwards `last_swept_at` is not null |
| `a concurrent sweep is skipped` | second client: `begin; select 1 from deadline_sweep where id = 1 for update` (row inserted first); an expired claim | `skipped` true; run still `claimed`; second client `rollback` |
| `a locked run is skipped until released` | expired claim; second client holds `select 1 from runs where run_name = $1 for update` | first sweep: `expired_claims` 0, run `claimed`; after `rollback`, next sweep expires it |
| `a no-op transition disarms the deadline` | submitted run; `submit_deadline = null, claim_expires_at = now() - 1 s` | status stays `submitted`; all deadlines null |
| `a failing transition is isolated` | two runs with expired liveness; `vi.spyOn(store as any, "close")` throws for one run name and calls through otherwise | `errors` 1; that run keeps its deadline and stays `running`; the other is `failed` |
| `the per-sweep cap leaves the rest for the next sweep` | three expired claims; `sweepDeadlines(2)` | 2 expired, then 1 on the next call |
| `scheduled() runs the sweep on the minute cron` | expired claim; `worker.scheduled(createScheduledController({ cron: SWEEP_CRON }), env, ctx)`, then `waitOnExecutionContext(ctx)` | run `expired` |
| `scheduled() ignores an unknown cron` | expired claim; cron `"0 0 * * *"` | run still `claimed` |

The second client in the lock tests is a `pg` `Client` on `env.HYPERDRIVE.connectionString`,
opened and ended inside the test.

**`cf/test/archive-retired.test.ts`** (v2's removed lifecycle tests and #374's archive cases):

| Test | Setup | Expect |
|---|---|---|
| `archives a retired version's jobs and dead letters, then deletes them` | workflow `max_retries` 0, 3 samples; claim 2, submitted, `started`, `MARK_COMPLETE` for the first job's `sample_id`, `completed` (so one completed job, one failed and dead-lettered, one pending); `PATCH /api/workflows/{pk}/status` → `retired` (deletes the pending job) | `POST /api/admin/archive-retired` → `{workflows_archived: 1, jobs_archived: 2}`; one object under `archive/jobs/{pk}/`, named `…-0.ndjson.gz`; gunzipped (`DecompressionStream("gzip")`), it has 2 job lines (`workflow_pk === pk`, one `completed`) and then 1 dead-letter line (`job_id` set); no `jobs` or `dead_letter` rows left for `pk`; another, active workflow's jobs are untouched |
| `skips a version with jobs in flight until they land` | claim 1, then retire | first archive `{0, 0}`; set `claim_expires_at = now() - 1 s`, `store.sweepDeadlines()`, archive again → `{1, 1}` |
| `active and unknown versions are untouched` | an active workflow with jobs | `?workflow_pk=<active>` and `?workflow_pk=999999` → `{0, 0}`; its jobs remain |
| `writes one object per chunk` | 5 samples, reconcile; `sql("update workflows set status = 'retired' where id = $1")`, which keeps the 5 pending jobs; `store.archiveRetiredJobs(env.STORE, pk, 2)` | `{1, 5}`; three keys ending `-0.ndjson.gz`, `-2.ndjson.gz` and `-4.ndjson.gz` |
| `a failed put keeps every row` | as above; `store.archiveRetiredJobs({ put: async () => { throw new Error("r2 down") } }, pk)` | rejects with `r2 down`; the job and dead-letter counts are unchanged |
| `the route needs the bearer token and validates workflow_pk` | — | no header → 401; `?workflow_pk=abc` with the token → 422; with the token → 200 and both fields are numbers |
| `scheduled() runs the archive on the 06:00 cron` | a retired version with pending jobs (`sql` retire) | `worker.scheduled(createScheduledController({ cron: ARCHIVE_CRON }), env, ctx)` → its jobs are gone and an object exists |

**`cf/test/lifecycle.test.ts`:** only the header comment changes, to "Deadline expiry is the cron
sweep's (deadline-sweep.test.ts); here the transitions only set and clear the deadline
columns." The `openapi.test.ts` coverage check picks up the restored route through its
`summary`.

### Callers

None change. Nothing outside `cf/` calls `/admin/archive-retired`. `nf-client`, the run wrapper,
the weblog reporter, `etl/`, the frontend and `health_report.py` see the same routes and shapes.
What callers notice is behavioral: on staging, and on production after M8, abandoned claims
and dead runs now close on their own, as they did on v2.

### Notes for later steps (not built here)

- **M8 (#378): the switchover gap.** After `v2_import` loads production, set
  `insert into deadline_sweep (id, last_swept_at) values (1, :exported_at) on conflict (id) do update set last_swept_at = excluded.last_swept_at`.
  The first cron after the production deploy then pushes every imported deadline out by the
  switchover gap, if that gap is longer than the liveness window. That was spec #374's note
  for M6/M8, and it still holds. Without it, the first sweep treats the database as never swept
  (no shift) and fails every running run whose imported liveness deadline has passed.
- **M10 (#380):** delete `services/deadlines.py` and `services/retired_archive.py` with the
  rest of the Python service.

## Acceptance criteria

- [ ] `cf/wrangler.jsonc` has `"triggers": { "crons": ["* * * * *", "0 6 * * *"] }` at the top
      level, with the §6 comment, and `env.staging` doesn't override it.
- [ ] The default export has `scheduled`. `SWEEP_CRON` runs `sweepDeadlines`, `ARCHIVE_CRON`
      runs `archiveRetiredJobs(env.STORE, null)`, and any other cron does nothing.
- [ ] Every test in `cf/test/deadline-sweep.test.ts` and `cf/test/archive-retired.test.ts`
      (§7) passes, and so does the rest of `npm test`.
- [ ] No source under `cf/src` contains `SAVEPOINT`, `PREPARE`, `pg_advisory`, `LISTEN`, or a
      `name:` key on a `query` config.
- [ ] `POST /api/admin/archive-retired` answers 401 without the token, 422 for a non-integer
      `workflow_pk`, and 200 `{workflows_archived, jobs_archived}` otherwise.
- [ ] `cd cf && npm run typecheck` passes.
- [ ] Against `just v2-local`, a bare `just contract` passes with the timer tier **running**:
      `contract/test_timers.py` shows 3 passed, not skipped.
- [ ] CI: the `v2-local` job runs the contract suite with `CONTRACT_FAST_CLOCK_SECONDS: "20"`
      and passes. `pg-local` passes unchanged.
- [ ] `README.md`, the `justfile` comments, `cf/README.md` and `contract.yml` all describe the
      same local timer setup: `--test-scheduled` plus a once-a-second ticker, and fast clock 20.
      No `#444` "until" or "skipped" wording is left in them
      (`grep -rn "until #444\|#444 restores\|skipped until" README.md justfile cf/README.md .github/workflows/contract.yml`
      is empty).
- [ ] `npx wrangler deploy --dry-run --outdir <tmp>` and the same with `--env staging` succeed.
- [ ] `uv run pytest` and `uv run mypy src/nextflow_telemetry` pass. No Python source changes.
- [ ] Before merge (Rollout, not the implement stage): the contract suite, timer tier included,
      passes against the staging Worker, and the staging gap check passes.

## Test plan

Implement stage, local only:

```bash
just worker-db
cd cf && npm ci && npm run typecheck && npm test && cd ..
just v2-local &                       # in another terminal: wrangler dev + the ticker
just contract                         # timers included; test_timers.py must show 3 passed
uv run pytest && uv run mypy src/nextflow_telemetry
d=$(mktemp -d) && (cd cf && npx wrangler deploy --dry-run --outdir "$d" && npx wrangler deploy --dry-run --env staging --outdir "$d")
uvx --from actionlint-py actionlint .github/workflows/contract.yml
```

On onclappc02, use `$TMPDIR` (`/data/davsean/tmp`), not `/tmp`, for `--outdir`. Port 55433 must
be free for `just worker-db`.

## Rollout (Sean, or an operator he approves; not the implement stage)

1. From the branch: `cd cf && npx wrangler deploy --env staging`. The deploy output lists both
   crons under the staging Worker's triggers.
2. **Contract suite with timers against staging**, which uses the real deadline values (5 min
   claim, 10 min liveness, swept every minute):
   ```bash
   CONTRACT_BASE_URL=https://nf-telemetry-staging.seandavi.workers.dev \
   CONTRACT_DISPOSABLE_HOST=nf-telemetry-staging.seandavi.workers.dev CONTRACT_ALLOW_WRITES=1 \
   CONTRACT_FAST_CLOCK_SECONDS=780 \
   CONTRACT_TOKEN="$(gcloud secrets versions access latest --secret cdsci-nf-telemetry-staging-api-token --project cdsci-infra)" \
   uv run pytest contract -v
   ```
   780 s is the 10-minute liveness window, plus up to a minute to the next cron, plus slack. The
   timer tier takes about 30 minutes.
3. **Gap check on staging.**
   1. From onclappc02, start a silent run, with `TOKEN` set to the staging API token:
      ```bash
      uv run python - <<'EOF'
      import os, httpx
      from contract.support import registration, run_event, start_run
      base = "https://nf-telemetry-staging.seandavi.workers.dev"
      api = httpx.Client(base_url=f"{base}/api/", headers={"Authorization": f"Bearer {os.environ['TOKEN']}"}, timeout=30)
      edge = httpx.Client(base_url=f"{base}/", timeout=30)
      registration(api, "gap444", max_retries=1)
      run = start_run(api, edge, "gap444")["run_name"]
      assert run_event(edge, run, {"type": "heartbeat"}).status_code == 201
      print(run)
      EOF
      ```
   2. In Cloud Shell, open `psql` on the staging database (URL from GSM
      `cdsci-nf-telemetry-staging-database-url`) and simulate a 30-minute outage. The run had
      5 minutes left when the "last sweep" ran:
      ```sql
      begin;
      update deadline_sweep set last_swept_at = now() - interval '30 minutes' where id = 1;
      update runs set liveness_deadline = now() - interval '25 minutes' where run_name = :'run';
      commit;
      ```
   3. Wait for the next minute and check:
      `select r.status, r.liveness_deadline - d.last_swept_at from runs r, deadline_sweep d where r.run_name = :'run';`
      **Pass:** `running | 00:05:00`. **Fail:** `failed`, which means the grace didn't shift it.
   4. About 6 minutes later, `GET /api/runs/<run>` shows `failed` with `presumed dead`.
   Post the results of steps 2 and 3 on #444.
4. Merge. As in #443, the production Worker isn't deployed until M8 (#378).

## Risks

- **A deployed `LIVENESS_MINUTES` below 2 silently stops all expiry** (Departure 5). Every
  sweep then shifts instead of expiring, and logs `deadline.sweep.grace` each minute. Both
  `wrangler.jsonc` blocks set 10. The comment is the guard.
- **Cron lateness.** Deadlines fire up to about a minute late, plus Cloudflare's scheduling
  jitter. The contract's staging fast clock (780 s) allows for it.
- **Cron limits.** One sweep is at most 500 runs of about 6 statements each, mostly I/O wait.
  The archive is about 16 chunks for a 76k-job version. Check the invocation's CPU and wall
  time in Workers Logs during M7. If a sweep runs past a minute, the next one overlaps it
  safely: the tick's `SKIP LOCKED` and the per-run re-check keep them apart.
- **Events lost during a database outage turn into liveness failures** (ADR-0014
  Consequences). The grace covers heartbeats nobody could receive. It doesn't bring back a lost
  `MARK_COMPLETE`, so that job retries.
- **The R2 key layout is v2's.** `archive/jobs/` objects from v2 and from this code share a
  prefix and format. Nothing reads them today.
- **First sweep on staging after deploy.** Runs left open on `nf_telemetry_staging` since #443
  have deadlines in the past, and the first sweep closes them all. That's expected on staging.
  On production, M8 sets `last_swept_at` first (Notes).
- **The ticker is dev-only.** `/__scheduled` exists only under `wrangler dev --test-scheduled`.
  A deployed Worker answers it through the normal router: a 404 for a GET, with no sweep.
