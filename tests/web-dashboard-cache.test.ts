import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DASHBOARD_CACHE_MAX_BYTES,
  DASHBOARD_CACHE_MAX_EVENTS,
  DASHBOARD_CACHE_MAX_TRANSITIONS,
  boundDashboardWorkspacePayload,
  computeInitialWorkspaceListLoading,
  createDashboardCache,
  dashboardCacheKey,
  hydratedWithoutGraph,
  isDashboardBoardLoading,
  isSuspiciousEmptyWorkspaceResponse,
  loadWorkspaceListWithRetry,
  type DashboardCacheStorage
} from '../web/src/workspaces/dashboardCache.js'

function fakeStorage(overrides: Partial<DashboardCacheStorage> = {}) {
  const entries = new Map<string, string>()
  const storage: DashboardCacheStorage & { entries: Map<string, string> } = {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value) },
    removeItem: (key) => { entries.delete(key) },
    ...overrides
  }
  return storage
}

function quotaError(): Error {
  const error = new Error('The quota has been exceeded.')
  error.name = 'QuotaExceededError'
  return error
}

function workspacePayload(taskCount: number) {
  return {
    bootstrap: { workspaceId: 'codorq-runtime', agents: [{ id: 'claude-codorq-runtime-532' }] },
    graph: {
      tasks: Array.from({ length: taskCount }, (_, index) => ({
        id: `task-${index}`,
        title: `Task ${index}`,
        description: 'x'.repeat(400)
      }))
    },
    events: Array.from({ length: 400 }, (_, index) => ({ id: `event-${index}` })),
    sessions: [{ agentId: 'claude-codorq-runtime-532' }],
    transitions: Array.from({ length: 80 }, (_, index) => ({ id: `transition-${index}` }))
  }
}

test('a busy workspace is cached within budget instead of failing to cache at all', () => {
  const bounded = boundDashboardWorkspacePayload(workspacePayload(1126))

  assert.ok(
    JSON.stringify(bounded).length <= DASHBOARD_CACHE_MAX_BYTES,
    'the 1126-task workspace from the live repro must now fit the storage budget'
  )
  assert.equal(bounded.graph, undefined, 'the task graph is dropped whole rather than cached as a misleading slice')
  assert.equal(bounded.partial, true)
  assert.equal((bounded.bootstrap as { workspaceId: string }).workspaceId, 'codorq-runtime',
    'the cheap bounded context still survives, so the workspace header paints from cache')
  assert.equal(bounded.transitions?.length, DASHBOARD_CACHE_MAX_TRANSITIONS)
})

test('an ordinary workspace keeps its full task graph and only trims the unbounded tails', () => {
  const bounded = boundDashboardWorkspacePayload(workspacePayload(12))

  assert.equal((bounded.graph as { tasks: unknown[] }).tasks.length, 12, 'no silent truncation of a graph that fits')
  assert.equal(bounded.partial, undefined)
  assert.equal(bounded.events?.length, DASHBOARD_CACHE_MAX_EVENTS)
  assert.equal(bounded.transitions?.length, DASHBOARD_CACHE_MAX_TRANSITIONS)
})

test('a hydrated partial envelope keeps the board loading instead of painting a busy workspace as empty', () => {
  const partial = boundDashboardWorkspacePayload(workspacePayload(1126))
  assert.equal(partial.graph, undefined)
  assert.equal(hydratedWithoutGraph(partial), true)
  assert.equal(
    isDashboardBoardLoading({
      loadingWorkspaceList: false,
      hasBootstrap: true,
      hydratedGraphMissing: hydratedWithoutGraph(partial),
      refreshingWorkspace: true
    }),
    true,
    'hydrating bootstrap without the graph must not present a 1126-task workspace as a settled empty board'
  )

  const complete = boundDashboardWorkspacePayload(workspacePayload(12))
  assert.equal(hydratedWithoutGraph(complete), false)
  assert.equal(
    isDashboardBoardLoading({
      loadingWorkspaceList: false,
      hasBootstrap: true,
      hydratedGraphMissing: hydratedWithoutGraph(complete),
      refreshingWorkspace: true
    }),
    false,
    'a complete envelope still paints immediately, which is the point of the cache'
  )

  assert.equal(
    isDashboardBoardLoading({
      loadingWorkspaceList: false,
      hasBootstrap: true,
      hydratedGraphMissing: true,
      refreshingWorkspace: false
    }),
    false,
    'once the refresh settles the board reports what it actually has, loading forever is not the fix'
  )
  assert.equal(
    isDashboardBoardLoading({
      loadingWorkspaceList: true,
      hasBootstrap: true,
      hydratedGraphMissing: false,
      refreshingWorkspace: false
    }),
    true
  )
})

