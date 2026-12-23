import { useState, useEffect } from 'react'
import { T } from '../tokens'
import { api } from '../lib/api'
import type { TaskLogsResponse } from '../types'

/** The captured .command.err / .out / .sh of one task, opening on .command.err. */
export default function TaskLogViewer({ runName, taskHash }: { runName: string; taskHash: string }) {
  const [logs, setLogs] = useState<TaskLogsResponse | null>(null)
  const [activeLog, setActiveLog] = useState<'command_sh' | 'command_out' | 'command_err'>('command_err')

  useEffect(() => {
    api.metrics.taskLogs(runName, taskHash).then(setLogs).catch(console.error)
  }, [runName, taskHash])

  if (!logs) return <div style={{ color: T.muted, fontSize: 12, padding: 8 }}>Loading logs…</div>
  if (logs.logs.length === 0) {
    return (
      <div style={{ color: T.muted, fontSize: 12, padding: '8px 0' }}>
        No logs captured for this task. Run <code>nf-client upload-logs</code> after the pipeline completes.
      </div>
    )
  }

  const logTypes = logs.logs.map(l => l.log_type)
  const current = logs.logs.find(l => l.log_type === activeLog) ?? logs.logs[0]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 4 }}>
        {(['command_err', 'command_out', 'command_sh'] as const).map(lt => (
          logTypes.includes(lt) && (
            <button key={lt} type="button" aria-pressed={activeLog === lt} onClick={() => setActiveLog(lt)} style={{
              background: activeLog === lt ? T.accentDim : T.elevated,
              border: `1px solid ${activeLog === lt ? T.accent : T.border}`,
              color: activeLog === lt ? T.accent : T.muted,
              borderRadius: 4, padding: '2px 10px', fontSize: 11,
              fontWeight: 600, cursor: 'pointer', fontFamily: 'DM Mono, monospace',
            }}>{lt === 'command_err' ? '.command.err' : lt === 'command_out' ? '.command.out' : '.command.sh'}</button>
          )
        ))}
      </div>
      {current && (
        <pre style={{
          background: '#0a0f1a', border: `1px solid ${T.border}`, borderRadius: 6,
          padding: 12, fontSize: 11, fontFamily: 'DM Mono, monospace', color: T.text,
          maxHeight: 300, overflowY: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
          margin: 0,
        }}>
          {current.content || '(empty)'}
        </pre>
      )}
    </div>
  )
}
