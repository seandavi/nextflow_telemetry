import { CircleCheck, TriangleAlert, OctagonAlert } from 'lucide-react'
import { T } from '../tokens'
import { LEVEL_LABEL, type Level } from '../lib/a11y'

export const LEVEL_COLOR: Record<Level, string> = { ok: T.green, warn: T.amber, bad: T.red }
const ICON = { ok: CircleCheck, warn: TriangleAlert, bad: OctagonAlert } as const

// Pairs a status colour with an icon shape and text, so it does not rely on colour alone.
// `compact` hides the text visually (still read by screen readers) for dense table cells.
export default function StatusCue({ level, label, compact }: { level: Level; label?: string; compact?: boolean }) {
  const Icon = ICON[level]
  const text = label ?? LEVEL_LABEL[level]
  return (
    <span title={text} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: LEVEL_COLOR[level], fontSize: 11, fontWeight: 600 }}>
      <Icon size={12} aria-hidden="true" />
      <span className={compact ? 'sr-only' : undefined}>{text}</span>
    </span>
  )
}
