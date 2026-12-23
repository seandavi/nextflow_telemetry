// Self-check for the live running-samples helpers: `npm run check`.
import assert from 'node:assert/strict'
import { elapsedSeconds, fmtElapsed, sortRunningSamples, filterRunningSamples } from '../src/lib/runningSamples.ts'

const now = Date.parse('2026-12-23T12:00:00Z')
assert.equal(elapsedSeconds('2026-12-23T11:59:15Z', now), 45)
assert.equal(elapsedSeconds('2026-12-23T12:00:30Z', now), 0)
assert.equal(elapsedSeconds(null, now), null)
assert.equal(elapsedSeconds('not a date', now), null)

assert.equal(fmtElapsed(null), '—')
assert.equal(fmtElapsed(45), '45s')
assert.equal(fmtElapsed(12 * 60 + 5), '12m 05s')
assert.equal(fmtElapsed(3 * 3600 + 7 * 60 + 59), '3h 07m')
assert.equal(fmtElapsed(2 * 86400 + 4 * 3600), '2d 04h')

const s = (sample_id, run_name, started, procs = ['P']) => ({
  sample_id, tag: sample_id, run_name, run_id: null, workflow_id: 'wf', workflow_version: '1',
  run_started_at: null, current_process: procs[0], current_process_started_at: started,
  processes: procs.map(process => ({ process, task_name: null, started_at: started })),
})
const rows = [
  s('b', 'r1', '2026-12-23T11:00:00.000Z'),
  s('a', 'r2', '2026-12-23T10:00:00.000Z', ['ev:KRAKEN', 'ev:FASTP']),
  s('a', 'r1', '2026-12-23T11:00:00.000Z'),
]
assert.deepEqual(sortRunningSamples(rows).map(r => `${r.sample_id}/${r.run_name}`), ['a/r2', 'a/r1', 'b/r1'])
assert.equal(rows[0].sample_id, 'b', 'sort does not mutate its input')

assert.equal(filterRunningSamples(rows, '').length, 3)
assert.deepEqual(filterRunningSamples(rows, 'fastp').map(r => r.run_name), ['r2'])
assert.deepEqual(filterRunningSamples(rows, ' R1 ').map(r => r.sample_id), ['b', 'a'])

console.log('running-samples checks passed')