// Task 43ea0a4f: WorkspacesTab started `loadingWorkspaceList` false unconditionally, so the very
// first render -- before the mount fetch effect had run at all -- read as "loaded, zero
// workspaces" instead of "haven't fetched yet." A live operator saw exactly this: a workspace
// nav that briefly showed no workspaces and self-corrected with no action on their part.
test('computeInitialWorkspaceListLoading starts loading only when there is no cached list to show immediately', () => {
  assert.equal(computeInitialWorkspaceListLoading(null), true, 'cold start / expired cache: nothing to paint yet, must not read as confirmed-empty')
  assert.equal(computeInitialWorkspaceListLoading([]), false, 'a cached empty list is itself a confirmed prior result, not "not yet fetched"')
  assert.equal(computeInitialWorkspaceListLoading([{ id: 'ws1' }]), false, 'cached non-empty data paints immediately without a loading flash')
})

// AC3: a transient empty response must not silently clobber known-good data. Retried while a
// bounded budget remains and prior data was non-empty; accepted immediately once budget is
// exhausted (a genuinely empty namespace must not be held hostage) or once prior data was
// already empty (nothing to protect).
test('isSuspiciousEmptyWorkspaceResponse only retries an empty result that follows known-good data, within budget', () => {
  assert.equal(
    isSuspiciousEmptyWorkspaceResponse({ receivedCount: 0, hadNonEmptyData: true, attempt: 0, maxAttempts: 2 }),
    true,
    'first empty response after good data, retries remain -- must not accept it as the new truth yet'
  )
  assert.equal(
    isSuspiciousEmptyWorkspaceResponse({ receivedCount: 0, hadNonEmptyData: true, attempt: 2, maxAttempts: 2 }),
    false,
    'retry budget exhausted -- must accept it rather than retry forever'
  )
  assert.equal(
    isSuspiciousEmptyWorkspaceResponse({ receivedCount: 0, hadNonEmptyData: false, attempt: 0, maxAttempts: 2 }),
    false,
    'the namespace was already empty -- nothing to protect, accept immediately'
  )
  assert.equal(
    isSuspiciousEmptyWorkspaceResponse({ receivedCount: 3, hadNonEmptyData: true, attempt: 0, maxAttempts: 2 }),
    false,
    'a non-empty response is never suspicious'
  )
})

// Finding bbce6406: AC5 requires a regression that actually drives the bounded retry loop
// through an empty-then-success and a failure-then-success sequence and proves the workspace
// list repopulates, not just the two pure predicates it is built from.
test('loadWorkspaceListWithRetry: an empty response following known-good data retries and repopulates from the later non-empty response', async () => {
  const sleeps: number[] = []
  const fakeSleep = async (ms: number) => { sleeps.push(ms) }
  let call = 0
  const workspaces = [{ id: 'codorq-runtime' }]

  const result = await loadWorkspaceListWithRetry({
    hadNonEmptyData: true,
    retryDelaysMs: [500, 1500],
    sleep: fakeSleep,
    fetchWorkspaces: async () => {
      call += 1
      return { workspaces: call === 1 ? [] : workspaces }
    },
    fetchSummaries: async () => ({ summaries: [] })
  })

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.workspaces, workspaces, 'the final non-empty response must win, never the transient empty one')
  assert.equal(result.attempts, 2)
  assert.deepEqual(sleeps, [500], 'exactly one bounded backoff before the repopulating attempt')
})

