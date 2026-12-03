import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchScopeData, type ScopeData } from '../web/src/cockpit/report-scope-data.js'
import { operationalHolds } from '../web/src/cockpit/operational-holds.js'
import { projectReleaseReport } from '../web/src/cockpit/release-report-model.js'
import { RuntimeTimeoutError } from '../web/src/utils.js'
import { attentionBandState } from '../web/src/cockpit/runtimeHealth.js'
import { clearResource, fetchResource, getResourceSnapshot } from '../web/src/lib/resource-cache.js'
import type { AttentionResponse } from '../web/src/cockpit/types.js'

test('a failed refresh cannot make retained attention decisions or an empty answer look current', async () => {
  for (const signals of [[], [{ id: 'pending-decision', requiresOperator: true }]]) {
    const key = `cockpit-attention-warm-timeout:${signals.length}`
    // Only signals are consumed by this cache/availability regression.
    const answer = { signals } as unknown as AttentionResponse
    try {
      await fetchResource(key, async () => answer, { retry: 0 })
      const fresh = getResourceSnapshot<AttentionResponse>(key)
      assert.equal(attentionBandState(fresh.data, fresh.error), 'ready')

      await assert.rejects(fetchResource(key, async () => {
        throw new RuntimeTimeoutError(12_000)
      }, { retry: 0 }))
      const failed = getResourceSnapshot<AttentionResponse>(key)
      assert.equal(failed.data, answer, 'the real cache retains the previous answer')
      assert.ok(failed.error)
      assert.equal(attentionBandState(failed.data, failed.error), 'error')
      assert.equal(attentionBandState(fresh.data, new Error('Attention: scope refresh failed')), 'error')

      // A retry clears error synchronously while retaining data. Keep decisions
      // non-actionable until the new response actually succeeds.
      let rejectRetry!: (reason: Error) => void
      const retry = fetchResource<AttentionResponse>(key, () => new Promise((_, reject) => {
        rejectRetry = reject
      }), { retry: 0 })
      const pending = getResourceSnapshot<AttentionResponse>(key)
      assert.equal(pending.data, answer)
      assert.equal(pending.error, null)
      assert.equal(pending.isFetching, true)
      assert.equal(attentionBandState(pending.data, pending.error, pending.isFetching), 'loading')
      const retryFailure = assert.rejects(retry)
      rejectRetry(new RuntimeTimeoutError(12_000))
      await retryFailure
      const failedAgain = getResourceSnapshot<AttentionResponse>(key)
      assert.equal(attentionBandState(failedAgain.data, failedAgain.error, failedAgain.isFetching), 'error')

      let resolveRetry!: (value: AttentionResponse) => void
      const recovery = fetchResource<AttentionResponse>(key, () => new Promise(resolve => {
        resolveRetry = resolve
      }), { retry: 0 })
      const recovering = getResourceSnapshot<AttentionResponse>(key)
      assert.equal(attentionBandState(recovering.data, recovering.error, recovering.isFetching), 'loading')
      resolveRetry(answer)
      await recovery

      const recovered = getResourceSnapshot<AttentionResponse>(key)
      assert.equal(attentionBandState(recovered.data, recovered.error), 'ready')
    } finally {
      clearResource(key)
    }
  }
  assert.equal(attentionBandState(undefined, null), 'loading')
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

test('fetchScopeData preserves workspace, releases, and task graph data when attention times out', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('/api/workspaces/bootstrap')) {
        return jsonResponse({
          bootstrap: {
            workspace: { id: 'ws-attention-timeout', title: 'Attention Test Workspace', status: 'active', operatorHolds: [] },
            agents: [{ id: 'agent-1', displayName: 'Agent One' }]
          }
        })
      }
      if (url.startsWith('/api/tasks/graph')) {
        return jsonResponse({
          ok: true,
          graph: {
            tasks: [
              { id: 'task-1', listId: 'work::workspace-ws-attention-timeout', title: 'Task 1', status: 'ready', priority: 0, complexity: 1, isReady: true, dependsOn: [], blockedBy: [], createdAt: '', updatedAt: '' }
            ],
            releases: [
              { id: 'rel-1', name: '0.5.0', state: 'active' },
              { id: 'rel-2', name: '1.0.0', state: 'planned' }
            ]
          }
        })
      }
      if (url.startsWith('/api/admin/agent-family-availability')) {
        return jsonResponse({
          workspaceId: 'ws-attention-timeout',
          families: [{ family: 'codex', effective: 'enabled', configured: 'inherit', source: 'global' }]
        })
      }
      if (url.startsWith('/api/attention')) {
        throw new RuntimeTimeoutError(12_000)
      }
      return jsonResponse({})
    }
  })

  try {
    const scope = await fetchScopeData('work', 'ws-attention-timeout')
    assert.equal(scope.namespace, 'work')
    assert.equal(scope.bootstrap.workspace.id, 'ws-attention-timeout')
    assert.equal(scope.bootstrap.workspace.title, 'Attention Test Workspace')
    assert.equal(scope.graph.graph.releases?.length, 2)
    assert.equal(scope.graph.graph.releases?.[0].name, '0.5.0')
    assert.equal(scope.graph.graph.tasks.length, 1)
    assert.equal(scope.families.families.length, 1)
    assert.equal(scope.attention, null)
    assert.match(scope.attentionError || '', /Attention: Runtime not responding: request timed out after 12 seconds/)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'fetch', previous)
    else delete (globalThis as Record<string, unknown>).fetch
  }
})

