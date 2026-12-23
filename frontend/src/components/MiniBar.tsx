import { T } from '../tokens'
import type { Level } from '../lib/a11y'
import StatusCue, { LEVEL_COLOR } from './StatusCue'

interface Props {
  pct: number
  color?: string
  height?: number
  /** Threshold status; adds an icon (and screen-reader text) so the bar colour is not the only cue. */
  level?: Level
}

export default function MiniBar({ pct, color, height = 6, level }: Props) {
  const fill = color ?? (level ? LEVEL_COLOR[level] : T.accent)
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 120 }}>
      <div aria-hidden="true" style={{ flex: 1, height, background: T.elevated, borderRadius: 2, overflow: 'hidden' }}>
        <div style={{
          width: `${Math.min(pct, 100)}%`, height: '100%',
          background: fill, borderRadius: 2, transition: 'width 0.4s ease',
        }} />
      </div>
      <span style={{ fontSize: 11, color: T.muted, fontFamily: 'DM Mono, monospace', minWidth: 38, textAlign: 'right' }}>
        {pct.toFixed(1)}%
      </span>
      {level && <span style={{ width: 12, display: 'inline-flex' }}>{level !== 'ok' && <StatusCue level={level} compact />}</span>}
    </div>
  )
}