test('loadWorkspaceListWithRetry: a thrown fetch failure retries and repopulates from the later successful response', async () => {
  const sleeps: number[] = []
  let call = 0
  const workspaces = [{ id: 'codorq-runtime' }]

  const result = await loadWorkspaceListWithRetry({
    hadNonEmptyData: false,
    retryDelaysMs: [500, 1500],
    sleep: async (ms) => { sleeps.push(ms) },
    fetchWorkspaces: async () => {
      call += 1
      if (call === 1) throw new Error('ECONNRESET')
      return { workspaces }
    },
    fetchSummaries: async () => ({ summaries: [] })
  })

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.workspaces, workspaces)
  assert.equal(result.attempts, 2)
  assert.deepEqual(sleeps, [500])
})

test('loadWorkspaceListWithRetry: exhausting the retry budget on a persistent failure reports failure, never a false-empty success', async () => {
  const sleeps: number[] = []

  const result = await loadWorkspaceListWithRetry({
    hadNonEmptyData: true,
    retryDelaysMs: [500, 1500],
    sleep: async (ms) => { sleeps.push(ms) },
    fetchWorkspaces: async () => { throw new Error('persistent failure') },
    fetchSummaries: async () => ({ summaries: [] })
  })

  assert.equal(result.ok, false, 'a persistent failure must never be reported as a successful empty result')
  assert.equal(result.attempts, 3, 'initial attempt plus both bounded retries')
  assert.deepEqual(sleeps, [500, 1500])
})

test('loadWorkspaceListWithRetry: a genuinely empty namespace is accepted immediately, with no prior data to protect', async () => {
  const sleeps: number[] = []

  const result = await loadWorkspaceListWithRetry({
    hadNonEmptyData: false,
    retryDelaysMs: [500, 1500],
    sleep: async (ms) => { sleeps.push(ms) },
    fetchWorkspaces: async () => ({ workspaces: [] }),
    fetchSummaries: async () => ({ summaries: [] })
  })

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.workspaces, [])
  assert.equal(result.attempts, 1, 'no retry when there was nothing trustworthy to protect')
  assert.deepEqual(sleeps, [])
})

test('a quota failure drops the key, disables the cache for the session, and never throws', () => {
  const key = dashboardCacheKey('work', 'ws.codorq-runtime')
  const storage = fakeStorage({
    setItem: () => { throw quotaError() }
  })
  storage.entries.set(key, 'stale-envelope')
  const failures: unknown[] = []
  const cache = createDashboardCache(storage, { version: '1.0.0', onDisabled: (error) => failures.push(error) })

  assert.doesNotThrow(() => cache.write(key, { bootstrap: {} }))
  assert.equal(storage.entries.has(key), false, 'a stale envelope must not outlive the write that failed to replace it')
  assert.equal(cache.isDisabled(), true)
  assert.equal(failures.length, 1)

  cache.write(key, { bootstrap: {} })
  cache.write(dashboardCacheKey('work', 'workspaces'), [])
  assert.equal(failures.length, 1, 'the cache stays quiet for the session instead of repeating the churn on every refresh')
})

test('reads keep working after a failed write, and reject foreign or expired envelopes', () => {
  const key = dashboardCacheKey('work', 'workspaces')
  let clock = 1_000_000
  const storage = fakeStorage()
  const cache = createDashboardCache(storage, { version: '1.0.0', now: () => clock })

  cache.write(key, [{ id: 'codorq-runtime' }])
  assert.deepEqual(cache.read<{ id: string }[]>(key), [{ id: 'codorq-runtime' }])

  clock += 31_000
  assert.equal(cache.read(key), null, 'a 30s cache must not serve a 31s-old workspace list')

  const otherVersion = createDashboardCache(storage, { version: '2.0.0', now: () => clock })
  clock = 1_000_000
  cache.write(key, [{ id: 'codorq-runtime' }])
  assert.equal(otherVersion.read(key), null, 'an envelope from another build is not readable')

  storage.entries.set(key, 'not json')
  assert.equal(cache.read(key), null)
})
