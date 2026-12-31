// Burndown, ETA and stall alert checks (#117): `npm run check`.
// The rules run under plain Node; Overview is mounted in happy-dom with a stubbed API.
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { createServer } from 'vite'
import { eta, fmtDays, fmtRate, stall } from '../src/lib/progress.ts'

const NOW = '2026-12-23T12:00:00.000Z'
const DAY = 86_400_000
const ago = (days) => new Date(Date.parse(NOW) - days * DAY).toISOString()
const timeline = (o = {}) => ({
  generated_at_utc: NOW, bucket: 'day', window_days: 3, total: 1000, completed: 692, failed: 0, pending: 300, in_flight: 8,
  completed_last_24h: 40, completed_prior_24h: 48, completed_last_7d: 308, oldest_pending_at: ago(20),
  rows: [[48, 396], [48, 348], [40, 308]].map(([completed, remaining], i) => ({
    bucket_start: ago(2.5 - i), completed, cumulative_completed: 1000 - remaining, remaining,
  })), ...o,
})
const idle = { pending: 0, in_flight: 0, completed_last_24h: 0, completed_prior_24h: 0, oldest_pending_at: null }

// --- ETA ---
const e = eta(timeline())
assert.deepEqual([e.perDay, e.days, e.date.toISOString()], [44, 7, ago(-7)], '308 open jobs at 44 a day')
assert.equal(eta(timeline(idle)), null, 'no ETA without pending work')
assert.equal(eta(timeline({ pending: 0 })), null, 'the last jobs in flight get no ETA')
assert.equal(eta(timeline({ completed_last_7d: 0 })), null)
assert.deepEqual([fmtDays(7.2), fmtDays(1.5), fmtDays(0.001)], ['~7 days', '~36 hours', '~1 hour'])
assert.deepEqual([fmtRate(0.143), fmtRate(44.4)], ['0.1', '44'])

// --- stall alert ---
const stalled = (last, prior, o) => stall(timeline({ completed_last_24h: last, completed_prior_24h: prior, ...o }))
assert.equal(stalled(40, 48), null)
assert.equal(stalled(24, 48), null, 'exactly half is not a stall')
assert.equal(stalled(23, 48), 'slowed')
assert.equal(stalled(0, 48), 'slowed')
assert.equal(stalled(5, 0), null, 'work that has resumed')
assert.equal(stalled(0, 0), 'stopped', 'a long stall keeps alerting')
for (const [last, prior] of [[0, 0], [0, 48], [4, 100]]) {
  assert.equal(stalled(last, prior, { oldest_pending_at: ago(0.5) }), null, `work registered after the queue drained: ${last}/${prior}`)
}
for (const prior of [0, 48]) assert.equal(stalled(0, prior, { pending: 0 }), null, 'no alert without pending work')
// The end of a run (#548): fewer jobs left than completed in the prior 24 h.
assert.equal(stalled(4, 100, { pending: 3, in_flight: 0 }), null, 'a drop with 3 jobs left is the run finishing')
assert.equal(stalled(4, 100, { pending: 300, in_flight: 0 }), 'slowed', 'the same drop with 300 jobs left')
assert.equal(stalled(0, 0, { pending: 3, in_flight: 0 }), 'stopped', 'a stuck tail still alerts')
assert.equal(stalled(4, 100, { pending: 60, in_flight: 39 }), null, '99 jobs left, under a day at the earlier rate')
assert.equal(stalled(4, 100, { pending: 60, in_flight: 40 }), 'slowed', 'jobs in flight count as left')

// --- Overview ---
let current = timeline()
const RESPONSES = {
  '/jobs/completion-timeline': () => current,
  '/metrics/processes/running': () => ({ active_nf_runs: 0, total_running: 0, total_queued: 0, by_process: [] }),
  '/admin/dispatchability': () => ({ active_daemons: 1, stuck: [], stuck_pending_total: 0 }),
  '/cohorts/leaderboard': () => [],
  '/workflows': () => [],
}
const window = new Window({ url: 'http://localhost/' })
for (const k of ['window', 'document', 'history', 'sessionStorage', 'localStorage']) {
  Object.defineProperty(globalThis, k, { value: k === 'window' ? window : window[k], configurable: true })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.fetch = async (url) => {
  const response = RESPONSES[new URL(url, 'http://localhost').pathname.replace(/^\/api(?=\/)/, '')]
  return response?.() ? Response.json(response()) : Response.json({}, { status: 501 })
}
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const vite = await createServer({
  root: new URL('..', import.meta.url).pathname, appType: 'custom', logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
})
const consoleError = console.error
async function overview(t, check) {
  current = t
  const { default: Page } = await vite.ssrLoadModule('/src/pages/OverviewPage.tsx')
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(h(Page, { pollInterval: 3_600_000 })))
  await act(() => new Promise(r => setTimeout(r, 20)))
  check(document.body.textContent)
  act(() => root.unmount())
}
const projection = () => document.querySelector('[data-projection]')
const STALL = /completions fell|No jobs completed/

try {
  await overview(timeline(), text => {
    assert.match(text, /69\.2%692 of 1,000/)
    assert.match(text, /~7 daysDec 30, 2026, at 44 jobs\/day/)
    assert.doesNotMatch(text, STALL)
    assert.ok(projection())
    assert.match(document.querySelector('svg[role="img"]').getAttribute('aria-label'), /396 on Dec 21, 308 today/)
  })
  await overview(timeline({ completed_last_24h: 10 }), text => {
    assert.match(text, /fell by more than half10 completed in the last 24 hours, 48 in the 24 hours before\. 300 jobs are pending\./)
  })
  await overview(timeline({ completed_last_24h: 0, completed_prior_24h: 0, completed_last_7d: 0 }), text => {
    assert.match(text, /No jobs completed in the last 48 hours/)
    assert.match(text, /—no completions in 7 days/)
  })
  await overview(timeline({ ...idle, completed: 980, failed: 20 }), text => {
    assert.match(text, /—no pending work/)
    assert.doesNotMatch(text, STALL)
    assert.equal(projection(), null)
  })
  // A Worker without the route: the rest of the page still renders.
  console.error = () => {}
  await overview(null, text => {
    assert.match(text, /could not be loaded/)
    assert.match(text, /In Flight/)
  })
} finally {
  console.error = consoleError
  await vite.close()
  await window.happyDOM.close()
}

console.log('check-progress: ok')
