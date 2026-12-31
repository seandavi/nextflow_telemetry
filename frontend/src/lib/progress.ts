// Burndown ETA and stall alert (#117), from GET /jobs/completion-timeline.
// No React imports, so scripts/check-progress.mjs can load this under plain Node.
import type { CompletionTimelineResponse } from '../types'

const DAY_MS = 86_400_000

export interface Eta {
  perDay: number
  days: number
  date: Date
}

/** When the open jobs run out at the average rate of the last 7 days. Null without pending work or completions. */
export function eta(t: CompletionTimelineResponse): Eta | null {
  if (t.pending === 0 || t.completed_last_7d === 0) return null
  const perDay = t.completed_last_7d / 7
  const days = (t.pending + t.in_flight) / perDay
  return { perDay, days, date: new Date(Date.parse(t.generated_at_utc) + days * DAY_MS) }
}

/** The alert fires when the last 24 h fall below this share of the 24 h before. */
export const STALL_RATIO = 0.5

/**
 * Fires only when a pending job is over 24 h old: work registered an hour ago on a drained queue is not a stall.
 * `slowed`: the rolling 24 h fell below half of the 24 h before. Skipped when fewer jobs are left than completed in
 * those prior 24 h: the end of a healthy run looks the same (#548). This also hides a real slowdown near the end,
 * until nothing has completed for 48 h and `stopped` fires.
 * `stopped`: nothing completed in 48 h.
 */
export function stall(t: CompletionTimelineResponse): 'slowed' | 'stopped' | null {
  if (t.pending === 0 || !t.oldest_pending_at) return null
  if (Date.parse(t.generated_at_utc) - Date.parse(t.oldest_pending_at) <= DAY_MS) return null
  const nearlyDone = t.pending + t.in_flight < t.completed_prior_24h
  if (!nearlyDone && t.completed_last_24h < t.completed_prior_24h * STALL_RATIO) return 'slowed'
  return t.completed_last_24h === 0 && t.completed_prior_24h === 0 ? 'stopped' : null
}

/** "~7 days"; under two days in hours. */
export function fmtDays(days: number): string {
  if (days >= 2) return `~${Math.round(days).toLocaleString('en-US')} days`
  const h = Math.max(1, Math.round(days * 24))
  return `~${h} hour${h === 1 ? '' : 's'}`
}

/** Jobs per day: one decimal below 10, so a slow rate does not read as 0. */
export function fmtRate(perDay: number): string {
  return perDay < 10 ? perDay.toFixed(1) : Math.round(perDay).toLocaleString('en-US')
}
