// Failure-triage (#120), server-side paging (#118), API-outage (#587) and operator-action (#588) regression checks: `npm run check`.
// Mounts the pages in happy-dom with a stubbed API and clicks through to the logs.
import assert from 'node:assert/strict'
import { Window } from 'happy-dom'
import { createServer } from 'vite'

const RUN = 'run-1'
const task = { process: 'KNEADDATA', sample_id: 's1', exit_code: '137', task_hash: 'ab/cdef12', attempt: 1, error_action: 'FINISH' }
const run = { run_name: RUN, workflow_id: 'wf', workflow_version: '1', status: 'failed', classification: 'failed' }
const otherRun = { ...run, run_name: 'run-2' }
const failure = { process: 'KNEADDATA', total_completed: 10, success: 7, failed: 3, failure_pct: 30, modal_failure_exit_code: '137', modal_error_action: 'FINISH' }
const RESPONSES = {
  '/runs': { total: 2, limit: 100, offset: 0, runs: [run, otherRun] },
  [`/runs/${RUN}`]: {
    ...run, task_status_counts: { FAILED: 2 }, job_status_counts: {},
    failed_tasks: [task, { ...task, process: 'METAPHLAN', task_hash: null }],
  },
  '/runs/run-2': {
    ...otherRun, task_status_counts: { FAILED: 1 }, job_status_counts: {},
    failed_tasks: [{ ...task, process: 'HUMANN', task_hash: 'cd/123456' }],
  },
  [`/task-logs/${RUN}/ab/cdef12`]: {
    run_name: RUN, task_hash: 'ab/cdef12',
    logs: [{ id: 1, log_type: 'command_out', content: 'some stdout' }, { id: 2, log_type: 'command_err', content: 'java.lang.OutOfMemoryError' }],
  },
  '/workflows': [],
  '/metrics/processes/failures': { rows: [failure, { ...failure, process: 'FASTQC', failed: 0, failure_pct: 0 }] },
  '/metrics/processes/tasks': { total: 0, rows: [] },
}

// Server-paged lists: a response may be a function of the query parameters.
const pageOf = (n, params, row) => {
  const [limit, offset] = [Number(params.limit), Number(params.offset ?? 0)]
  return { total: n, limit, offset, rows: Array.from({ length: Math.max(0, Math.min(limit, n - offset)) }, (_, i) => row(offset + i)) }
}
const pagedRuns = (n, extra) => (params) => {
  const { rows, ...page } = pageOf(n, params, i => ({ ...run, run_name: `paged-${i}` }))
  return { ...page, ...extra, runs: rows }
}
const cohortFailure = (process) => (i) => ({
  telemetry_id: i + 1, sample_id: `${process}-${i}`, run_name: RUN, utc_time: '2026-12-01T00:00:00Z', task_name: null,
  task_hash: null, status: 'FAILED', exit_code: '1', attempt: 1,
})
const COHORT_RESPONSES = {
  '/cohorts': [{ collection_id: 'C1', source: 'manual', label: null, sample_count: 3 }],
  '/cohorts/leaderboard': [],
  '/cohorts/C1/summary': {
    collection_id: 'C1', source: 'manual', label: null, sample_count: 3, samples_completed: 0, total_jobs: 0,
    job_status_counts: {}, completion_pct: 0,
    failure_by_process: ['KNEADDATA', 'HUMANN'].map(process => ({ process, failed_count: 120, sample_count: 3 })),
  },
}