test('fetchScopeData still rejects if the workspace bootstrap or task graph fails', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('/api/tasks/graph')) {
        throw new RuntimeTimeoutError(12_000)
      }
      if (url.startsWith('/api/workspaces/bootstrap')) {
        return jsonResponse({
          bootstrap: {
            workspace: { id: 'ws-fail', title: 'Fail Workspace', status: 'active', operatorHolds: [] },
            agents: []
          }
        })
      }
      if (url.startsWith('/api/admin/agent-family-availability')) {
        return jsonResponse({ workspaceId: 'ws-fail', families: [] })
      }
      if (url.startsWith('/api/attention')) {
        return jsonResponse({ ok: true, signals: [] })
      }
      return jsonResponse({})
    }
  })

  try {
    await assert.rejects(
      fetchScopeData('work', 'ws-fail'),
      (err: Error) => {
        assert.equal(err.name, 'RuntimeTimeoutError')
        assert.match(err.message, /Task graph: Runtime not responding/)
        return true
      }
    )
  } finally {
    if (previous) Object.defineProperty(globalThis, 'fetch', previous)
    else delete (globalThis as Record<string, unknown>).fetch
  }
})

const createTestScope = (overrides: Partial<ScopeData> = {}): ScopeData =>
  ({
    namespace: 'work',
    bootstrap: {
      workspace: { id: 'ws-timeout', title: 'Timeout WS', status: 'active', operatorHolds: [] },
      agents: [{ id: 'agent-1', displayName: 'Agent 1' }]
    },
    graph: {
      graph: {
        tasks: [
          { id: 'task-1', listId: 'work::workspace-ws-timeout', title: 'Task 1', status: 'in_progress', priority: 0, complexity: 1, isReady: false, dependsOn: [], blockedBy: [], createdAt: '', updatedAt: '' }
        ],
        releases: []
      }
    },
    families: { workspaceId: 'ws-timeout', families: [] },
    attention: null,
    attentionError: 'Attention: Runtime not responding: request timed out after 12 seconds.',
    ...overrides
  }) as unknown as ScopeData

test('operationalHolds marks holds unknown and fail-closed when attention is null in ScopeData', () => {
  const scopeWithoutAttention = createTestScope()

  const result = operationalHolds([scopeWithoutAttention], null, Date.now())
  assert.equal(result.operational.length, 1)
  assert.equal(result.operational[0].id, 'attention:unavailable:ws-timeout')
  assert.equal(result.operational[0].status, 'unknown (fail-closed)')
  assert.match(result.operational[0].title, /Timeout WS · attention signals unavailable/)
  assert.match(result.operational[0].next, /Do not treat absence of signals as execution permission/)

  const report = projectReleaseReport(scopeWithoutAttention.graph.graph.tasks, {
    namespace: 'work',
    operationalScopes: [scopeWithoutAttention],
    workspaces: [scopeWithoutAttention.bootstrap.workspace]
  })
  assert.equal(report.operationalHolds.length, 1)
  assert.equal(report.operationalHolds[0].status, 'unknown (fail-closed)')
})
