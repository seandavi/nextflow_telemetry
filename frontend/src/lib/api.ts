import type {
  HealthResponse,
  WorkflowResponse,
  WorkflowRegisterRequest,
  WorkflowJobSummary,
  ProcessSummaryResponse,
  ProcessFailuresResponse,
  ProcessRetriesResponse,
  ProcessResourcesByAttemptResponse,
  ProcessFailureSignaturesResponse,
  ProcessTimelineResponse,
  CompletionTimelineResponse,
  TasksResponse,
  TaskLogsResponse,
  RunningProcessesResponse,
  DispatchBatchResponse,
  ReconcileResult,
  RequeueResult,
  RequeueDlqResult,
  WatchdogResult,
  DispatchabilityResult,
  SampleResponse,
  SampleListResponse,
  CollectionFacetsResponse,
  SampleRegisterRequest,
  SubmittedRequest,
  DaemonAgentResponse,
  RunsListResponse,
  RunDetail,
  CohortListItem,
  CohortLeaderboardRow,
  CohortSummaryResponse,
  CohortFailuresResponse,
} from '../types'

export interface MetricsFilters {
  workflowId?: string
  workflowVersion?: string
  windowHours?: number
  windowDays?: number
  since?: string
  until?: string
  runName?: string
  sampleId?: string
}

function metricsParams(f: MetricsFilters, extra?: Record<string, string | number>): string {
  const p = new URLSearchParams()
  if (f.workflowId)      p.set('workflow_id',      f.workflowId)
  if (f.workflowVersion) p.set('workflow_version',  f.workflowVersion)
  if (f.windowHours)     p.set('window_hours',      String(f.windowHours))
  else if (f.windowDays) p.set('window_days',       String(f.windowDays))
  if (f.since)           p.set('since',             f.since)
  if (f.until)           p.set('until',             f.until)
  if (f.runName)         p.set('run_name',          f.runName)
  if (f.sampleId)        p.set('sample_id',         f.sampleId)
  if (extra) Object.entries(extra).forEach(([k, v]) => p.set(k, String(v)))
  const s = p.toString()
  return s ? `?${s}` : ''
}

export const API_BASE = (import.meta.env.VITE_API_URL ?? '') + '/api'
const BASE = API_BASE

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

// The v2 API answers 501 for routes it knows but does not serve yet (the
// per-task historical tier, #175). Panels render <NotAvailable /> for it
// rather than spinning or showing zeros.
export const NOT_AVAILABLE = 'not-available'
export type NotAvailableValue = typeof NOT_AVAILABLE

export function unless501<T>(p: Promise<T>): Promise<T | NotAvailableValue> {
  return p.catch((e: unknown) => {
    if (e instanceof ApiError && e.status === 501) return NOT_AVAILABLE
    throw e
  })
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    // Send the session cookie on cross-origin requests so the API can
    // resolve the current user. CORS on the API side already sets
    // Access-Control-Allow-Credentials: true with an explicit origin
    // (not "*"), which is what makes this combination valid.
    credentials: 'include',
  })
  if (!res.ok) throw new ApiError(res.status, `${method} ${path} → ${res.status}`)
  return res.json() as Promise<T>
}

const get  = <T>(path: string) => req<T>('GET', path)
const post = <T>(path: string, body?: unknown) => req<T>('POST', path, body)
const patch = <T>(path: string, body?: unknown) => req<T>('PATCH', path, body)

