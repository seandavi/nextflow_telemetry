import { useState, useEffect, type ReactNode } from 'react'
import { T } from '../tokens'
import { usePoll, fmtUpdated } from '../lib/usePoll'
import { fmtNum, fmtPct } from '../lib/format'
import { exitLabel } from '../lib/legibility'
import { api, unless501, NOT_AVAILABLE, type NotAvailableValue } from '../lib/api'
import { stall } from '../lib/progress'
import { useStudies } from '../lib/useStudies'
import StudyHeadline from '../components/StudyHeadline'
import BurndownPanel from '../components/BurndownPanel'
import KPICard from '../components/KPICard'
import SectionHeader from '../components/SectionHeader'
import DataTable from '../components/DataTable'
import MiniBar from '../components/MiniBar'
import DonutChart from '../components/DonutChart'
import Panel from '../components/Panel'
import PageWrap from '../components/PageWrap'
import NotAvailable from '../components/NotAvailable'
import RefreshButton from '../components/RefreshButton'
import { levelAbove } from '../lib/a11y'
import type { CompletionTimelineResponse, ProcessSummaryResponse, RunningProcessesResponse, RunningProcessRow, TopFailureRow, TopRetryRow, TopFailureExitCodeRow, DispatchabilityResult } from '../types'

// The timeline reads the whole jobs table and changes by the day, so it is polled less often than the rest.
const TIMELINE_POLL_MS = 5 * 60_000

function AlertBanner({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div style={{
      background: 'rgba(245,101,101,0.12)', border: `1px solid ${T.red}`,
      borderRadius: 8, padding: '12px 16px', marginBottom: 16,
    }}>
      <div style={{ color: T.red, fontWeight: 700, fontSize: 14, marginBottom: 4 }}>
        <span aria-hidden="true">⚠ </span>{title}
      </div>
      {children}
    </div>
  )
}

function StallBanner({ data }: { data: CompletionTimelineResponse }) {
  const kind = stall(data)
  if (!kind) return null
  const pending = `${fmtNum(data.pending)} job${data.pending === 1 ? ' is' : 's are'} pending`
  return (
    <AlertBanner title={kind === 'stopped' ? 'No jobs completed in the last 48 hours' : 'Job completions fell by more than half'}>
      <div style={{ color: T.text, fontSize: 13, lineHeight: 1.6 }}>
        {kind === 'stopped'
          ? `${pending}, the oldest for more than a day.`
          : `${fmtNum(data.completed_last_24h)} completed in the last 24 hours, ${fmtNum(data.completed_prior_24h)} in the 24 hours before. ${pending}.`}
      </div>
    </AlertBanner>
  )
}

function StuckWorkBanner({ data }: { data: DispatchabilityResult }) {
  if (!data.stuck.length) return null
  return (
    <AlertBanner title={`${fmtNum(data.stuck_pending_total)} pending job${data.stuck_pending_total === 1 ? '' : 's'} with no active daemon to claim them`}>
      <div style={{ color: T.text, fontSize: 13, lineHeight: 1.6 }}>
        {data.active_daemons} active daemon{data.active_daemons === 1 ? '' : 's'} heartbeating.
        These active workflows have pending work that nothing will pick up — usually a stopped daemon
        or a daemon whose <code style={{ fontFamily: 'DM Mono, monospace', color: T.accent }}>workflow_id</code> filter
        doesn't match:
      </div>
      <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: T.muted, fontSize: 12.5, fontFamily: 'DM Mono, monospace' }}>
        {data.stuck.map(s => (
          <li key={s.workflow_pk}>{s.workflow_id} — {fmtNum(s.pending)} pending</li>
        ))}
      </ul>
    </AlertBanner>
  )
}

function ExitCodeChart({ rows }: { rows: TopFailureExitCodeRow[] }) {
  const exitLabels: Record<string, string> = {
    '137': 'OOM kill (SIGKILL)', '1': 'Generic error',
    '2': 'Misuse / config', '134': 'Abort (SIGABRT)', 'null': 'Signal / unknown',
  }
  const max = Math.max(...rows.map(r => r.failures), 1)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 4 }}>
      {rows.map(r => (
        <div key={r.exit_code}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}>
            <span style={{ fontSize: 12, color: T.text, fontFamily: 'DM Mono, monospace' }}>{exitLabel(r.exit_code, 'exit ')}</span>
            <span style={{ fontSize: 11, color: T.muted }}>{fmtNum(r.failures)}</span>
          </div>
          <div style={{ height: 6, background: T.elevated, borderRadius: 2, overflow: 'hidden' }}>
            <div style={{ width: `${(r.failures / max) * 100}%`, height: '100%', background: T.red, borderRadius: 2 }} />
          </div>
          <div style={{ fontSize: 10, color: T.muted, marginTop: 3 }}>{exitLabels[r.exit_code] ?? ''}</div>
        </div>
      ))}
    </div>
  )
}

