import { RefreshCw } from 'lucide-react'
import { T } from '../tokens'

// Icon-only refresh control with an accessible name.
export default function RefreshButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label="Refresh" title="Refresh" style={{
      background: T.elevated, border: `1px solid ${T.border}`, color: T.muted,
      cursor: 'pointer', borderRadius: 4, padding: '4px 7px', display: 'inline-flex', alignItems: 'center',
    }}>
      <RefreshCw size={12} aria-hidden="true" />
    </button>
  )
}
