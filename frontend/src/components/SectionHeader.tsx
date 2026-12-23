import { ReactNode } from 'react'
import { T } from '../tokens'

interface Props {
  title: string
  sub?: string
  actions?: ReactNode
  /** Heading level: 1 for the page title, 2 (default) for sections, 3 for sub-sections. */
  level?: 1 | 2 | 3
}

export default function SectionHeader({ title, sub, actions, level = 2 }: Props) {
  const H = `h${level}` as const
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 20 }}>
      <div>
        <H style={{ fontSize: level === 1 ? 20 : 15, fontWeight: 700, color: T.text }}>{title}</H>
        {sub && <div style={{ fontSize: 12, color: T.muted, marginTop: 2 }}>{sub}</div>}
      </div>
      {actions && <div style={{ display: 'flex', gap: 8 }}>{actions}</div>}
    </div>
  )
}
