import { T } from '../tokens'
import type { Level } from '../lib/a11y'
import StatusCue, { LEVEL_COLOR } from './StatusCue'

interface Props {
  label: string
  value: string | number
  sub?: string
  accent?: string
  /** Value-dependent status; shown as icon + text and sets the accent when `accent` is omitted. */
  status?: Level
  statusLabel?: string
}

export default function KPICard({ label, value, sub, accent, status, statusLabel }: Props) {
  const bar = accent ?? (status ? LEVEL_COLOR[status] : T.accent)
  return (
    <div style={{
      background: T.surface, border: `1px solid ${T.border}`,
      borderRadius: 8, padding: '18px 22px',
      display: 'flex', flexDirection: 'column', gap: 6,
      position: 'relative', overflow: 'hidden',
    }}>
      <div aria-hidden="true" style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 2, background: bar, borderRadius: '8px 8px 0 0' }} />
      <div style={{ fontSize: 11, color: T.muted, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase' }}>{label}</div>
      <div style={{ fontSize: 28, fontWeight: 700, color: T.text, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' }}>{value}</div>
      {status && <StatusCue level={status} label={statusLabel} />}
      {sub && <div style={{ fontSize: 12, color: T.muted }}>{sub}</div>}
    </div>
  )
}
