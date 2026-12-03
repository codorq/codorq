process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

type TmuxRunner = (args: ReadonlyArray<string>) => { status: number | null; stdout: string; stderr: string }

// current-command runner: answers `display-message ... #{pane_current_command}` for the
// probed pane and records every call so tests can assert the tmux fallback did/didn't fire.
function currentCommandRunner(paneId: string, command: string, calls: string[][]): TmuxRunner {
  return (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}') && args.includes(paneId)) {
      return { status: 0, stdout: command, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

async function newService(runner: TmuxRunner) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    // The runner records calls as tmux-probe witnesses, so fixture topology answers stay out of it.
    tmuxRunner: (args) => provider.evidence(args) ?? runner(args)
  })
  providers.set(service, provider)
  return { db, service }
}

async function boundStaleSessionAgent(service: MemoryService, db: any, wsId: string, paneId: string) {
  service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: `sess-${wsId}` })
  providers.get(service)?.declare({ id: paneId, session: 'tns-codorq', window: 1, index: 99, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: `sess-${wsId}`,
    tmuxSessionName: 'tns-codorq',
    primaryWindowIndex: 1,
    primaryPaneId: paneId
  })
  // Simulate the durable session heartbeat lapsing (overnight idle / reaper): the row is
  // no longer 'active' and its heartbeat columns are old, so the freshness fast-path fails.
  const past = new Date(Date.now() - 600_000).toISOString()
  db.raw().prepare(`UPDATE sessions SET status = 'dead', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`).run(past, past, `sess-${wsId}`)
  return agent
}

test('lapsed session with a live non-shell CLI at the pane counts as fresh runtime pane evidence', async () => {
  const calls: string[][] = []
  const { db, service } = await newService(currentCommandRunner('%900099', 'node', calls))
  try {
    const agent = await boundStaleSessionAgent(service, db, 'ws-cli-live', '%900099')
    const evidence = await (service as any).hasFreshRuntimePaneEvidenceAsync('ws-cli-live', agent, Date.now())
    assert.equal(evidence, true, 'a live CLI sitting at the recorded pane must revive the lapsed session as pane evidence')
    assert.ok(
      calls.some((call) => call[0] === 'display-message' && call.includes('%900099') && call.includes('#{pane_current_command}')),
      'the fallback must probe the recorded pane current command'
    )
  } finally {
    await db.close()
  }
})

test('lapsed session whose pane has decayed to a bare shell yields no pane evidence', async () => {
  const calls: string[][] = []
  const { db, service } = await newService(currentCommandRunner('%900099', 'zsh', calls))
  try {
    const agent = await boundStaleSessionAgent(service, db, 'ws-cli-shell', '%900099')
    providers.get(service)?.configure('%900099', { family: 'zsh' })
    const evidence = await (service as any).hasFreshRuntimePaneEvidenceAsync('ws-cli-shell', agent, Date.now())
    assert.equal(evidence, false, 'a bare shell at the pane (shell_pane_no_agent) is a ghost, not pane evidence')
  } finally {
    await db.close()
  }
})

test('lapsed session without a recorded pane target never triggers a tmux CLI probe', async () => {
  const calls: string[][] = []
  const { db, service } = await newService(currentCommandRunner('%900099', 'node', calls))
  try {
    const wsId = 'ws-cli-nopane'
    service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: `sess-${wsId}` })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: `sess-${wsId}` })
    const past = new Date(Date.now() - 600_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET status = 'dead', last_heartbeat_at = ?, updated_at = ? WHERE id = ?`).run(past, past, `sess-${wsId}`)

    const evidence = await (service as any).hasFreshRuntimePaneEvidenceAsync(wsId, agent, Date.now())
    assert.equal(evidence, false, 'a ghost with no pane target must not be revived by a stray live pane')
    assert.equal(
      calls.some((call) => call[0] === 'display-message' && call.includes('#{pane_current_command}')),
      false,
      'no pane target means no tmux probe at all'
    )
  } finally {
    await db.close()
  }
})

test('fresh active session returns pane evidence without probing tmux', async () => {
  const calls: string[][] = []
  const { db, service } = await newService(currentCommandRunner('%900099', 'zsh', calls))
  try {
    const wsId = 'ws-cli-fresh'
    service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: `sess-${wsId}` })
    providers.get(service)?.declare({ id: namespacedPaneId(99), session: 'tns-codorq', window: 1, index: 99, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: `sess-${wsId}`,
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      primaryPaneId: '%900099'
    })

    const evidence = await (service as any).hasFreshRuntimePaneEvidenceAsync(wsId, agent, Date.now())
    assert.equal(evidence, true, 'a fresh active session is pane evidence on its own')
    assert.equal(
      calls.some((call) => call[0] === 'display-message' && call.includes('#{pane_current_command}')),
      false,
      'the freshness fast-path must not spend a tmux call'
    )
  } finally {
    await db.close()
  }
})
