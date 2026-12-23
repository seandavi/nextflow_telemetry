import { useEffect, useState } from 'react'
import { T } from '../tokens'
import { api } from '../lib/api'
import { fmtNum } from '../lib/format'
import { elapsedSeconds, fmtElapsed, filterRunningSamples, sortRunningSamples } from '../lib/runningSamples'
import type { RunningSample, RunningSamplesResponse } from '../types'
import DataTable, { Column } from './DataTable'
import Input from './Input'
import Panel from './Panel'
import SectionHeader from './SectionHeader'

/** Re-render once a second so elapsed times tick between polls. */
function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}

/**
 * Live view of the samples running right now and the process each is executing (#16), from
 * GET /metrics/samples/running. Refetches on every `tick` of the page's poll; clicking a row
 * opens that sample's run.
 */
export default function RunningSamplesPanel({ tick, onSelectRun }: {
  tick: number
  onSelectRun: (runName: string) => void
}) {
  const [data, setData] = useState<RunningSamplesResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const now = useNow()

  useEffect(() => {
    api.metrics.runningSamples()
      .then(d => { setData(d); setError(null) })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }, [tick])

  const rows = data ? sortRunningSamples(filterRunningSamples(data.samples, query)) : []
  const runs = data ? new Set(data.samples.map(s => s.run_name)).size : 0

  const columns: Column<RunningSample>[] = [
    { key: 'sample_id', label: 'Sample', mono: true,
      render: (v, row) => (
        <span title={row.tag !== row.sample_id ? `tagged ${row.tag}` : undefined}
          style={{ color: T.accent, textDecoration: 'underline' }}>{String(v)}</span>
      ) },
    { key: 'current_process', label: 'Current process', mono: true,
      render: (v, row) => (
        <span title={row.processes.map(p => p.task_name ?? p.process).join('\n')}>
          {String(v)}
          {row.processes.length > 1 && (
            <span style={{ color: T.muted, marginLeft: 6 }}>+{row.processes.length - 1} more</span>
          )}
        </span>
      ) },
    { key: 'current_process_started_at', label: 'Elapsed', align: 'right', mono: true,
      render: (v, row) => (
        <span title={`process started ${String(v)}${row.run_started_at ? `\nrun started ${row.run_started_at}` : ''}`}>
          {fmtElapsed(elapsedSeconds(v as string, now))}
        </span>
      ) },
    { key: 'run_name', label: 'Run', mono: true, render: v => String(v).slice(0, 24) },
    { key: 'workflow_id', label: 'Workflow', mono: true,
      render: (_v, row) => `${row.workflow_id ?? '—'} ${row.workflow_version ?? ''}`.trim() },
  ]

  return (
    <Panel>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
        <SectionHeader title="Running Samples"
          sub={data
            ? `${fmtNum(data.total_samples)} sample${data.total_samples !== 1 ? 's' : ''} in flight across ${runs} run${runs !== 1 ? 's' : ''} · live`
            : 'Samples with a task started and not completed'} />
        {data && data.samples.length > 0 && (
          <Input value={query} onChange={setQuery} placeholder="Filter sample, run, process…" mono />
        )}
      </div>
      {error && <div style={{ fontSize: 12, color: T.red, marginBottom: 8 }}>Could not load running samples: {error}</div>}
      {!data && !error && <div style={{ fontSize: 13, color: T.muted }}>Loading…</div>}
      {data && (
        <DataTable<RunningSample> columns={columns} rows={rows} onRowClick={row => onSelectRun(row.run_name)}
          emptyMsg={query ? 'No running sample matches the filter.' : 'No samples currently in flight.'} />
      )}
    </Panel>
  )
}
