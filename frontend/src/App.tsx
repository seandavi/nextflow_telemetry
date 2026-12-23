import { useEffect, useState } from 'react'
import { LayoutDashboard, BarChart2, Library, GitBranch, FlaskConical, SendHorizonal, Server, Users, Activity, LogIn, LogOut, type LucideIcon } from 'lucide-react'
import { T } from './tokens'
import { MOCK_HEALTH } from './lib/mock-data'
import { AuthProvider, useAuth } from './lib/auth'
import OverviewPage from './pages/OverviewPage'
import MetricsPage from './pages/MetricsPage'
import WorkflowsPage from './pages/WorkflowsPage'
import SamplesPage from './pages/SamplesPage'
import CohortsPage from './pages/CohortsPage'
import StudiesPage from './pages/StudiesPage'
import DispatchPage from './pages/DispatchPage'
import RunsPage from './pages/RunsPage'
import InfraPage from './pages/InfraPage'

type NavId = 'overview' | 'metrics' | 'workflows' | 'samples' | 'studies' | 'cohorts' | 'dispatch' | 'runs' | 'infra'

const NAV: Array<{ id: NavId; label: string; icon: LucideIcon; sub: string }> = [
  { id: 'overview',  label: 'Overview',        icon: LayoutDashboard, sub: 'Pipeline health'      },
  { id: 'metrics',   label: 'Process Metrics', icon: BarChart2,       sub: 'Failures & resources' },
  { id: 'workflows', label: 'Workflows',        icon: GitBranch,       sub: 'Registry'             },
  { id: 'samples',   label: 'Samples',          icon: FlaskConical,    sub: 'Catalog'              },
  { id: 'studies',   label: 'Studies',          icon: Library,         sub: 'cMD study progress'   },
  { id: 'cohorts',   label: 'Cohorts',          icon: Users,           sub: 'Collection summary'   },
  { id: 'dispatch',  label: 'Dispatch',         icon: SendHorizonal,   sub: '& Admin'              },
  { id: 'runs',      label: 'Runs',             icon: Activity,        sub: 'Run health & deaths'  },
  { id: 'infra',     label: 'Infrastructure',   icon: Server,          sub: 'Daemon fleet'         },
]

function UserChip() {
  const { user, loading, available, signIn, signOut } = useAuth()
  if (loading) return null
  if (!available) {
    return (
      <div style={{ fontSize: 11, color: T.muted, lineHeight: 1.5 }}>
        Read-only. Sign-in and operator actions are not available from the dashboard until #176.
      </div>
    )
  }
  if (!user) {
    return (
      <button onClick={signIn} style={{
        display: 'flex', alignItems: 'center', gap: 8,
        width: '100%', padding: '8px 10px',
        background: 'oklch(0.65 0.16 160 / 0.12)',
        border: '1px solid oklch(0.65 0.16 160 / 0.25)',
        color: T.accent, fontSize: 12, fontWeight: 600,
        borderRadius: 6, cursor: 'pointer', textAlign: 'left',
        fontFamily: 'DM Sans, sans-serif',
      }}>
        <LogIn size={14} aria-hidden="true" />
        Sign in with Google
      </button>
    )
  }
  // Local part of the email keeps the chip compact when sidebar is narrow.
  const display = user.email.split('@')[0]
  const roleColor = user.role === 'admin' ? T.green
                  : user.role === 'contributor' ? T.amber
                  : T.muted
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8,
      padding: '6px 8px', background: 'rgba(255,255,255,0.04)',
      border: '1px solid rgba(255,255,255,0.08)', borderRadius: 6,
    }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 11, color: T.text, fontWeight: 600,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={user.email}>
          {display}
        </div>
        <div style={{ fontSize: 9, color: roleColor, letterSpacing: '0.05em',
          textTransform: 'uppercase', marginTop: 1 }}>
          {user.role ?? 'no role'}
        </div>
      </div>
      <button type="button" onClick={() => { void signOut() }} title="Sign out" aria-label="Sign out" style={{
        background: 'transparent', border: 'none', color: T.muted,
        cursor: 'pointer', padding: 4, display: 'flex', alignItems: 'center',
      }}>
        <LogOut size={13} aria-hidden="true" />
      </button>
    </div>
  )
}

function HealthDot() {
  const h = MOCK_HEALTH
  const ok = h.status === 'Healthy' && h.database === 'Connected'
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <span aria-hidden="true" style={{
        width: 7, height: 7, borderRadius: '50%',
        background: ok ? T.green : T.red,
        boxShadow: ok ? `0 0 6px ${T.green}` : `0 0 6px ${T.red}`,
      }} />
      <span style={{ fontSize: 11, color: T.muted }}>{ok ? 'Healthy' : 'Degraded'}</span>
    </div>
  )
}

const POLL_OPTIONS = [
  { label: '10s',  value: 10_000  },
  { label: '30s',  value: 30_000  },
  { label: '1 min', value: 60_000 },
  { label: '2 min', value: 120_000 },
]

