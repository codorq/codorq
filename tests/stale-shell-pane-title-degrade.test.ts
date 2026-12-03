import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { degradeStaleShellPaneTitlesAsync } from '../src/core/terminal-bindings.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

/**
 * Task 857d99a3 AC6: a stale terminal binding must not keep advertising an agent on
 * a pane whose CLI has exited. Panes %600 and %621 were the live reproduction: bare
 * shells still titled with agent callsigns, misleading any lead reading pane titles
 * for fleet state. The degrade pass repaints such titles to the explicit unbound
 * marker -- and only when the advertised agent is gone or demonstrably elsewhere,
 * because pane_current_command can flip to a shell transiently while a live agent
 * runs a subprocess.
 *
 * All tmux interaction is faked; no live pane is read or written.
 */

const SHORT_TTL = 5_000

type PaneFixture = {
  paneId: string
  session: string
  window: number
  pane: number
  title: string
  command: string
}

function fixtureRunner(panes: PaneFixture[], titleWrites: Array<{ target: string; title: string }>): TmuxRunner {
  return (args) => {
    if (args[0] === 'list-panes' && args.includes('-a')) {
      return {
        status: 0,
        stdout: panes
          .map((pane) => `${pane.paneId}\t${pane.session}\t${pane.window}\t${pane.pane}\t${pane.title}\t/tmp/ws\t${pane.command}`)
          .join('\n'),
        stderr: ''
      }
    }
    if (args[0] === 'select-pane') {
      const targetIndex = args.indexOf('-t')
      const titleIndex = args.indexOf('-T')
      titleWrites.push({ target: String(args[targetIndex + 1]), title: String(args[titleIndex + 1]) })
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

async function newService(panes: PaneFixture[], titleWrites: Array<{ target: string; title: string }>) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    agentHeartbeatTtlMs: SHORT_TTL,
    tmuxRunner: fixtureRunner(panes, titleWrites)
  } as any)
  return { db, service }
}

test('a live binding on a shell pane is repainted to the unbound marker when its agent is expired', async () => {
  const titleWrites: Array<{ target: string; title: string }> = []
  const panes: PaneFixture[] = [
    { paneId: '%600', session: 'tns-codorq-degrade', window: 1, pane: 3, title: 'cx-codorq-gamma DR · idle', command: 'zsh' }
  ]
  const { db, service } = await newService(panes, titleWrites)
  try {
    const wsId = 'ws-shell-title-expired'
    service.upsertWorkspace({ id: wsId, title: 'Shell Title Expired', paths: ['/tmp/ws-shell-title-expired'] })
    const gone = await service.registerAgentInstance({
      workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'gone-live', metadata: { nonTerminal: true }
    })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: gone.id, tmuxSessionName: 'tns-codorq-degrade', tmuxWindowIndex: 1, tmuxPaneIndex: 3,
      paneTitle: 'cx-codorq-gamma DR · idle'
    })
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', exit_reason = 'heartbeat-ttl-expired' WHERE id = ?`).run(gone.id)

    const degraded = await degradeStaleShellPaneTitlesAsync((service as any).terminalBindingsDeps(), wsId)
    assert.equal(degraded, 1)
    assert.deepEqual(titleWrites, [{ target: 'tns-codorq-degrade:1.3', title: '[free] run c' }])
  } finally {
    await db.close()
  }
})

test('a live agent whose only pane briefly shows a shell is never repainted (transient-subprocess fence)', async () => {
  const titleWrites: Array<{ target: string; title: string }> = []
  const panes: PaneFixture[] = [
    { paneId: '%700', session: 'tns-codorq-degrade', window: 1, pane: 4, title: 'cl-codorq-live DR · working', command: 'zsh' }
  ]
  const { db, service } = await newService(panes, titleWrites)
  try {
    const wsId = 'ws-shell-title-live'
    service.upsertWorkspace({ id: wsId, title: 'Shell Title Live', paths: ['/tmp/ws-shell-title-live'] })
    const live = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'still-live', metadata: { nonTerminal: true }
    })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: live.id, tmuxSessionName: 'tns-codorq-degrade', tmuxWindowIndex: 1, tmuxPaneIndex: 4,
      paneTitle: 'cl-codorq-live DR · working'
    })

    const degraded = await degradeStaleShellPaneTitlesAsync((service as any).terminalBindingsDeps(), wsId)
    assert.equal(degraded, 0)
    assert.deepEqual(titleWrites, [], 'a live agent must keep its pane title even when the pane shows a shell')
  } finally {
    await db.close()
  }
})

test('an already-degraded shell pane is not repainted again', async () => {
  const titleWrites: Array<{ target: string; title: string }> = []
  const panes: PaneFixture[] = [
    { paneId: '%800', session: 'tns-codorq-degrade', window: 2, pane: 0, title: '[free] run c', command: 'zsh' }
  ]
  const { db, service } = await newService(panes, titleWrites)
  try {
    const wsId = 'ws-shell-title-idempotent'
    service.upsertWorkspace({ id: wsId, title: 'Shell Title Idempotent', paths: ['/tmp/ws-shell-title-idempotent'] })
    const gone = await service.registerAgentInstance({
      workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'gone-idem', metadata: { nonTerminal: true }
    })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: gone.id, tmuxSessionName: 'tns-codorq-degrade', tmuxWindowIndex: 2, tmuxPaneIndex: 0,
      paneTitle: '[free] run c'
    })
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', exit_reason = 'heartbeat-ttl-expired' WHERE id = ?`).run(gone.id)

    const degraded = await degradeStaleShellPaneTitlesAsync((service as any).terminalBindingsDeps(), wsId)
    assert.equal(degraded, 0)
    assert.deepEqual(titleWrites, [])
  } finally {
    await db.close()
  }
})

test('a pane running the agent CLI is never repainted regardless of agent state', async () => {
  const titleWrites: Array<{ target: string; title: string }> = []
  const panes: PaneFixture[] = [
    { paneId: '%900', session: 'tns-codorq-degrade', window: 3, pane: 1, title: 'ag-codorq-zeta DQ · task', command: 'agy' }
  ]
  const { db, service } = await newService(panes, titleWrites)
  try {
    const wsId = 'ws-shell-title-cli'
    service.upsertWorkspace({ id: wsId, title: 'Shell Title CLI', paths: ['/tmp/ws-shell-title-cli'] })
    const gone = await service.registerAgentInstance({
      workspaceId: wsId, family: 'antigravity', roles: ['dev'], sessionId: 'gone-cli', metadata: { nonTerminal: true }
    })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: gone.id, tmuxSessionName: 'tns-codorq-degrade', tmuxWindowIndex: 3, tmuxPaneIndex: 1,
      paneTitle: 'ag-codorq-zeta DQ · task'
    })
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', exit_reason = 'heartbeat-ttl-expired' WHERE id = ?`).run(gone.id)

    const degraded = await degradeStaleShellPaneTitlesAsync((service as any).terminalBindingsDeps(), wsId)
    assert.equal(degraded, 0)
    assert.deepEqual(titleWrites, [], 'a pane still running a CLI must keep its title')
  } finally {
    await db.close()
  }
})
