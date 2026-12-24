import { Fragment, ReactNode, useState, useEffect } from 'react'
import { T } from '../tokens'
import { usePoll, fmtUpdated } from '../lib/usePoll'
import { fmtNum } from '../lib/format'
import { api } from '../lib/api'
import { exitLabel, runLabel } from '../lib/legibility'
import KPICard from '../components/KPICard'
import SectionHeader from '../components/SectionHeader'
import DataTable, { Column } from '../components/DataTable'
import Badge, { BadgeVariant } from '../components/Badge'
import Panel from '../components/Panel'
import PageWrap from '../components/PageWrap'
import Pager from '../components/Pager'
import TaskLogViewer from '../components/TaskLogViewer'
import type { FailedTask, RunListItem, RunDetail, RunsListResponse } from '../types'

const PAGE_SIZE = 50

// Map the server-derived run classification to a badge colour.
function classVariant(c: string): BadgeVariant {
  switch (c) {
    case 'completed': return 'success'
    case 'active':    return 'active'
    case 'stalled':   return 'paused'
    case 'failed':
    case 'wrapper-failed':
    case 'ended-no-log': return 'error'
    case 'expired':   return 'retired'
    default:          return 'neutral'
  }
}

const CLASS_HELP: Record<string, string> = {
  'wrapper-failed': 'Driver exited non-zero — the Nextflow process itself failed.',
  'ended-no-log': 'Reached a terminal state but never uploaded .nextflow.log — driver likely hard-killed (OOM / scancel / node failure). Check sacct.',
  'stalled': 'Non-terminal but no heartbeat for >15 min — wrapper gone, run not closed.',
  'queued': 'The wrapper has not started yet: the run is waiting to be submitted or for a scheduler slot.',
}

function ts(v: string | null): string {
  return v ? v.replace('T', ' ').slice(0, 19) : '—'
}