const window = new Window({ url: 'http://localhost/metrics?window_hours=6' })
for (const k of ['window', 'document', 'history', 'sessionStorage', 'localStorage']) {
  Object.defineProperty(globalThis, k, { value: k === 'window' ? window : window[k], configurable: true })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let requests = []
const held = {} // path → promise its response waits for
globalThis.fetch = async (url) => {
  const { pathname, searchParams } = new URL(url, 'http://localhost')
  const path = pathname.replace(/^\/api(?=\/)/, '').replace(/\/$/, '')
  requests.push({ path, params: Object.fromEntries(searchParams) })
  await held[path]
  const response = RESPONSES[path]
  return response ? Response.json(typeof response === 'function' ? response(Object.fromEntries(searchParams)) : response) : Response.json({}, { status: 501 })
}

const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const settle = () => act(() => new Promise(r => setTimeout(r, 20)))
const button = (name) => {
  const found = [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name)
  assert.ok(found, `no button named "${name}"`)
  return found
}
const click = async (name) => { act(() => button(name).click()); await settle() }
const text = () => document.body.textContent
const lastRequest = (path) => requests.filter(r => r.path === path).at(-1)?.params
const lastTasksRequest = () => lastRequest('/metrics/processes/tasks')

const vite = await createServer({
  root: new URL('..', import.meta.url).pathname, appType: 'custom', logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
})
async function withPage(file, check) {
  const { default: Page } = await vite.ssrLoadModule(file)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  requests = []
  act(() => root.render(h(Page, { pollInterval: 3_600_000 })))
  await settle()
  await check()
  act(() => root.unmount())
}

try {
  // --- run drawer: failed task → .command.err ---
  await withPage('/src/pages/RunsPage.tsx', async () => {
    await click(`Show run detail for wf 1 · run-1 (${RUN})`)
    assert.ok(!requests.some(r => r.path.startsWith('/task-logs')), 'logs load only when asked for')
    await click('Show logs for KNEADDATA, sample s1, attempt 1')
    assert.match(text(), /java\.lang\.OutOfMemoryError/, 'the viewer opens on .command.err')
    await click('Hide logs for KNEADDATA, sample s1, attempt 1')
    assert.doesNotMatch(text(), /OutOfMemoryError/)
    await click('Show logs for METAPHLAN, sample s1, attempt 1')
    assert.match(text(), /No task hash available/)
  })

  // --- run drawer: a slow response for the previous run is not shown under the new one ---
  await withPage('/src/pages/RunsPage.tsx', async () => {
    let release
    held[`/runs/${RUN}`] = new Promise(r => { release = r })
    await click(`Show run detail for wf 1 · run-1 (${RUN})`)
    await click('Show run detail for wf 1 · run-2 (run-2)')
    release()
    await settle()
    assert.doesNotMatch(text(), /KNEADDATA/, "run-1's failed tasks are not shown under run-2")
    button('Show logs for HUMANN, sample s1, attempt 1')
  })

  // --- metrics: failures row → Tasks tab filtered to that process's failures ---
  await withPage('/src/pages/MetricsPage.tsx', async () => {
    assert.ok(![...document.querySelectorAll('button')].some(b => b.textContent === 'FASTQC'), 'a process with no failures is not a link')
    await click('Show failed tasks for KNEADDATA')
    assert.deepEqual(lastTasksRequest(), { window_hours: '6', process: 'KNEADDATA', status: 'FAILED', limit: '50', offset: '0' })
    assert.equal(document.querySelector('input[aria-label="Filter by process name"]').value, 'KNEADDATA')
    assert.equal(button('Failed').getAttribute('aria-pressed'), 'true')
    await click('Failures')
    await click('Tasks')
    assert.deepEqual(lastTasksRequest(), { window_hours: '6', limit: '50', offset: '0' }, 'the tab button opens an unfiltered list')
  })

  // --- runs: paged by the server, KPIs from its counts over every run ---
  RESPONSES['/runs'] = pagedRuns(120, { classification_counts: { completed: 70, active: 9, 'wrapper-failed': 20, 'ended-no-log': 11, stalled: 7, failed: 3 } })
  await withPage('/src/pages/RunsPage.tsx', async () => {
    assert.deepEqual(lastRequest('/runs'), { limit: '50' })
    assert.match(text(), /Runs120Completed70Active9Needs attention38/)
    assert.match(text(), /Showing 1–50 of 120/)
    assert.equal(button('Previous page').disabled, true)
    await click('Next page')
    assert.deepEqual(lastRequest('/runs'), { limit: '50', offset: '50' })
    button('Show run detail for wf 1 · paged-50 (paged-50)')
    await click('Last page')
    assert.match(text(), /Showing 101–120 of 120/)
    assert.match(text(), /Runs120Completed70/, 'the KPIs do not change with the page')
    assert.equal(button('Next page').disabled, true)
    // The list shrinks under the reader: the page steps back to the last one.
    RESPONSES['/runs'] = pagedRuns(60, { classification_counts: { completed: 60 } })
    await click('refresh')
    assert.match(text(), /Showing 51–60 of 60/)
  })
  // --- runs: while a page is loading, or when it fails, the previous page's rows are not shown under its range ---
  RESPONSES['/runs'] = pagedRuns(120)
  await withPage('/src/pages/RunsPage.tsx', async () => {
    let release
    held['/runs'] = new Promise(r => { release = r })
    await click('Next page')
    assert.match(text(), /Showing 51–100 of 120/)
    assert.match(text(), /Loading…/)
    assert.doesNotMatch(text(), /paged-/, "page 1's rows are gone while page 2 loads")
    release()
    await settle()
    button('Show run detail for wf 1 · paged-50 (paged-50)')
    delete RESPONSES['/runs'] // 501: the next request fails
    await click('Next page')
    assert.match(text(), /Could not load this page of runs/)
    assert.doesNotMatch(text(), /paged-/, "page 2's rows are not shown as page 3")
    RESPONSES['/runs'] = pagedRuns(120)
    await click('refresh')
    button('Show run detail for wf 1 · aged-100 (paged-100)')
    delete RESPONSES['/runs']
    await click('refresh')
    button('Show run detail for wf 1 · aged-100 (paged-100)') // a failed refresh keeps the same page's rows
  })
  // --- runs: a Worker without the counts leaves them unknown instead of counting the page ---
  RESPONSES['/runs'] = pagedRuns(120)
  await withPage('/src/pages/RunsPage.tsx', async () => {
    assert.match(text(), /Runs120Completed—Active—Needs attention—/)
  })

  // --- cohort failures: total and pages from the server, back to page 1 on another process ---
  Object.assign(RESPONSES, COHORT_RESPONSES)
  const FAILURES = '/cohorts/C1/failures'
  RESPONSES[FAILURES] = (params) => pageOf(120, params, cohortFailure(params.process))
  const processRow = async (name) => {
    act(() => [...document.querySelectorAll('button')].find(b => b.textContent.startsWith(name)).click())
    await settle()
  }
  await withPage('/src/pages/CohortsPage.tsx', async () => {
    await processRow('KNEADDATA')
    assert.deepEqual(lastRequest(FAILURES), { process: 'KNEADDATA', limit: '50' })
    assert.match(text(), /120 tasks/)
    await click('Next page')
    assert.deepEqual(lastRequest(FAILURES), { process: 'KNEADDATA', limit: '50', offset: '50' })
    assert.match(text(), /KNEADDATA-50/)
    assert.match(text(), /Showing 51–100 of 120/)
    await processRow('HUMANN')
    assert.deepEqual(lastRequest(FAILURES), { process: 'HUMANN', limit: '50' })
    assert.match(text(), /Showing 1–50 of 120/)
  })
  // --- cohort failures: a Worker without the total shows "at least" and no pager ---
  RESPONSES[FAILURES] = (params) => ({ rows: pageOf(120, params, cohortFailure(params.process)).rows })
  await withPage('/src/pages/CohortsPage.tsx', async () => {
    await processRow('KNEADDATA')
    assert.match(text(), /50\+ tasks/)
    assert.doesNotMatch(text(), /Showing/)
  })

  // --- dispatch: every tab is an action the Worker still performs; without sign-in, no actions ---
  const { AuthProvider } = await vite.ssrLoadModule('/src/lib/auth.tsx')
  const { default: DispatchPage } = await vite.ssrLoadModule('/src/pages/DispatchPage.tsx')
  const withDispatch = async (check) => {
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    act(() => root.render(h(AuthProvider, null, h(DispatchPage))))
    await settle()
    await check()
    act(() => root.unmount())
  }
  const apiFetch = globalThis.fetch
  RESPONSES['/auth/me'] = { email: 'op@example.org', role: 'admin' }
  RESPONSES['/admin/requeue-dead-letter'] = { requeued: 4 }
  RESPONSES['/admin/reconcile-jobs'] = { jobs_created: 7 }
  await withDispatch(async () => {
    const tabs = [...document.querySelectorAll('button[aria-pressed]')].map(b => b.textContent)
    assert.deepEqual(tabs, ['Dispatch Batch', 'Confirm Submitted', 'Requeue Dead-Letter', 'Reconcile Jobs'])
    await click('Requeue Dead-Letter')
    act(() => [...document.querySelectorAll('button')].filter(b => b.textContent === 'Requeue Dead-Letter').at(-1).click())
    await settle()
    assert.match(text(), /Jobs requeued4/)
    await click('Reconcile Jobs')
    await click('Run Reconcile')
    assert.match(text(), /Jobs created7/)
  })
  globalThis.fetch = async (url) => new URL(url, 'http://localhost').pathname === '/auth/me' ? new Response(null, { status: 404 }) : apiFetch(url)
  await withDispatch(async () => {
    assert.match(text(), /Operator actions are not available from the dashboard/)
    assert.equal(document.querySelectorAll('button').length, 0, 'the read-only fallback (#176) offers no action')
  })
  globalThis.fetch = apiFetch

  // --- API outage: the app shell renders and claims nothing about health ---
  const stubbedFetch = globalThis.fetch
  const consoleError = console.error
  globalThis.fetch = async (url) => { requests.push({ path: url }); throw new TypeError('fetch failed') }
  console.error = () => {} // the auth provider logs the failed request
  await withPage('/src/App.tsx', async () => {
    assert.ok(requests.length > 0, 'the app tried the API')
    const shell = document.querySelector('aside').textContent
    assert.match(shell, /Auto-refresh/, 'the sidebar renders')
    assert.doesNotMatch(shell, /Healthy|Connected/, 'no health claim while the API is unreachable')
  })
  globalThis.fetch = stubbedFetch
  console.error = consoleError
} finally {
  await vite.close()
  await window.happyDOM.close()
}

console.log('check-triage: ok')
