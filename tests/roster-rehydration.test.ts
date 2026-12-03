import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

type TmuxResult = { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }
type TmuxRunner = (args: ReadonlyArray<string>) => TmuxResult

async function newService(opts: { tmuxRunner?: TmuxRunner; schedulerDisabled?: boolean } = {}) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    ...opts
  })
  return { db, service }
}

function paneRunner(alive: boolean): TmuxRunner {
  return (args) => {
    if (args[0] === 'display-message') {
      return alive ? { status: 0, stdout: '0', stderr: '' } : { status: 1, stdout: '', stderr: 'no such pane' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

// No process can hold this: it is above the OS pid ceiling, so process.kill always reports ESRCH.
const DEAD_PID = 2_147_483_646

// Register a terminal-bound agent, then simulate a runtime restart: the agent instance
// is expired and its session detached, but the terminal binding (channel-state evidence)
// persists and the underlying pane is still alive. `pid` is the session's owning process:
// still running for a restart the agent survived, dead once the CLI itself has exited.
async function boundThenRestarted(
  service: MemoryService,
  db: any,
  wsId: string,
  session: string,
  tmux: { name: string; win: number; pane: number },
  pid: number = process.pid,
  family: 'claude' | 'codex' | 'antigravity' | 'opencode' = 'claude'
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family, roles: ['dev'], sessionId: session })
  await service.createTerminalBinding({
    workspaceId: wsId, agentId: agent.id, sessionId: session,
    tmuxSessionName: tmux.name, tmuxWindowIndex: tmux.win, tmuxPaneIndex: tmux.pane
  })
  db.raw().prepare(`UPDATE agent_instances SET status = 'expired', expires_at = ? WHERE id = ?`).run(new Date().toISOString(), agent.id)
  db.raw().prepare(`UPDATE sessions SET status = 'detached', pid = ? WHERE id = ?`).run(pid, session)
  return agent
}

const agentRows = (db: any, wsId: string): number =>
  (db.raw().prepare(`SELECT COUNT(*) as c FROM agent_instances WHERE workspace_id = ?`).get(wsId) as { c: number }).c

test('roster rehydration restores an expired but pane-alive agent without a duplicate identity', async () => {
  const { db, service } = await newService({ tmuxRunner: paneRunner(true) })
  try {
    const wsId = 'ws-rh'
    service.upsertWorkspace({ id: wsId, title: 'Rehydrate', paths: ['/tmp/ws-rh'] })
    const agent = await boundThenRestarted(service, db, wsId, 'sess-A', { name: 'tns-codorq-rh', win: 0, pane: 1 })

    const before = await service.listActiveAgentInstancesAsync(wsId)
    assert.equal(before.some((a) => a.id === agent.id), false, 'expired agent must be undercounted before rehydration')
    const rowsBefore = agentRows(db, wsId)

    const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
    assert.equal(n, 1, 'one live-but-stale agent should be rehydrated')

    const after = await service.listActiveAgentInstancesAsync(wsId)
    assert.ok(after.some((a) => a.id === agent.id), 'rehydrated agent must be counted in the active roster')
    const refreshed = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(refreshed?.status, 'active', 'rehydrated agent status must be active')
    assert.equal(agentRows(db, wsId), rowsBefore, 'no duplicate/ghost agent identity may be created')
  } finally {
    await db.close()
  }
})

test('a dead pane is not rehydrated (expiry stands)', async () => {
  const { db, service } = await newService({ tmuxRunner: paneRunner(false) })
  try {
    const wsId = 'ws-rh-dead'
    service.upsertWorkspace({ id: wsId, title: 'Rehydrate dead', paths: ['/tmp/ws-rh-dead'] })
    const agent = await boundThenRestarted(service, db, wsId, 'sess-A', { name: 'tns-codorq-dead', win: 0, pane: 0 })

    const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
    assert.equal(n, 0, 'a dead pane must not be rehydrated')
    const after = await service.listActiveAgentInstancesAsync(wsId)
    assert.equal(after.some((a) => a.id === agent.id), false, 'genuinely-gone agent stays undercounted')
  } finally {
    await db.close()
  }
})

// The pane survived the CLI and is now busy with whatever the operator started there.
// A non-shell command is exactly the case a pane-command check reads as a live agent.
function occupiedPaneRunner(command: string): TmuxRunner {
  return (args) => {
    if (args[0] === 'display-message') {
      if (args.includes('#{pane_current_command}')) return { status: 0, stdout: command, stderr: '' }
      return { status: 0, stdout: '0', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

test('a pane whose session process is gone is not rehydrated, whatever now occupies it', async () => {
  for (const command of ['zsh', 'vim']) {
    const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(command) })
    try {
      const wsId = `ws-rh-gone-${command}`
      service.upsertWorkspace({ id: wsId, title: 'Rehydrate gone', paths: [`/tmp/${wsId}`] })
      const agent = await boundThenRestarted(service, db, wsId, 'sess-A', { name: 'tns-codorq-gone', win: 0, pane: 0 }, DEAD_PID)

      const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
      assert.equal(n, 0, `a pane running ${command} must not revive an identity whose process is gone`)
      const after = await service.listActiveAgentInstancesAsync(wsId)
      assert.equal(after.some((a) => a.id === agent.id), false, 'the exited agent stays expired')
    } finally {
      await db.close()
    }
  }
})

test('a pid-less expired Antigravity session is rehydrated only from an agy process in its bound pane', async () => {
  for (const [command, expected] of [['agy', 1], ['zsh', 0]] as const) {
    const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(command) })
    try {
      const wsId = `ws-rh-agy-${command}`
      service.upsertWorkspace({ id: wsId, title: 'Rehydrate Antigravity', paths: [`/tmp/${wsId}`] })
      const agent = await boundThenRestarted(
        service,
        db,
        wsId,
        'sess-agy',
        { name: 'tns-codorq-agy', win: 0, pane: 0 },
        DEAD_PID,
        'antigravity'
      )

      const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
      assert.equal(n, expected, `${command} process evidence produced the wrong rehydration result`)
      const refreshed = await service.getAgentInstanceByIdAsync(agent.id)
      assert.equal(refreshed?.status === 'active', expected === 1)
    } finally {
      await db.close()
    }
  }
})

test('a detached null-agent session requires exact pane/provider evidence before rehydration', async () => {
  for (const [command, expected] of [['claude', 1], ['zsh', 0]] as const) {
    const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(command) })
    try {
      const wsId = `ws-rh-detached-null-${command}`
      service.upsertWorkspace({ id: wsId, title: 'Detached null agent', paths: [`/tmp/${wsId}`] })
      const agent = await boundThenRestarted(service, db, wsId, 'sess-null', { name: 'tns-codorq-null', win: 0, pane: 0 }, process.pid, 'claude')
      db.raw().prepare(`UPDATE sessions SET agent_id = NULL, status = 'detached' WHERE id = ?`).run('sess-null')

      const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
      assert.equal(n, expected, `${command} pane evidence produced the wrong null-agent rehydration result`)
      const refreshed = await service.getAgentInstanceByIdAsync(agent.id)
      assert.equal(refreshed?.status === 'active', expected === 1)
    } finally {
      await db.close()
    }
  }
})

