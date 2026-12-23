// Failure-triage regression checks (#120): `npm run check`.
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
  return path in RESPONSES ? Response.json(RESPONSES[path]) : Response.json({}, { status: 501 })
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
const lastTasksRequest = () => requests.filter(r => r.path === '/metrics/processes/tasks').at(-1)?.params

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
} finally {
  await vite.close()
  await window.happyDOM.close()
}

console.log('check-triage: ok')