function RunningPanel({ data }: { data: RunningProcessesResponse }) {
  const { active_nf_runs, total_running, total_queued, by_process } = data
  const hasActivity = total_running > 0 || total_queued > 0

  return (
    <Panel>
      <SectionHeader
        title="In Flight"
        sub={`${active_nf_runs} active Nextflow run${active_nf_runs !== 1 ? 's' : ''}`}
      />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12, marginBottom: 16 }}>
        <KPICard label="Active NF Runs" value={active_nf_runs}          sub="workflow_runs running" accent={T.blue} />
        <KPICard label="Running Tasks"  value={fmtNum(total_running)}   sub="started, not completed" accent={T.green} />
        <KPICard label="Queued Tasks"   value={fmtNum(total_queued)}    sub="submitted, not started" accent={T.amber} />
      </div>
      {hasActivity
        ? (
          <DataTable<RunningProcessRow>
            columns={[
              { key: 'process', label: 'Process', mono: true },
              { key: 'running', label: 'Running', align: 'right', mono: true,
                render: v => <span style={{ color: T.green, fontWeight: 600 }}>{fmtNum(v as number)}</span> },
              { key: 'queued',  label: 'Queued',  align: 'right', mono: true,
                render: v => (v as number) > 0
                  ? <span style={{ color: T.amber }}>{fmtNum(v as number)}</span>
                  : <span style={{ color: T.muted }}>—</span> },
            ]}
            rows={by_process}
          />
        )
        : <div style={{ fontSize: 13, color: T.muted }}>No tasks currently in flight.</div>
      }
    </Panel>
  )
}

