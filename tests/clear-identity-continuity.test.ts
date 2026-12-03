// Task 335608b6 AC10: a runtime-issued /clear must not mint a duplicate agent identity.
// A clear keeps the process and the pane and only rotates the Claude session id, so the outgoing
// session is still 'active' with a running pid and a heartbeat seconds old. Judged as a foreign
// live occupant it refuses the pane and registration churns to the next label — one pane, two
// agent instances, and the roles/queue of the first one stranded.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { choosePaneCoordinateReclaimId } from '../src/core/register-identity-helpers.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'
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

const PANE = { tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 4 }
const PANE_ID = '%900404'
const PANE_PID = 900410

function fixtureTmuxRunner(args: readonly string[]) {
  if (args[0] === 'list-panes' && args.includes(IDENTITY_PANE_FORMAT)) {
    return { status: 0, stdout: `${PANE_ID}|1|4|${PANE_PID}|0|${PANE.tmuxSessionName}\n`, stderr: '' }
  }
  if (args[0] === 'list-panes') {
    return { status: 0, stdout: `${PANE_ID}\t${PANE.tmuxSessionName}\t1\t4\tpane\t/tmp/ws\tclaude\t${PANE_PID}\t0\n`, stderr: '' }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: `${PANE_PID}\n`, stderr: '' }
  if (args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: '/tmp/codorq-clear-fixture.sock\n', stderr: '' }
  if (args[0] === 'list-sessions') return { status: 0, stdout: `${Math.floor(Date.now() / 1000) - 60}\n`, stderr: '' }
  return { status: 0, stdout: '', stderr: '' }
}

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    tmuxRunner: fixtureTmuxRunner,
    processLister: () => [
      { pid: process.pid, ppid: PANE_PID, command: 'claude' },
      { pid: PANE_PID, ppid: 1, command: 'zsh' }
    ],
    processStartTimeReader: () => new Date(1792010000000).toISOString()
  })
  return { db, service }
}

// The pane's occupant before the clear: an agent whose runtime session carries THIS test process's
// pid, so the liveness probe sees a genuinely running process rather than a stale heartbeat.
async function seedLivePaneOccupant(service: MemoryService, workspaceId: string, sessionId: string) {
  service.upsertWorkspace({ id: workspaceId, title: 'Clear continuity', paths: [`/tmp/${workspaceId}`] })
  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev', 'qa'],
    sessionId,
    ...PANE
  })
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agent.id,
    sessionId,
    pid: process.pid,
    primaryPaneId: PANE_ID,
    tmuxSessionName: PANE.tmuxSessionName,
    primaryWindowIndex: PANE.tmuxWindowIndex
  })
  await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId, ...PANE })
  return agent
}

async function livePaneBindings(service: MemoryService, workspaceId: string) {
  const bindings = await service.listTerminalBindings(workspaceId)
  return bindings.filter((binding) =>
    binding.status === 'live' &&
    binding.tmuxSessionName === PANE.tmuxSessionName &&
    binding.tmuxPaneIndex === PANE.tmuxPaneIndex
  )
}

test('AC10: a clear rotates the session id on one pane and keeps one agent identity, with its roles', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-clear-continuity'
    const before = await seedLivePaneOccupant(service, workspaceId, 'session-before-clear')

    const after = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-after-clear',
      metadata: { sessionStartSource: 'clear' },
      ...PANE
    })

    assert.equal(after.id, before.id, 'the cleared pane must keep its agent id')
    assert.deepEqual([...after.roles].sort(), ['dev', 'qa'], 'roles survive the clear and are not narrowed to the re-registered set')

    const live = (await service.listActiveAgentInstancesAsync(workspaceId))
      .filter((agent) => agent.status === 'active' || agent.status === 'idle')
    assert.deepEqual(live.map((agent) => agent.id), [before.id], 'no second identity was minted for the pane')

    const bindings = await livePaneBindings(service, workspaceId)
    assert.equal(bindings.length, 1, 'the pane holds exactly one live binding')
    assert.equal(bindings[0].agentId, before.id)
  } finally {
    await db.close()
  }
})

test('a register call from a live pane WITHOUT the clear signal is still refused the identity', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-clear-guard'
    const before = await seedLivePaneOccupant(service, workspaceId, 'session-live')

    await assert.rejects(service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-unrelated',
      ...PANE
    }), /already bound/, 'coordinates alone cannot mint a competing identity')
    assert.equal((await service.getAgentInstanceByIdAsync(before.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('a clear signal cannot carry a coordinates-only claim to a different prior identity', async () => {
  const { db, service } = await newService()
  try {
    const workspaceId = 'ws-clear-named'
    const before = await seedLivePaneOccupant(service, workspaceId, 'session-live')

    await assert.rejects(service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'session-after-clear',
      metadata: { sessionStartSource: 'clear', warmStartFrom: 'claude-ws-clear-named-other' },
      ...PANE
    }), /already bound/, 'the rotation signal only continues the proven pane occupant')
    assert.equal((await service.getAgentInstanceByIdAsync(before.id))?.status, 'active')
  } finally {
    await db.close()
  }
})

test('AC10 unit: rotation adopts the newest pane row and reports the session it supersedes', () => {
  const live = {
    id: 'claude-ws-7',
    status: 'active',
    isLead: false,
    sessionId: 'session-before-clear',
    sessionStatus: 'active',
    sessionUpdatedAt: new Date().toISOString(),
    sessionProcessAlive: true,
    exitReason: null
  }
  const older = { ...live, id: 'claude-ws-3', sessionId: 'session-ancient', sessionProcessAlive: null }

  assert.deepStrictEqual(
    choosePaneCoordinateReclaimId({
      candidates: [live, older],
      requestSessionId: 'session-after-clear',
      nowMs: Date.now(),
      paneSessionRotation: true
    }),
    { agentId: 'claude-ws-7', refusal: null, adoptedDeadSessionId: 'session-before-clear' },
    'the newest binding row wins, so an older stale row can never be adopted past a newer one'
  )

  assert.deepStrictEqual(
    choosePaneCoordinateReclaimId({
      candidates: [live, older],
      requestSessionId: 'session-after-clear',
      nowMs: Date.now()
    }),
    { agentId: null, refusal: 'pane_candidate_session_live', adoptedDeadSessionId: null },
    'without the rotation signal the live occupant still refuses the pane'
  )
})

test('AC10 unit: rotation never inherits a foreign lead or a tombstoned identity', () => {
  const base = {
    status: 'active',
    isLead: false,
    sessionId: 'session-before-clear',
    sessionStatus: 'active',
    sessionUpdatedAt: new Date().toISOString(),
    sessionProcessAlive: true,
    exitReason: null
  }

  assert.deepStrictEqual(
    choosePaneCoordinateReclaimId({
      candidates: [{ ...base, id: 'claude-ws-9', isLead: true }],
      requestSessionId: 'session-after-clear',
      workspaceLeadAgentId: 'claude-ws-2',
      nowMs: Date.now(),
      paneSessionRotation: true
    }),
    { agentId: null, refusal: 'pane_candidate_foreign_lead', adoptedDeadSessionId: null }
  )

  assert.deepStrictEqual(
    choosePaneCoordinateReclaimId({
      candidates: [{ ...base, id: 'claude-ws-9', status: 'expired', exitReason: 'pane-rotation' }],
      requestSessionId: 'session-after-clear',
      nowMs: Date.now(),
      paneSessionRotation: true
    }),
    { agentId: null, refusal: 'pane_candidate_tombstoned', adoptedDeadSessionId: null }
  )
})
