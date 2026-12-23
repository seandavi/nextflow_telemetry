// Human-readable labels for run names and exit codes (#121).
// No React imports, so scripts/check-legibility.mjs can load this under plain Node.

interface RunIdentity {
  run_name: string
  workflow_id: string | null
  workflow_version: string | null
}

/** Workflow, version and the last 8 characters of the run name. The start of a UUIDv7 is a
 *  timestamp, so runs claimed together share it; the end is random. */
export function runLabel(r: RunIdentity): string {
  const workflow = [r.workflow_id, r.workflow_version].filter(Boolean).join(' ') || 'unknown workflow'
  return `${workflow} · ${r.run_name.slice(-8)}`
}

/** Nextflow reports int32 max when a task ended without an exit code. */
const NO_EXIT_CODE = '2147483647'

/** A task exit code for display. `prefix` ("exit ") goes before real codes only. */
export function exitLabel(code: string | null, prefix = ''): string {
  if (code == null || code === '') return '—'
  if (code === NO_EXIT_CODE) return 'killed (no exit code — OOM/timeout?)'
  return prefix + code
}