export default function OverviewPage({ pollInterval = 30_000 }: { pollInterval?: number }) {
  const [summary, setSummary]   = useState<ProcessSummaryResponse | NotAvailableValue | null>(null)
  const [running, setRunning]   = useState<RunningProcessesResponse | null>(null)
  const [dispatchability, setDispatchability] = useState<DispatchabilityResult | null>(null)
  const { tick, refresh, lastUpdated } = usePoll(pollInterval)
  const studies = useStudies(tick)
  const [timeline, setTimeline] = useState<CompletionTimelineResponse | null>(null)
  const [timelineFailed, setTimelineFailed] = useState(false)
  const { tick: timelineTick, refresh: refreshTimeline } = usePoll(Math.max(pollInterval, TIMELINE_POLL_MS))

  useEffect(() => {
    api.jobs.completionTimeline()
      .then(t => { setTimeline(t); setTimelineFailed(false) })
      .catch(e => { console.error(e); setTimelineFailed(true) })
  }, [timelineTick])

  useEffect(() => {
    unless501(api.metrics.summary({ windowDays: 30 })).then(setSummary).catch(console.error)
    api.metrics.running().then(setRunning).catch(console.error)
    api.admin.dispatchability().then(setDispatchability).catch(console.error)
  }, [tick])

  if (!summary || !running) {
    return (
      <PageWrap>
        <h1 className="sr-only">Overview</h1>
        <div style={{ color: T.muted, fontSize: 14, padding: '32px 0' }}>Loading…</div>
      </PageWrap>
    )
  }

  const alerts = (
    <>
      {dispatchability && <StuckWorkBanner data={dispatchability} />}
      {timeline && <StallBanner data={timeline} />}
    </>
  )
  const burndown = (
    <>
      {timelineFailed && <div role="status" style={{ fontSize: 12, color: T.amber }}>Job completions per day could not be loaded{timeline ? '; showing the last ones' : ''}.</div>}
      {timeline && <BurndownPanel data={timeline} />}
    </>
  )

  if (summary === NOT_AVAILABLE) {
    return (
      <PageWrap>
        <h1 className="sr-only">Overview</h1>
        {alerts}
        <StudyHeadline s={studies} />
        {burndown}
        <Panel>
          <SectionHeader title="Process Execution" sub={fmtUpdated(lastUpdated)} />
          <NotAvailable what="Task completions, failures, exit codes and retries" />
        </Panel>
        <RunningPanel data={running} />
      </PageWrap>
    )
  }

  const c = summary.cards

  const eventMixSegs = summary.event_mix.map((e, i) => ({
    label: e.event,
    value: e.rows,
    color: [T.green, T.blue, T.amber, T.red, T.muted][i % 5],
  }))

  return (
    <PageWrap>
      <h1 className="sr-only">Overview</h1>
      {alerts}
      <StudyHeadline s={studies} />
      {burndown}
      <div>
        <SectionHeader title="Process Execution"
          sub={`Last ${summary.window_days ?? 30} days · ${fmtNum(c.process_completed_rows)} task completions`}
          actions={
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {lastUpdated && <span style={{ fontSize: 11, color: T.muted }}>{fmtUpdated(lastUpdated)}</span>}
              <RefreshButton onClick={() => { refresh(); refreshTimeline() }} />
            </div>
          }
        />
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(168px, 1fr))', gap: 12 }}>
          <KPICard label="Task Runs"     value={fmtNum(c.process_completed_rows)} sub={`${fmtNum(c.distinct_runs)} NF runs`}     accent={T.accent} />
          <KPICard label="Success"       value={fmtNum(c.success_rows)}           sub={fmtPct(100 - c.failure_pct)}              accent={T.green} />
          <KPICard label="Failed"        value={fmtNum(c.failure_rows)}           sub={fmtPct(c.failure_pct)}                    accent={T.red} />
          <KPICard label="Retried"       value={fmtNum(c.retried_rows)}           sub={`${fmtPct(c.retry_pct)} of all`}          accent={T.amber} />
          <KPICard label="Retry Success" value={fmtPct(c.retry_success_pct)}      sub="Recovered via retry"                      accent={T.green} />
          <KPICard label="Processes"     value={c.distinct_processes}             sub="Distinct names"                           accent={T.blue} />
        </div>
      </div>

      <RunningPanel data={running} />

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 300px', gap: 16 }}>
        <Panel>
          <SectionHeader title="Top Failing Processes" sub={`Ranked by failure count · ${summary.window_days ?? 30} days`} />
          {summary.top_failures.length === 0
            ? <div style={{ color: T.muted, fontSize: 13 }}>No failures recorded.</div>
            : (
              <DataTable<TopFailureRow>
                columns={[
                  { key: 'process',         label: 'Process',  mono: true },
                  { key: 'failed',          label: 'Failed',   align: 'right', mono: true, render: v => fmtNum(v as number) },
                  { key: 'total_completed', label: 'Total',    align: 'right', mono: true, render: v => fmtNum(v as number) },
                  { key: 'failure_pct',     label: 'Rate',
                    render: v => { const l = levelAbove(v as number, 4, 6); return <MiniBar pct={v as number} level={l} color={l === 'ok' ? T.accent : undefined} /> } },
                ]}
                rows={summary.top_failures}
              />
            )
          }
        </Panel>
        <Panel>
          <SectionHeader title="Exit Codes" sub="Most common failure codes" />
          {summary.top_failure_exit_codes.length === 0
            ? <div style={{ color: T.muted, fontSize: 13 }}>No failures recorded.</div>
            : <ExitCodeChart rows={summary.top_failure_exit_codes} />
          }
        </Panel>
      </div>

      {eventMixSegs.length > 0 && (
        <Panel>
          <SectionHeader title="Event Mix" sub="Distribution of Nextflow weblog event types" />
          <div style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
            <DonutChart segments={eventMixSegs} size={110} thickness={16} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {eventMixSegs.map(s => (
                <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: s.color, flexShrink: 0 }} />
                  <span style={{ fontSize: 12, color: T.muted, minWidth: 140 }}>{s.label}</span>
                  <span style={{ fontSize: 12, color: T.text, fontFamily: 'DM Mono, monospace' }}>{fmtNum(s.value)}</span>
                </div>
              ))}
            </div>
          </div>
        </Panel>
      )}

      <Panel>
        <SectionHeader title="Most Retried Processes" sub={`Ranked by retry count · ${summary.window_days ?? 30} days`} />
        {summary.top_retries.length === 0
          ? <div style={{ color: T.muted, fontSize: 13 }}>No retries recorded.</div>
          : (
            <DataTable<TopRetryRow>
              columns={[
                { key: 'process',         label: 'Process',    mono: true },
                { key: 'retried',         label: 'Retried',    align: 'right', mono: true, render: v => fmtNum(v as number) },
                { key: 'retried_pct',     label: 'Retry Rate',
                  render: v => <MiniBar pct={v as number} color={T.amber} /> },
                { key: 'retried_success', label: 'Recovered',  align: 'right', mono: true,
                  render: v => <span style={{ color: T.green }}>{fmtNum(v as number)}</span> },
                { key: 'retried_failed',  label: 'Exhausted',  align: 'right', mono: true,
                  render: v => <span style={{ color: T.red }}>{fmtNum(v as number)}</span> },
              ]}
              rows={summary.top_retries}
            />
          )
        }
      </Panel>
    </PageWrap>
  )
}