/** A run's failed tasks; a row's process button shows that task's logs under it. */
function FailedTasksTable({ runName, tasks }: { runName: string; tasks: FailedTask[] }) {
  const [expanded, setExpanded] = useState<number | null>(null)
  return (
    <div style={{ overflowX: 'auto', border: `1px solid ${T.border}`, borderRadius: 6, background: T.elevated }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5, textAlign: 'left' }}>
        <thead>
          <tr style={{ borderBottom: `1px solid ${T.border}`, color: T.muted }}>
            <th scope="col" style={{ padding: '6px 8px' }}>Process</th>
            <th scope="col" style={{ padding: '6px 8px' }}>Sample ID</th>
            <th scope="col" style={{ padding: '6px 8px' }}>Attempt</th>
            <th scope="col" style={{ padding: '6px 8px' }}>Exit</th>
            <th scope="col" style={{ padding: '6px 8px' }}>Error Action</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task, idx) => (
            <Fragment key={idx}>
              <tr style={{ borderBottom: idx < tasks.length - 1 ? `1px solid ${T.border}` : 'none' }}>
                <td style={{ padding: '6px 8px', fontFamily: 'DM Mono, monospace' }}>
                  <button type="button" aria-expanded={expanded === idx}
                    aria-label={`${expanded === idx ? 'Hide' : 'Show'} logs for ${task.process}, sample ${task.sample_id ?? 'unknown'}, attempt ${task.attempt}`}
                    onClick={() => setExpanded(expanded === idx ? null : idx)}
                    style={{ color: T.accent, cursor: 'pointer', textDecoration: 'underline', background: 'transparent', border: 'none', padding: 0, font: 'inherit', textAlign: 'left' }}>
                    {task.process}
                  </button>
                </td>
                <td style={{ padding: '6px 8px', fontFamily: 'DM Mono, monospace' }}>{task.sample_id ?? '—'}</td>
                <td style={{ padding: '6px 8px' }}>{task.attempt}</td>
                <td style={{ padding: '6px 8px', fontFamily: 'DM Mono, monospace', color: T.red }}>{exitLabel(task.exit_code)}</td>
                <td style={{ padding: '6px 8px', color: T.amber }}>{task.error_action ?? '—'}</td>
              </tr>
              {expanded === idx && (
                <tr style={{ borderBottom: `1px solid ${T.border}` }}>
                  <td colSpan={5} style={{ padding: '4px 8px 12px' }}>
                    {task.task_hash
                      ? <TaskLogViewer runName={runName} taskHash={task.task_hash} />
                      : <div style={{ color: T.muted, fontSize: 12 }}>No task hash available — logs cannot be retrieved.</div>}
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Key by `runName`: a late response for another run must not land in this drawer. */
function RunDrawer({ runName, onClose }: { runName: string; onClose: () => void }) {
  const [detail, setDetail] = useState<RunDetail | null>(null)
  useEffect(() => {
    api.runs.get(runName).then(setDetail).catch(console.error)
  }, [runName])

  return (
    <Panel>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <SectionHeader title={runName} sub="Run detail" />
        <button type="button" onClick={onClose} aria-label={`Close run detail for ${runName}`} style={{
          background: 'transparent', border: `1px solid ${T.border}`, color: T.muted,
          borderRadius: 4, padding: '2px 10px', fontSize: 12, cursor: 'pointer',
        }}>Close</button>
      </div>
      {!detail ? (
        <div style={{ color: T.muted, fontSize: 12, padding: 8 }}>Loading…</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <Badge label={detail.classification} variant={classVariant(detail.classification)} />
            <span style={{ fontSize: 12, color: T.muted, fontFamily: 'DM Mono, monospace' }}>
              status={detail.status} · {detail.workflow_id} {detail.workflow_version}
            </span>
          </div>
          {CLASS_HELP[detail.classification] && (
            <div style={{ fontSize: 12.5, color: T.amber, lineHeight: 1.6 }}>
              {CLASS_HELP[detail.classification]}
            </div>
          )}

          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            {Object.entries(detail.task_status_counts).length === 0 && (
              <div style={{ fontSize: 12, color: T.muted }}>No task counts reported. Per-task history is not served by the API yet (#175).</div>
            )}
            {Object.entries(detail.task_status_counts).map(([status, n]) => (
              <KPICard key={status} label={status} value={fmtNum(n)}
                accent={status === 'COMPLETED' ? T.green : status === 'FAILED' ? T.red : status === 'ABORTED' ? T.amber : T.muted} />
            ))}
          </div>
          {(detail.task_status_counts['ABORTED'] ?? 0) > 0 && (detail.task_status_counts['FAILED'] ?? 0) === 0 && (
            <div style={{ fontSize: 12.5, color: T.amber, lineHeight: 1.6 }}>
              All-ABORTED with zero FAILED tasks — the run died from outside (driver/allocation killed),
              not a pipeline task error. The aborted tasks are collateral.
            </div>
          )}

          {detail.job_status_counts && Object.keys(detail.job_status_counts).length > 0 && (
            <div style={{ padding: '8px 12px', background: 'rgba(255,255,255,0.01)', border: `1px solid ${T.border}`, borderRadius: 6 }}>
              <h3 style={{ fontSize: 12.5, fontWeight: 600, color: T.text, marginBottom: 8 }}>Sample Processing Progress</h3>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {Object.entries(detail.job_status_counts).map(([status, n]) => (
                  <span key={status} style={{
                    fontSize: 11, background: T.elevated, border: `1px solid ${T.border}`,
                    borderRadius: 4, padding: '3px 8px', color: status === 'completed' ? T.green : status === 'failed' ? T.red : status === 'running' ? T.accent : T.text
                  }}>
                    {status}: <strong style={{ marginLeft: 3 }}>{fmtNum(n)}</strong>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div style={{ fontSize: 12.5, color: T.text, fontFamily: 'DM Mono, monospace', lineHeight: 1.8 }}>
            <div>claimed:   {ts(detail.claimed_at)}</div>
            <div>submitted: {ts(detail.submitted_at)}</div>
            <div>started:   {ts(detail.started_at)}</div>
            <div>completed: {ts(detail.completed_at)}</div>
            <div>heartbeat: {ts(detail.last_heartbeat_at)}</div>
            <div>executor_job_id: {detail.executor_job_id ?? '—'}</div>
            <div>wrapper_exit_code: {detail.wrapper_exit_code ?? '—'}</div>
            <div>slurm_state: {detail.last_known_slurm_state ?? '—'}{detail.slurm_reason ? ` (${detail.slurm_reason})` : ''}</div>
          </div>

          {detail.failed_tasks && detail.failed_tasks.length > 0 && (
            <div style={{ marginTop: 6 }}>
              <h3 style={{ fontSize: 12.5, fontWeight: 600, color: T.red, marginBottom: 8 }}>Failed / Aborted Tasks ({detail.failed_tasks.length})</h3>
              <FailedTasksTable runName={runName} tasks={detail.failed_tasks} />
            </div>
          )}

          <div style={{ display: 'flex', gap: 12, fontSize: 12.5 }}>
            <span style={{ color: detail.nextflow_log_available ? T.green : T.muted }}>
              <span aria-hidden="true">{detail.nextflow_log_available ? '✓' : '✗'}</span> .nextflow.log
              <span className="sr-only">{detail.nextflow_log_available ? ' available' : ' missing'}</span>
            </span>
            <span style={{ color: detail.wrapper_output_log_available ? T.green : T.muted }}>
              <span aria-hidden="true">{detail.wrapper_output_log_available ? '✓' : '✗'}</span> wrapper output log
              <span className="sr-only">{detail.wrapper_output_log_available ? ' available' : ' missing'}</span>
            </span>
          </div>
        </div>
      )}
    </Panel>
  )
}

/** The runs table, with an explanation of each listed state that needs one. */
export function RunsTable({ runs, onSelect, footer, emptyMsg = 'No runs yet' }: { runs: RunListItem[]; onSelect: (runName: string) => void; footer?: ReactNode; emptyMsg?: string }) {
  const columns: Column<RunListItem>[] = [
    { key: 'run_name', label: 'Run', mono: true,
      render: (_, row) => (
        <button type="button" onClick={() => onSelect(row.run_name)}
          aria-label={`Show run detail for ${runLabel(row)} (${row.run_name})`} title={row.run_name}
          style={{ color: T.accent, cursor: 'pointer', textDecoration: 'underline', background: 'transparent', border: 'none', padding: 0, font: 'inherit' }}>
          {runLabel(row)}
        </button>
      ) },
    { key: 'workflow_id', label: 'Workflow', mono: true },
    { key: 'classification', label: 'State',
      render: (v) => <Badge label={String(v)} variant={classVariant(String(v))} /> },
    { key: 'status', label: 'Raw', mono: true },
    { key: 'wrapper_exit_code', label: 'Exit', align: 'right',
      render: (v) => <span style={{ fontFamily: 'DM Mono, monospace' }}>{v == null ? '—' : String(v)}</span> },
    { key: 'claimed_at', label: 'Claimed', mono: true, render: (v) => ts(v as string | null) },
  ]
  const explained = Object.entries(CLASS_HELP).filter(([state]) => runs.some(r => r.classification === state))

  return (
    <Panel>
      {explained.length > 0 && (
        <ul aria-label="What the states mean" style={{
          listStyle: 'none', margin: '0 0 12px', padding: 0, display: 'flex', flexDirection: 'column', gap: 6,
        }}>
          {explained.map(([state, help]) => (
            <li key={state} style={{ fontSize: 12, color: T.muted, lineHeight: 1.6 }}>
              <Badge label={state} variant={classVariant(state)} /> {help}
            </li>
          ))}
        </ul>
      )}
      <DataTable<RunListItem> columns={columns} rows={runs} emptyMsg={emptyMsg} />
      {footer}
    </Panel>
  )
}

export default function RunsPage({ pollInterval = 30_000 }: { pollInterval?: number }) {
  const [page, setPage] = useState(0)
  const [data, setData] = useState<RunsListResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const { tick, refresh, lastUpdated } = usePoll(pollInterval)

  useEffect(() => {
    let ignore = false
    setFailed(false)
    api.runs.list({ limit: PAGE_SIZE, offset: page * PAGE_SIZE })
      .then(r => { if (!ignore) setData(r) })
      .catch(e => { console.error(e); if (!ignore) setFailed(true) })
    return () => { ignore = true }
  }, [page, tick])

  // The last response may be for another page: never show its rows under this page's range.
  const current = data?.offset === page * PAGE_SIZE ? data : null

  // Counted by the server over every run. Unknown ('—'), never a count of this page,
  // until it answers or when the Worker predates the counts.
  const counts = data?.classification_counts
  const count = (...states: string[]) => counts && states.reduce((n, s) => n + (counts[s] ?? 0), 0)
  const kpi = (n: number | undefined) => n === undefined ? '—' : fmtNum(n)
  const attention = count('wrapper-failed', 'ended-no-log', 'stalled')

  return (
    <PageWrap>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <SectionHeader level={1} title="Runs" sub="Workflow runs with derived state classification" />
        <span style={{ fontSize: 11, color: T.muted }}>
          {fmtUpdated(lastUpdated)} · <button type="button" onClick={refresh} style={{
            background: 'transparent', border: 'none', color: T.accent, cursor: 'pointer', fontSize: 11,
          }}>refresh</button>
        </span>
      </div>

      <div style={{ display: 'flex', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <KPICard label="Runs" value={kpi(data?.total)} accent={T.blue} />
        <KPICard label="Completed" value={kpi(count('completed'))} accent={T.green} />
        <KPICard label="Active" value={kpi(count('active'))} accent={T.accent} />
        <KPICard label="Needs attention" value={kpi(attention)}
          sub="wrapper-failed / ended-no-log / stalled" accent={attention ? T.red : T.muted}
          status={attention === undefined ? undefined : attention ? 'bad' : 'ok'} statusLabel={attention ? 'Needs attention' : 'None'} />
      </div>

      {selected && <div style={{ marginBottom: 16 }}><RunDrawer key={selected} runName={selected} onClose={() => setSelected(null)} /></div>}

      <RunsTable runs={current?.runs ?? []} onSelect={setSelected}
        emptyMsg={current ? undefined : failed ? 'Could not load this page of runs. Refresh to try again.' : 'Loading…'}
        footer={data && <Pager page={page} pageSize={PAGE_SIZE} total={data.total} onPage={setPage} />} />
    </PageWrap>
  )
}
