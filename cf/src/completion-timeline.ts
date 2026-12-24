/**
 * Jobs completed and jobs left per UTC day under the active workflow versions (#117).
 *
 * One statement, one pass over `jobs`: Postgres reduces it to a few groups per day and
 * `completionTimeline` works out the running totals here. The database is shared and small, so
 * a new number belongs in this statement, not in another query.
 */
const DAY_MS = 86_400_000;

/** $1 = the Worker's now, $2 = days in the window. Day columns count back from today: 0 is today, $2 is any day before the window. */
export const COMPLETION_TIMELINE_SQL = `
  select j.status,
         least(t.today - (j.created_at at time zone 'UTC')::date, $2::int) as created_ago,
         case j.status
           when 'completed' then least(t.today - (j.completed_at at time zone 'UTC')::date, $2::int)
           when 'failed'    then least(t.today - (j.failed_at at time zone 'UTC')::date, $2::int)
         end as closed_ago,
         count(*) as n,
         count(*) filter (where j.status = 'completed' and j.completed_at > t.now - interval '24 hours') as last_24h,
         count(*) filter (where j.status = 'completed' and j.completed_at > t.now - interval '48 hours'
                            and j.completed_at <= t.now - interval '24 hours') as prior_24h,
         count(*) filter (where j.status = 'completed' and j.completed_at > t.now - interval '7 days') as last_7d,
         min(j.created_at) filter (where j.status = 'pending') as oldest_pending_at
    from jobs j
    join workflows w on w.id = j.workflow_pk and w.status = 'active'
   cross join (select $1::timestamptz as now, ($1::timestamptz at time zone 'UTC')::date as today) t
   group by 1, 2, 3`;

export interface TimelineGroup {
  status: string;
  created_ago: number;
  closed_ago: number | null; // null while the job is open (not completed or failed)
  n: number;
  last_24h: number;
  prior_24h: number;
  last_7d: number;
  oldest_pending_at: Date | string | null;
}

export function completionTimeline(groups: TimelineGroup[], now: Date, windowDays: number) {
  // Index = days ago. A row written just after `now` was read can be a day ahead: count it as today.
  const day = (ago: number) => Math.min(Math.max(ago, 0), windowDays);
  const zeros = () => new Array<number>(windowDays + 1).fill(0);
  const created = zeros();
  const closed = zeros();
  const completedOn = zeros();
  const out = { total: 0, completed: 0, failed: 0, pending: 0, in_flight: 0 };
  let last24 = 0;
  let prior24 = 0;
  let last7d = 0;
  let oldest: number | null = null;
  for (const g of groups) {
    out.total += g.n;
    created[day(g.created_ago)] += g.n;
    if (g.closed_ago !== null) closed[day(g.closed_ago)] += g.n;
    if (g.status === "completed") {
      out.completed += g.n;
      completedOn[day(g.closed_ago ?? 0)] += g.n;
    } else if (g.status === "failed") out.failed += g.n;
    else if (g.status === "pending") out.pending += g.n;
    else out.in_flight += g.n;
    last24 += g.last_24h;
    prior24 += g.prior_24h;
    last7d += g.last_7d;
    if (g.oldest_pending_at !== null) oldest = Math.min(oldest ?? Infinity, new Date(g.oldest_pending_at).getTime());
  }

  // Walk back from the present: undo each day to get the totals at the end of the day before.
  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  let remaining = out.pending + out.in_flight;
  let cumulative = out.completed;
  const rows = [];
  for (let ago = 0; ago < windowDays; ago++) {
    rows.push({
      bucket_start: new Date(today - ago * DAY_MS).toISOString(),
      completed: completedOn[ago],
      cumulative_completed: cumulative,
      remaining,
    });
    remaining += closed[ago] - created[ago];
    cumulative -= completedOn[ago];
  }
  return {
    generated_at_utc: now.toISOString(),
    bucket: "day" as const,
    window_days: windowDays,
    ...out,
    completed_last_24h: last24,
    completed_prior_24h: prior24,
    completed_last_7d: last7d,
    oldest_pending_at: oldest === null ? null : new Date(oldest).toISOString(),
    rows: rows.reverse(),
  };
}
