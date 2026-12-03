import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveOwnedPaneTitleTargetAsync, type TerminalBindingsDeps } from '../src/core/terminal-bindings.js'
import { syncAgentPaneTitle } from '../src/mcp/server.js'

const gamma = { id: 'antigravity-codorq-runtime-178', workspaceId: 'codorq-runtime', family: 'antigravity', status: 'active', sessionId: 'gamma' }
const stale = { id: 'claude-ws-takeo-1', workspaceId: 'ws-takeo', family: 'claude', status: 'active', sessionId: 'stale' }
function harness(mode: 'owner' | 'empty' | 'failure' | 'dead' | 'missing' = 'owner') {
  const now = new Date().toISOString()
  const deps = {
    options: { namespace: 'work', dataDir: '/private/tmp/nonexistent-title-ownership-fixture', tmuxRunner: (args: string[]) => {
      if (mode === 'failure') throw new Error('tmux unavailable')
      const identity = args.includes('#{pane_id}|#{window_index}|#{pane_index}|#{pane_pid}|#{pane_dead}|#{session_name}')
      return { status: 0, stderr: '', stdout: mode === 'missing' ? '' : identity
        ? `%900028|1|5|${process.pid}|${mode === 'dead' ? '1' : '0'}|tns-codorq\n`
        : `%900028\t1\t5\tagy\tGamma\ttns-codorq\t${process.pid}\t0\n` }
    } },
    db: { prepare: () => ({ all: () => [] }) }, getAdapter: () => ({ engine: 'sqlite' }),
    listWorkspacesAsync: async () => [{ id: 'ws-takeo' }, { id: 'codorq-runtime' }],
    listActiveAgentInstancesAsync: async (workspace: string) => mode === 'empty' ? [] : workspace === gamma.workspaceId ? [gamma] : [stale],
    getRuntimeSessionByIdAsync: async (id: string) => ({ sessionId: id, agentId: id === 'gamma' ? gamma.id : stale.id,
      workspaceId: id === 'gamma' ? gamma.workspaceId : stale.workspaceId, status: 'active', primaryPaneId: id === 'gamma' ? '%900028' : '%900099', updatedAt: now }),
    getAgentInstanceByIdAsync: async () => null
  } as unknown as TerminalBindingsDeps
  return { deps, target: (input: Parameters<typeof resolveOwnedPaneTitleTargetAsync>[1]) => resolveOwnedPaneTitleTargetAsync(deps, input) }
}

for (const mode of ['owner', 'empty', 'failure', 'dead', 'missing'] as const) {
  test(`actual MCP title sync refuses stale ws-takeo Claude writer on Gamma AGY pane: ${mode}`, async () => {
    const { target } = harness(mode), writes: string[] = []
    const service = { getAgentInstanceByIdAsync: async () => stale, listActiveAgentInstancesAsync: async () => [],
      workspaceMyWork: async () => ({ ok: true, assignedToMe: [], myInProgress: [] }),
      getRuntimeSessionByIdAsync: async () => ({ sessionId: 'stale', workspaceId: stale.workspaceId, primaryPaneId: '%900028' }),
      getTerminalBinding: async () => ({ sessionId: 'stale', status: 'live', tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 5 }),
      resolveOwnedPaneTitleTargetAsync: target,
      updateTerminalBindingPaneTitle: async () => { writes.push('persist') }
    }
    await syncAgentPaneTitle(stale, service as any, { setPaneTitleById: (id) => { writes.push(id) }, setPaneTitle: () => { writes.push('coordinate') } })
    assert.deepEqual(writes, [])
  })
}
test('same physical owner can update after pane movement; coordinates are never a write target', async () => {
  const { target } = harness()
  assert.equal(await target({ agentId: gamma.id, workspaceId: gamma.workspaceId, tmuxPaneId: '%900028', tmuxSessionName: 'tns-old', tmuxPaneIndex: 0 }), '%900028')
  assert.equal(await target({ agentId: gamma.id, workspaceId: gamma.workspaceId, tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 5 }), '%900028')
  assert.equal(await target({ agentId: stale.id, workspaceId: stale.workspaceId, tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 5 }), null)
  assert.equal(await target({ agentId: stale.id, workspaceId: stale.workspaceId, tmuxPaneId: '%900099', tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 5 }), null)
})
test('actual MCP same-owner update writes stable id and persists title', async () => {
  const { target } = harness(), writes: string[] = []
  const service = { getAgentInstanceByIdAsync: async () => gamma, listActiveAgentInstancesAsync: async () => [],
    workspaceMyWork: async () => ({ ok: true, assignedToMe: [], myInProgress: [] }),
    getRuntimeSessionByIdAsync: async () => ({ sessionId: 'gamma', workspaceId: gamma.workspaceId, primaryPaneId: '%900028' }),
    getTerminalBinding: async () => ({ sessionId: 'gamma', status: 'live', tmuxSessionName: 'tns-old', tmuxPaneIndex: 0 }),
    resolveOwnedPaneTitleTargetAsync: target, updateTerminalBindingPaneTitle: async () => { writes.push('persist') }
  }
  await syncAgentPaneTitle(gamma, service as any, { setPaneTitleById: (id) => { writes.push(id) } })
  assert.deepEqual(writes, ['%900028', 'persist'])
})

test('ownership lookup errors and mismatched workspace refuse title authority', async () => {
  const { deps, target } = harness()
  deps.listWorkspacesAsync = async () => { throw new Error('owner lookup unavailable') }
  assert.equal(await target({ agentId: gamma.id, workspaceId: gamma.workspaceId, tmuxPaneId: '%900028' }), null)
  assert.equal(await harness().target({ agentId: gamma.id, workspaceId: stale.workspaceId, tmuxPaneId: '%900028' }), null)
})

test('MCP service without ownership API cannot write titles', async () => {
  const writes: string[] = []
  await syncAgentPaneTitle(gamma, {
    getAgentInstanceByIdAsync: async () => gamma, listActiveAgentInstancesAsync: async () => [],
    workspaceMyWork: async () => ({ ok: true, assignedToMe: [], myInProgress: [] }),
    getRuntimeSessionByIdAsync: async () => ({ sessionId: 'gamma', primaryPaneId: '%900028' }),
    getTerminalBinding: async () => null
  } as any, { setPaneTitleById: (id) => { writes.push(id) } })
  assert.deepEqual(writes, [])
})

test('coordinate discovery refuses ambiguous pane indexes across windows', async () => {
  const { deps, target } = harness()
  deps.options.tmuxRunner = () => ({ status: 0, stderr: '', stdout: `%900028|1|5|${process.pid}|0|tns-codorq\n%900029|2|5|${process.pid}|0|tns-codorq\n` })
  assert.equal(await target({ agentId: gamma.id, workspaceId: gamma.workspaceId, tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 5 }), null)
})