function Sidebar({ active, onNav, pollInterval, onPollInterval }: {
  active: NavId
  onNav: (id: NavId) => void
  pollInterval: number
  onPollInterval: (ms: number) => void
}) {
  return (
    <aside style={{
      width: 220, flexShrink: 0,
      background: T.sidebar,
      borderRight: '1px solid rgba(255,255,255,0.06)',
      display: 'flex', flexDirection: 'column',
      height: '100vh', position: 'sticky', top: 0,
    }}>
      <div style={{ padding: '22px 20px 18px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {/* Decorative mark: the "Nextflow Telemetry" text beside it is the accessible name. */}
          <div aria-hidden="true" style={{
            width: 28, height: 28, borderRadius: 6,
            background: 'oklch(0.65 0.16 160)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 14, color: '#000', fontWeight: 700,
          }}>N</div>
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: T.text, lineHeight: 1.2 }}>Nextflow</div>
            <div style={{ fontSize: 10, color: T.muted, letterSpacing: '0.06em', textTransform: 'uppercase' }}>Telemetry</div>
          </div>
        </div>
      </div>

      <nav aria-label="Main" style={{ flex: 1, padding: '12px 10px', overflowY: 'auto' }}>
        {NAV.map(item => {
          const isActive = active === item.id
          return (
            <a key={item.id} href={pathFor(item.id)} aria-current={isActive ? 'page' : undefined}
              onClick={e => {
                // Let modified clicks (new tab/window) fall through to the real link.
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                e.preventDefault()
                onNav(item.id)
              }}
              style={{
              width: '100%', display: 'flex', alignItems: 'center', gap: 12, textDecoration: 'none',
              padding: '9px 10px', borderRadius: 6, marginBottom: 2,
              background: isActive ? 'oklch(0.65 0.16 160 / 0.12)' : 'transparent',
              border: `1px solid ${isActive ? 'oklch(0.65 0.16 160 / 0.25)' : 'transparent'}`,
              cursor: 'pointer', textAlign: 'left', transition: 'all 0.15s',
            }}
              onMouseEnter={e => { if (!isActive) e.currentTarget.style.background = 'rgba(255,255,255,0.04)' }}
              onMouseLeave={e => { if (!isActive) e.currentTarget.style.background = 'transparent' }}
            >
              <item.icon size={16} aria-hidden="true" style={{
                color: isActive ? T.accent : T.muted, flexShrink: 0,
              }} />
              <div>
                <div style={{ fontSize: 13, fontWeight: isActive ? 600 : 500, color: isActive ? T.text : T.muted }}>
                  {item.label}
                </div>
                <div style={{ fontSize: 10, color: isActive ? T.accent : T.muted, marginTop: 1 }}>
                  {item.sub}
                </div>
              </div>
            </a>
          )
        })}
      </nav>

      <div style={{
        padding: '14px 16px', borderTop: '1px solid rgba(255,255,255,0.06)',
        display: 'flex', flexDirection: 'column', gap: 10,
      }}>
        <UserChip />
        <HealthDot />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <label htmlFor="auto-refresh" style={{ fontSize: 10, color: T.muted }}>Auto-refresh</label>
          <select
            id="auto-refresh"
            value={pollInterval}
            onChange={e => onPollInterval(Number(e.target.value))}
            style={{
              background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.15)',
              color: T.text, fontSize: 11, borderRadius: 4, padding: '2px 4px', cursor: 'pointer',
            }}
          >
            {POLL_OPTIONS.map(o => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </div>
        <div style={{ fontSize: 10, color: T.muted, fontFamily: 'DM Mono, monospace' }}>v0.1.0</div>
      </div>
    </aside>
  )
}

const pathFor = (id: NavId): string => (id === 'overview' ? '/' : `/${id}`)

// ponytail: path <-> page sync so pages are linkable (e.g. /studies); swap for a router when pages need params.
const pageFromPath = (): NavId =>
  NAV.find(n => `/${n.id}` === window.location.pathname)?.id ?? 'overview'

export default function App() {
  const [page, setPageState] = useState<NavId>(pageFromPath)
  const setPage = (id: NavId) => {
    setPageState(id)
    window.history.pushState(null, '', pathFor(id))
  }
  useEffect(() => {
    const onPop = () => setPageState(pageFromPath())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const [pollInterval, setPollInterval] = useState(30_000)

  const pageMap: Record<NavId, React.ReactElement> = {
    overview:  <OverviewPage  pollInterval={pollInterval} />,
    metrics:   <MetricsPage   pollInterval={pollInterval} />,
    workflows: <WorkflowsPage pollInterval={pollInterval} />,
    samples:   <SamplesPage   pollInterval={pollInterval} />,
    studies:   <StudiesPage   pollInterval={pollInterval} />,
    cohorts:   <CohortsPage   pollInterval={pollInterval} />,
    dispatch:  <DispatchPage />,
    runs:      <RunsPage      pollInterval={pollInterval} />,
    infra:     <InfraPage     pollInterval={pollInterval} />,
  }

  return (
    <AuthProvider>
      <div style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}>
        <Sidebar active={page} onNav={setPage} pollInterval={pollInterval} onPollInterval={setPollInterval} />
        <main style={{ flex: 1, overflowY: 'auto', background: '#080c14' }}>
          {pageMap[page]}
        </main>
      </div>
    </AuthProvider>
  )
}
