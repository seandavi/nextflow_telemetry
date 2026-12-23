// Legibility regression checks (#121): `npm run check`.
// Vite compiles the pages so they can be rendered to HTML without a browser.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { exitLabel, runLabel } from '../src/lib/legibility.ts'

const KILLED = 'killed (no exit code — OOM/timeout?)'
const run = {
  run_name: 'r01a2969d-1638-736d-82a0-ce103b19571a', workflow_id: 'cmgd_mpa4.2', workflow_version: '2.3.0',
  status: 'failed', classification: 'ended-no-log', wrapper_exit_code: null, claimed_at: null,
}

// --- labels ---
assert.equal(runLabel(run), 'cmgd_mpa4.2 2.3.0 · 3b19571a')
assert.equal(runLabel({ ...run, workflow_id: null, workflow_version: null }), 'unknown workflow · 3b19571a')
assert.equal(exitLabel('2147483647'), KILLED)
assert.equal(exitLabel('2147483647', 'exit '), KILLED)
assert.equal(exitLabel('137', 'exit '), 'exit 137')
assert.equal(exitLabel('0'), '0')
assert.equal(exitLabel(null), '—')
assert.equal(exitLabel('', 'exit '), '—')

// --- no page prints a task exit code without exitLabel ---
const pages = new URL('../src/pages/', import.meta.url)
for (const f of readdirSync(pages).filter(f => f.endsWith('.tsx'))) {
  const s = readFileSync(new URL(f, pages), 'utf8')
  assert.doesNotMatch(s, />\s*(exit )?\{\w+\.exit_code\b[^}]*\}|>\s*exit \{/, `${f}: raw exit code; use exitLabel`)
}

// --- rendered pages ---
const vite = await createServer({
  root: new URL('..', import.meta.url).pathname, appType: 'custom', logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
})
try {
  const { RunsTable } = await vite.ssrLoadModule('/src/pages/RunsPage.tsx')
  const table = (runs) => renderToStaticMarkup(h(RunsTable, { runs, onSelect() {} }))
  const broken = table([run])
  assert.match(broken, />cmgd_mpa4\.2 2\.3\.0 · 3b19571a<\/button>/, 'the Run column shows the label')
  assert.ok(broken.includes(`title="${run.run_name}"`), 'the full run name stays in the tooltip')
  assert.match(broken, /never uploaded \.nextflow\.log/, 'ended-no-log is explained in the list')
  assert.doesNotMatch(broken, /no heartbeat for/, 'states that are not listed are not explained')
  assert.doesNotMatch(table([{ ...run, classification: 'completed' }]), /What the states mean/)

  const { AuthProvider } = await vite.ssrLoadModule('/src/lib/auth.tsx')
  const { default: WorkflowsPage } = await vite.ssrLoadModule('/src/pages/WorkflowsPage.tsx')
  const pressed = renderToStaticMarkup(h(AuthProvider, null, h(WorkflowsPage))).match(/aria-pressed="true"[^>]*>[^<]*/g)
  assert.equal(pressed?.length, 1)
  assert.match(pressed[0], />Active$/, 'Workflows opens on the Active filter')
} finally {
  await vite.close()
}

console.log('check-legibility: ok')
