import { useEffect } from 'react'
import { T } from '../tokens'
import Btn from './Btn'

interface Props {
  page: number  // zero-based
  pageSize: number
  total: number
  onPage: (page: number) => void
}

/** "Showing X–Y of total" and page buttons for a server-paged list. */
export default function Pager({ page, pageSize, total, onPage }: Props) {
  const last = Math.max(0, Math.ceil(total / pageSize) - 1)

  // The list can shrink between polls: step back rather than strand the reader on an empty page.
  useEffect(() => {
    if (page > last) onPage(last)
  }, [page, last, onPage])

  const mono = { color: T.text, fontFamily: 'DM Mono, monospace' }
  return (
    <div style={{
      display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8,
      padding: '12px 16px', borderTop: `1px solid ${T.border}`,
    }}>
      <span style={{ fontSize: 12, color: T.muted }}>
        Showing{' '}
        <span style={mono}>
          {total === 0 ? 0 : (page * pageSize + 1).toLocaleString()}–{Math.min((page + 1) * pageSize, total).toLocaleString()}
        </span>{' '}of{' '}
        <span style={mono}>{total.toLocaleString()}</span>
      </span>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <Btn variant="ghost" small ariaLabel="First page" disabled={page === 0} onClick={() => onPage(0)}>«</Btn>
        <Btn variant="ghost" small ariaLabel="Previous page" disabled={page === 0} onClick={() => onPage(page - 1)}>‹ Prev</Btn>
        <span style={{ fontSize: 12, color: T.muted, padding: '0 8px', fontFamily: 'DM Mono, monospace' }}>
          {(page + 1).toLocaleString()} / {(last + 1).toLocaleString()}
        </span>
        <Btn variant="ghost" small ariaLabel="Next page" disabled={page >= last} onClick={() => onPage(page + 1)}>Next ›</Btn>
        <Btn variant="ghost" small ariaLabel="Last page" disabled={page >= last} onClick={() => onPage(last)}>»</Btn>
      </div>
    </div>
  )
}
