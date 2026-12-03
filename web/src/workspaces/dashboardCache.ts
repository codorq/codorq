export type DashboardCacheEnvelope<T> = {
  version: string
  createdAt: number
  data: T
}

export type DashboardCacheStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const DASHBOARD_CACHE_STORAGE_PREFIX = 'codorq.dashboard.cache'
export const DASHBOARD_CACHE_MAX_AGE_MS = 30 * 1000

/**
 * Session storage gives a document a few megabytes at most, shared with everything else the tab
 * keeps. A busy workspace serializes far past that — the live repro was 1126 tasks — so the write
 * used to fail on exactly the workspaces the cache exists to accelerate.
 */
export const DASHBOARD_CACHE_MAX_BYTES = 256 * 1024
export const DASHBOARD_CACHE_MAX_EVENTS = 50
export const DASHBOARD_CACHE_MAX_TRANSITIONS = 20

export const dashboardCacheKey = (namespace: string, suffix: string) =>
  `${DASHBOARD_CACHE_STORAGE_PREFIX}.${namespace}.${suffix}`

export type DashboardWorkspacePayload = {
  bootstrap: unknown
  graph?: unknown
  events?: unknown[]
  sessions?: unknown[]
  transitions?: unknown[]
  partial?: boolean
}

/**
 * The task graph is the only unbounded part of the payload, and it is the one part that cannot be
 * cut down honestly: a cached slice of a 1126-task list would paint a workspace that looks smaller
 * and calmer than it is. So the graph is cached whole or not at all — an oversized workspace keeps
 * the cheap, bounded context (workspace, agents, lead history) and lets the task list arrive from
 * the network, which is a slower first paint but never a wrong one.
 */
export function boundDashboardWorkspacePayload(payload: DashboardWorkspacePayload): DashboardWorkspacePayload {
  const bounded: DashboardWorkspacePayload = {
    bootstrap: payload.bootstrap,
    graph: payload.graph,
    events: (payload.events || []).slice(0, DASHBOARD_CACHE_MAX_EVENTS),
    sessions: payload.sessions || [],
    transitions: (payload.transitions || []).slice(0, DASHBOARD_CACHE_MAX_TRANSITIONS)
  }
  if (serializedBytes(bounded) <= DASHBOARD_CACHE_MAX_BYTES) return bounded
  return { ...bounded, graph: undefined, events: [], partial: true }
}

/**
 * A partial envelope carries bootstrap but no graph, so hydrating it makes the workspace look
 * settled while the task list is still in flight — the board would read as fully loaded with zero
 * tasks, which is the one thing an operator must never see on the busy workspaces this cache
 * exists for. The board therefore keeps its loading state until the network answers with a graph.
 */
export function isDashboardBoardLoading(input: {
  loadingWorkspaceList: boolean
  hasBootstrap: boolean
  hydratedGraphMissing: boolean
  refreshingWorkspace: boolean
}): boolean {
  if (input.loadingWorkspaceList) return true
  return (!input.hasBootstrap || input.hydratedGraphMissing) && input.refreshingWorkspace
}

/**
 * Whether the workspace list's "still loading" flag should start true on mount. Starting it
 * false unconditionally meant the very first render -- before the mount fetch effect has run at
 * all -- read as "loaded, zero workspaces" instead of "haven't fetched yet," which is the exact
 * false-empty flash reported live (task 43ea0a4f): a genuinely empty nav that self-corrected
 * once the effect ran, with no operator action. A still-valid cached list is trustworthy enough
 * to render immediately without a loading flash.
 */
export function computeInitialWorkspaceListLoading<T>(cachedWorkspaces: T[] | null): boolean {
  return cachedWorkspaces === null
}

/**
 * Whether a just-received empty workspace list should be treated as suspicious and retried
 * rather than accepted immediately. Only fires when there was trustworthy non-empty data before
 * this fetch (cache or an earlier successful fetch this mount) and a bounded retry budget
 * remains -- a genuinely empty namespace is still accepted once retries are exhausted, and a
 * namespace that was already empty is never held up waiting for data that will not arrive
 * (task 43ea0a4f AC3: a transient empty response must not silently clobber known-good data).
 */
export function isSuspiciousEmptyWorkspaceResponse(input: {
  receivedCount: number
  hadNonEmptyData: boolean
  attempt: number
  maxAttempts: number
}): boolean {
  return input.receivedCount === 0 && input.hadNonEmptyData && input.attempt < input.maxAttempts
}

