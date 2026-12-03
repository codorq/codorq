process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { verifyRegisteredPaneBinding } from '../src/mcp/server.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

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

const PANE = namespacedPaneId(2)
const SESSION_NAME = 'tns-codorq-rpbw'
const listing = `${PANE}\t${SESSION_NAME}\t1\t2\tcl-beta dev\t/tmp\tnode`

function serviceWith(db: Awaited<ReturnType<typeof createTestMemoryDb>>, tmuxRunner: TmuxRunner, provider?: ReturnType<typeof providerProcessFixture>) {
  return new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    processLister: provider?.processLister,
    processStartTimeReader: provider?.processStartTimeReader,
    tmuxRunner: provider ? (args) => provider.merge(args, tmuxRunner(args)) : tmuxRunner
  })
}

const paneListingRunner: TmuxRunner = (args) => {
  if (args[0] === 'list-panes' && args.includes('-a')) return { status: 0, stdout: listing, stderr: '' }
  return { status: 0, stdout: '', stderr: '' }
}

const noTmuxRunner: TmuxRunner = () => ({ status: 1, stdout: '', stderr: 'no server running' })

// Reproduces the reported defect (task 10947f8a): an agent whose identity expired re-registers with
// first-hand pane evidence, agent_register materializes the binding, `pane-agent-resolve` resolves
// the pane to that agent — and agent_register still answers "the stored binding is missing".
// The binding record's status is DERIVED from last_heartbeat_at age (sessions.ts
// toTerminalBindingRecord: <=10s live, <=60s stale, older transport_dead), so a rebind that
// repaired the row without refreshing its heartbeat reads back as not-live to the verifier.
test('re-registering an expired agent at its own pane returns no paneBindingWarning', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: PANE, session: SESSION_NAME, window: 1, index: 2, family: 'claude' }])
  const service = serviceWith(db, paneListingRunner, provider)
  try {
    const wsId = 'ws-rpbw-expired'
    service.upsertWorkspace({ id: wsId, title: 'Expired rebind', paths: [`/tmp/${wsId}`] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-1' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-1',
      tmuxSessionName: SESSION_NAME, primaryWindowIndex: 1, primaryPaneId: PANE
    })

    // The state the liveness reaper leaves behind when a bound session's process dies: the row is
    // transport_dead and its heartbeat is old.
    const stale = new Date(Date.now() - 5 * 60_000).toISOString()
    db.raw().prepare(
      `UPDATE terminal_bindings SET status = 'transport_dead', last_heartbeat_at = ? WHERE agent_id = ?`
    ).run(stale, agent.id)

    // What agent_register does with priorAgentId + primaryPaneId: a fresh runtime session for the
    // same pane, then the binding materialization.
    await service.startRuntimeSessionAsync({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-2',
      tmuxSessionName: SESSION_NAME, primaryWindowIndex: 1, primaryPaneId: PANE
    })
    await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-2', primaryPaneId: PANE
    })
    const result = await verifyRegisteredPaneBinding(agent.id, wsId, PANE, service)

    assert.equal(result.paneBindingWarning, undefined, 'a rebind onto the agent’s own live pane must not warn')
    assert.deepEqual(
      { name: result.boundPane?.tmuxSessionName, win: result.boundPane?.tmuxWindowIndex, pane: result.boundPane?.tmuxPaneIndex },
      { name: SESSION_NAME, win: 1, pane: 2 },
      'the response reports the pane the agent was actually bound to'
    )
    const stored = await service.getTerminalBinding(agent.id, wsId)
    assert.equal(stored?.status, 'live', 'the repaired binding reads back as live, not stale')
  } finally {
    await db.close()
  }
})

// AC2: the warning is not weakened into silence. With no binding row at all and no live tmux to
// resolve the pane against, agent_register must still say the evidence is unverified.
test('an unresolvable pane with no binding still warns', async () => {
  const db = await createTestMemoryDb()
  const service = serviceWith(db, noTmuxRunner)
  try {
    const wsId = 'ws-rpbw-unresolvable'
    service.upsertWorkspace({ id: wsId, title: 'Unresolvable', paths: [`/tmp/${wsId}`] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-1' })

    const result = await verifyRegisteredPaneBinding(agent.id, wsId, PANE, service)
    assert.match(String(result.paneBindingWarning), /could not be resolved against live tmux/)
  } finally {
    await db.close()
  }
})

// AC2 again, drift half: a binding that really does point somewhere else must still be reported,
// and the message must name where it points rather than calling it missing.
test('a binding pointing at another pane still warns and names both panes', async () => {
  const db = await createTestMemoryDb()
  const service = serviceWith(db, paneListingRunner)
  try {
    const wsId = 'ws-rpbw-drift'
    service.upsertWorkspace({ id: wsId, title: 'Drift', paths: [`/tmp/${wsId}`] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-1' })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-1',
      tmuxSessionName: SESSION_NAME, tmuxWindowIndex: 1, tmuxPaneIndex: 7
    })

    const result = await verifyRegisteredPaneBinding(agent.id, wsId, PANE, service)
    assert.match(String(result.paneBindingWarning), new RegExp(`${SESSION_NAME}:1\\.2`), 'names the resolved pane')
    assert.match(String(result.paneBindingWarning), new RegExp(`${SESSION_NAME}:1\\.7`), 'names the stored pane')
  } finally {
    await db.close()
  }
})

// The message itself was part of the defect: an existing-but-not-live binding was reported as
// "missing", which sent agents into a retry loop against a row that was already there.
test('a binding that exists but is not live is described as such, not as missing', async () => {
  const db = await createTestMemoryDb()
  const service = serviceWith(db, paneListingRunner)
  try {
    const wsId = 'ws-rpbw-notlive'
    service.upsertWorkspace({ id: wsId, title: 'Not live', paths: [`/tmp/${wsId}`] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-1' })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-1',
      tmuxSessionName: SESSION_NAME, tmuxWindowIndex: 1, tmuxPaneIndex: 2
    })
    const stale = new Date(Date.now() - 5 * 60_000).toISOString()
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?`).run(stale, agent.id)

    const result = await verifyRegisteredPaneBinding(agent.id, wsId, PANE, service)
    const warning = String(result.paneBindingWarning)
    assert.doesNotMatch(warning, /stored binding is missing/, 'a row that exists is never reported as missing')
    assert.match(warning, /transport_dead|stale/, 'the real binding state is named')
  } finally {
    await db.close()
  }
})
