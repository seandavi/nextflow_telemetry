import type { RunningSample } from '../types'

/** Whole seconds from `since` to `now`, never negative (clock skew between the cluster and the browser). */
export function elapsedSeconds(since: string | null, now: number): number | null {
  if (!since) return null
  const t = new Date(since).getTime()
  if (Number.isNaN(t)) return null
  return Math.max(0, Math.floor((now - t) / 1000))
}

/** Compact duration: 45s, 12m 05s, 3h 07m, 2d 04h. */
export function fmtElapsed(seconds: number | null): string {
  if (seconds === null) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  if (seconds < 60) return `${seconds}s`
  const m = Math.floor(seconds / 60)
  if (m < 60) return `${m}m ${pad(seconds % 60)}s`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${pad(m % 60)}m`
  return `${Math.floor(h / 24)}d ${pad(h % 24)}h`
}

/** Longest-running current process first, so stuck samples float to the top; ties by sample id. */
export function sortRunningSamples(samples: RunningSample[]): RunningSample[] {
  return [...samples].sort((a, b) =>
    a.current_process_started_at.localeCompare(b.current_process_started_at)
    || a.sample_id.localeCompare(b.sample_id)
    || a.run_name.localeCompare(b.run_name))
}

/** Case-insensitive match on sample, tag, run, process or workflow. */
export function filterRunningSamples(samples: RunningSample[], query: string): RunningSample[] {
  const q = query.trim().toLowerCase()
  if (!q) return samples
  return samples.filter(s =>
    [s.sample_id, s.tag, s.run_name, s.workflow_id ?? '', ...s.processes.map(p => p.process)]
      .some(v => v.toLowerCase().includes(q)))
}