export function hydratedWithoutGraph(payload: Pick<DashboardWorkspacePayload, 'graph' | 'partial'>): boolean {
  return payload.partial === true || !payload.graph
}

export type WorkspaceListLoadResult<W, S> =
  | { ok: true; workspaces: W[]; summaries: S[]; attempts: number }
  | { ok: false; error: unknown; attempts: number }

/**
 * The bounded fetch/retry orchestration behind the workspace list, extracted from
 * WorkspacesTab.tsx so the empty-then-success and failure-then-success sequences required by
 * task 43ea0a4f AC5 are testable without a React render harness (this repo has none). Contains no
 * React state: the caller owns cancellation and committing the result.
 */
export async function loadWorkspaceListWithRetry<W, S>(input: {
  fetchWorkspaces: () => Promise<{ workspaces: W[] }>
  fetchSummaries: () => Promise<{ summaries: S[] }>
  hadNonEmptyData: boolean
  retryDelaysMs: number[]
  sleep?: (ms: number) => Promise<void>
}): Promise<WorkspaceListLoadResult<W, S>> {
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))

  const attempt = async (attemptIndex: number): Promise<WorkspaceListLoadResult<W, S>> => {
    try {
      const [wsData, sumData] = await Promise.all([input.fetchWorkspaces(), input.fetchSummaries()])
      const workspaces = wsData.workspaces || []
      const summaries = sumData.summaries || []
      if (isSuspiciousEmptyWorkspaceResponse({
        receivedCount: workspaces.length,
        hadNonEmptyData: input.hadNonEmptyData,
        attempt: attemptIndex,
        maxAttempts: input.retryDelaysMs.length
      })) {
        await sleep(input.retryDelaysMs[attemptIndex])
        return attempt(attemptIndex + 1)
      }
      return { ok: true, workspaces, summaries, attempts: attemptIndex + 1 }
    } catch (error) {
      if (attemptIndex < input.retryDelaysMs.length) {
        await sleep(input.retryDelaysMs[attemptIndex])
        return attempt(attemptIndex + 1)
      }
      return { ok: false, error, attempts: attemptIndex + 1 }
    }
  }

  return attempt(0)
}

function serializedBytes(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? Number.POSITIVE_INFINITY
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

export type DashboardCacheHandle = {
  read<T>(key: string): T | null
  write<T>(key: string, data: T): void
  remove(key: string): void
  isDisabled(): boolean
}

/**
 * One failed write is enough to know this session cannot afford the cache: retrying on every refresh
 * only repeats the eviction churn and the console noise. The failing key is dropped so a stale
 * envelope can never outlive the data it was written for, and the cache goes quiet for the session
 * while the fresh network data keeps rendering exactly as it did before.
 */
export function createDashboardCache(
  storage: DashboardCacheStorage | null,
  options: { version: string; now?: () => number; onDisabled?: (error: unknown) => void } = { version: '' }
): DashboardCacheHandle {
  const now = options.now || (() => Date.now())
  let disabled = false

  return {
    isDisabled: () => disabled,
    read<T>(key: string): T | null {
      if (!storage) return null
      try {
        const cached = storage.getItem(key)
        if (!cached) return null
        const parsed = JSON.parse(cached) as Partial<DashboardCacheEnvelope<T>>
        if (parsed.version !== options.version || typeof parsed.createdAt !== 'number') return null
        if (now() - parsed.createdAt > DASHBOARD_CACHE_MAX_AGE_MS) return null
        return (parsed.data ?? null) as T | null
      } catch {
        return null
      }
    },
    write<T>(key: string, data: T): void {
      if (!storage || disabled) return
      try {
        storage.setItem(key, JSON.stringify({
          version: options.version,
          createdAt: now(),
          data
        } satisfies DashboardCacheEnvelope<T>))
      } catch (error) {
        disabled = true
        try {
          storage.removeItem(key)
        } catch {
          // a storage that cannot even drop a key is beyond rescue; the cache is already off
        }
        options.onDisabled?.(error)
      }
    },
    remove(key: string): void {
      if (!storage) return
      try {
        storage.removeItem(key)
      } catch {
        // ignore cache cleanup failures
      }
    }
  }
}
