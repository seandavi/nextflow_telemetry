import { T } from '../tokens'
import type { Eta } from '../lib/progress'
import type { CompletionTimelineRow } from '../types'

interface Props { rows: CompletionTimelineRow[]; eta: Eta | null }

const W = 900, H = 220
const M = { top: 12, right: 12, bottom: 24, left: 60 }
const DAY_MS = 86_400_000

const fmtDay = (t: number) => new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

/** Jobs left at the end of each UTC day, with a dashed projection at the ETA's rate. */
export default function BurndownChart({ rows, eta }: Props) {
  const last = rows[rows.length - 1]
  if (rows.length < 2 || !last) return null
  const start = Date.parse(rows[0]!.bucket_start)
  // Cap the projection at the length of the history, so a distant ETA does not squash it.
  const ahead = eta ? Math.min(eta.days, rows.length) : 0
  const span = rows.length - 1 + ahead
  const max = Math.max(...rows.map(r => r.remaining), 1)
  const x = (day: number) => M.left + (day / span) * (W - M.left - M.right)
  const y = (jobs: number) => H - M.bottom - (jobs / max) * (H - M.top - M.bottom)
  const line = rows.map((r, i) => `${x(i)},${y(r.remaining)}`).join(' ')
  const today = rows.length - 1
  const step = x(1) - x(0)

  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ display: 'block', width: '100%', height: 'auto' }} role="img"
      aria-label={`Jobs left per day: ${rows[0]!.remaining.toLocaleString('en-US')} on ${fmtDay(start)}, ${last.remaining.toLocaleString('en-US')} today`}>
      {[0, 0.5, 1].map(f => (
        <g key={f}>
          <line x1={M.left} x2={W - M.right} y1={y(max * f)} y2={y(max * f)} stroke={T.border} />
          {(f !== 0.5 || max > 1) && (
            <text x={M.left - 8} y={y(max * f) + 4} textAnchor="end" fontSize={11} fill={T.muted}>
              {Math.round(max * f).toLocaleString('en-US')}
            </text>
          )}
        </g>
      ))}
      <polygon points={`${x(0)},${y(0)} ${line} ${x(today)},${y(0)}`} fill={T.accentDim} />
      <polyline points={line} fill="none" stroke={T.accent} strokeWidth="2" strokeLinejoin="round" />
      {eta && (
        <line data-projection x1={x(today)} y1={y(last.remaining)} x2={x(span)} y2={y(last.remaining * (1 - ahead / eta.days))}
          stroke={T.muted} strokeWidth="1.5" strokeDasharray="5 5" />
      )}
      <text x={M.left} y={H - 6} fontSize={11} fill={T.muted}>{fmtDay(start)}</text>
      <text x={x(today)} y={H - 6} textAnchor={ahead > span / 10 ? 'middle' : 'end'} fontSize={11} fill={T.muted}>Today</text>
      {eta && ahead > span / 5 && (
        <text x={W - M.right} y={H - 6} textAnchor="end" fontSize={11} fill={T.muted}>
          {fmtDay(eta.date.getTime() - (eta.days - ahead) * DAY_MS)}
        </text>
      )}
      {rows.map((r, i) => (
        <rect key={r.bucket_start} x={x(i) - step / 2} y={M.top} width={step} height={H - M.top - M.bottom} fill="transparent">
          <title>{`${fmtDay(Date.parse(r.bucket_start))}: ${r.completed.toLocaleString('en-US')} completed, ${r.remaining.toLocaleString('en-US')} left`}</title>
        </rect>
      ))}
    </svg>
  )
}