export const api = {
  health: () => get<HealthResponse>('/health'),

  workflows: {
    list:       ()                           => get<WorkflowResponse[]>('/workflows'),
    create:     (body: WorkflowRegisterRequest) => post<WorkflowResponse>('/workflows', body),
    setStatus:  (id: number, status: string) =>
      patch<WorkflowResponse>(`/workflows/${id}/status`, { status }),
    jobSummary: (workflowPk: number)         => get<WorkflowJobSummary>(`/workflows/${workflowPk}/job-summary`),
  },

  samples: {
    list:   (offset: number, limit: number, search?: string, collection?: string) => {
      const params = new URLSearchParams({ offset: String(offset), limit: String(limit) })
      if (search) params.set('search', search)
      if (collection) params.set('collection', collection)
      return get<SampleListResponse>(`/samples?${params}`)
    },
    collectionFacets: () => get<CollectionFacetsResponse>('/samples/facets/collections'),
    create: (body: SampleRegisterRequest) => post<SampleResponse>('/samples', body),
  },

  metrics: {
    running:    () => get<RunningProcessesResponse>('/metrics/processes/running'),
    summary:    (f: MetricsFilters = {}) => get<ProcessSummaryResponse>(`/metrics/processes/summary${metricsParams(f)}`),
    failures:   (f: MetricsFilters = {}) => get<ProcessFailuresResponse>(`/metrics/processes/failures${metricsParams(f)}`),
    retries:    (f: MetricsFilters = {}) => get<ProcessRetriesResponse>(`/metrics/processes/retries${metricsParams(f)}`),
    resources:  (f: MetricsFilters = {}) => get<ProcessResourcesByAttemptResponse>(`/metrics/processes/resources-by-attempt${metricsParams(f)}`),
    signatures: (f: MetricsFilters = {}) => get<ProcessFailureSignaturesResponse>(`/metrics/processes/failure-signatures${metricsParams(f)}`),
    timeline:   (f: MetricsFilters = {}, bucket: 'hour' | 'day' | 'week' = 'hour') =>
      get<ProcessTimelineResponse>(`/metrics/processes/timeline${metricsParams(f, { bucket })}`),
    taskLogs: (runName: string, taskHash: string) =>
      get<TaskLogsResponse>(`/task-logs/${encodeURIComponent(runName)}/${taskHash}`),
    tasks: (f: MetricsFilters = {}, extra: { process?: string; status?: string; limit?: number; offset?: number } = {}) => {
      const e: Record<string, string | number> = {}
      if (extra.process) e['process'] = extra.process
      if (extra.status)  e['status']  = extra.status
      if (extra.limit  != null) e['limit']  = extra.limit
      if (extra.offset != null) e['offset'] = extra.offset
      return get<TasksResponse>(`/metrics/processes/tasks${metricsParams(f, e)}`)
    },
  },

  jobs: {
    completionTimeline: () => get<CompletionTimelineResponse>('/jobs/completion-timeline'),
  },

  dispatch: {
    batch:          (workflow_id?: string, limit?: number) =>
      post<DispatchBatchResponse>('/dispatch/batch', { workflow_id, limit }),
    submitted:      (body: SubmittedRequest) => post<void>('/dispatch/submitted', body),
    requeueExpired: () => post<RequeueResult>('/dispatch/requeue-expired'),
  },

  admin: {
    reconcile: () => post<ReconcileResult>('/admin/reconcile-jobs'),
    requeueDeadLetter: () => post<RequeueDlqResult>('/admin/requeue-dead-letter'),
    heartbeatWatchdog: (staleAfterMinutes?: number) =>
      post<WatchdogResult>(`/admin/heartbeat-watchdog${staleAfterMinutes != null ? `?stale_after_minutes=${staleAfterMinutes}` : ''}`),
    dispatchability: () => get<DispatchabilityResult>('/admin/dispatchability'),
  },

  daemons: {
    list: (activeOnly = false) =>
      get<DaemonAgentResponse[]>(`/daemons/${activeOnly ? '?active_only=true' : ''}`),
  },

  runs: {
    list: (opts: { status?: string; workflowId?: string; limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams()
      if (opts.status) p.set('status', opts.status)
      if (opts.workflowId) p.set('workflow_id', opts.workflowId)
      if (opts.limit) p.set('limit', String(opts.limit))
      if (opts.offset) p.set('offset', String(opts.offset))
      const qs = p.toString()
      return get<RunsListResponse>(`/runs${qs ? `?${qs}` : ''}`)
    },
    get: (runName: string) => get<RunDetail>(`/runs/${encodeURIComponent(runName)}`),
  },

  cohorts: {
    list: () => get<CohortListItem[]>('/cohorts'),
    leaderboard: () => get<CohortLeaderboardRow[]>('/cohorts/leaderboard'),
    summary: (collectionId: string, opts: { workflowId?: string; workflowVersion?: string } = {}) => {
      const p = new URLSearchParams()
      if (opts.workflowId)      p.set('workflow_id',      opts.workflowId)
      if (opts.workflowVersion) p.set('workflow_version', opts.workflowVersion)
      const q = p.toString()
      return get<CohortSummaryResponse>(`/cohorts/${encodeURIComponent(collectionId)}/summary${q ? `?${q}` : ''}`)
    },
    failures: (collectionId: string, process: string, opts: { workflowId?: string; workflowVersion?: string; limit?: number; offset?: number } = {}) => {
      const p = new URLSearchParams({ process })
      if (opts.workflowId)      p.set('workflow_id',      opts.workflowId)
      if (opts.workflowVersion) p.set('workflow_version', opts.workflowVersion)
      if (opts.limit != null)   p.set('limit',            String(opts.limit))
      if (opts.offset)          p.set('offset',           String(opts.offset))
      return get<CohortFailuresResponse>(`/cohorts/${encodeURIComponent(collectionId)}/failures?${p}`)
    },
  },
}