test('a live session process is rehydrated even while the pane shows a shell', async () => {
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner('zsh') })
  try {
    const wsId = 'ws-rh-live-pid'
    service.upsertWorkspace({ id: wsId, title: 'Rehydrate live pid', paths: ['/tmp/ws-rh-live-pid'] })
    const agent = await boundThenRestarted(service, db, wsId, 'sess-A', { name: 'tns-codorq-live', win: 0, pane: 0 })

    const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
    assert.equal(n, 1, 'a running session process is the identity evidence, not the pane occupant')
    const after = await service.listActiveAgentInstancesAsync(wsId)
    assert.ok(after.some((a) => a.id === agent.id), 'the surviving agent is counted again')
  } finally {
    await db.close()
  }
})

test('an already-active agent is left untouched (idempotent no-op)', async () => {
  const { db, service } = await newService({ tmuxRunner: paneRunner(true) })
  try {
    const wsId = 'ws-rh-active'
    service.upsertWorkspace({ id: wsId, title: 'Rehydrate active', paths: ['/tmp/ws-rh-active'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-A' })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-A',
      tmuxSessionName: 'tns-codorq-act', tmuxWindowIndex: 0, tmuxPaneIndex: 0
    })

    const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
    assert.equal(n, 0, 'active agents are already counted -> nothing to rehydrate')
  } finally {
    await db.close()
  }
})

test('rehydration is suppressed when the scheduler is disabled', async () => {
  const { db, service } = await newService({ schedulerDisabled: true, tmuxRunner: paneRunner(true) })
  try {
    const wsId = 'ws-rh-off'
    service.upsertWorkspace({ id: wsId, title: 'Rehydrate off', paths: ['/tmp/ws-rh-off'] })
    const agent = await boundThenRestarted(service, db, wsId, 'sess-A', { name: 'tns-codorq-off', win: 0, pane: 0 })

    const n = await (service as any).rehydrateLiveTerminalBoundAgentsAsync(wsId)
    assert.equal(n, 0, 'disabled scheduler suppresses rehydration')
    const after = await service.listActiveAgentInstancesAsync(wsId)
    assert.equal(after.some((a) => a.id === agent.id), false, 'no rehydration when scheduler disabled')
  } finally {
    await db.close()
  }
})
