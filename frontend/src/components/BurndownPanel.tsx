import { T } from '../tokens'
import { fmtPct } from '../lib/format'
import { eta, fmtDays, fmtRate } from '../lib/progress'
import type { CompletionTimelineResponse } from '../types'
import BurndownChart from './BurndownChart'
import KPICard from './KPICard'
import Panel from './Panel'
import SectionHeader from './SectionHeader'

const n = (v: number) => v.toLocaleString('en-US')

/** Jobs left per day under the active workflow versions, with an ETA while work is pending. */
export default function BurndownPanel({ data: t }: { data: CompletionTimelineResponse }) {
  const e = eta(t)
  const etaValue = e ? fmtDays(e.days) : '—'
  const etaSub = e
    ? `${e.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}, at ${fmtRate(e.perDay)} jobs/day (7-day average)`
    : t.pending === 0 ? 'no pending work' : 'no completions in 7 days'
  return (
    <Panel>
      <SectionHeader title="Burndown" sub={`Jobs left at the end of each UTC day, active workflow versions · last ${t.window_days} days`} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(168px, 1fr))', gap: 12, marginBottom: 16 }}>
        <KPICard label="Jobs completed" value={t.total ? fmtPct(Math.floor((1000 * t.completed) / t.total) / 10) : '—'}
          sub={`${n(t.completed)} of ${n(t.total)}${t.failed ? `, ${n(t.failed)} failed` : ''}`} accent={T.green} />
        <KPICard label="Jobs left" value={n(t.pending + t.in_flight)} sub={`${n(t.pending)} pending, ${n(t.in_flight)} in flight`} accent={T.blue} />
        <KPICard label="Last 24 h" value={n(t.completed_last_24h)} sub={`completed; ${n(t.completed_prior_24h)} in the 24 h before`} accent={T.accent} />
        <KPICard label="ETA" value={etaValue} sub={etaSub} accent={T.muted} />
      </div>
      {t.total > 0 && <BurndownChart rows={t.rows} eta={e} />}
    </Panel>
  )
}
