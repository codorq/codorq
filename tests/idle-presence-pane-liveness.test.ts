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

type PaneRow = { session: string; window: number; pane: number; command: string }

// `list-panes -a` in the exact tab-separated shape listAllPaneSnapshots parses, so pane occupancy
// is driven by pane_current_command rather than by anything the binding row claims.
function paneRunner(panes: readonly PaneRow[]): TmuxRunner {
  const stdout = panes
    .map((row) =>
      [`%${row.pane}`, row.session, String(row.window), String(row.pane), 'pane-title', '/tmp', row.command].join('\t')
    )
    .join('\n')
  return (args) => {
    if (args[0] === 'list-panes') return { status: 0, stdout, stderr: '' }
    if (args[0] === 'display-message') {
      if (args.includes('#{pane_current_command}')) return { status: 0, stdout: panes[0]?.command ?? '', stderr: '' }
      return { status: 0, stdout: '0', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

async function newService(opts: { tmuxRunner: TmuxRunner; agentHeartbeatTtlMs?: number }) {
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

// An agent in presence mode: registered, pane-bound, and deliberately quiet. No session pid and no
// presence claim, so the pane's current command is the only liveness evidence that exists.
async function idleBoundAgent(
  service: MemoryService,
  wsId: string,
  sessionId: string,
  pane: PaneRow
) {
  const agent = await service.registerAgentInstance({
    workspaceId: wsId, family: 'antigravity', roles: ['dev'], sessionId
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId, agentId: agent.id, sessionId, tmuxSessionName: pane.session
  })
  await service.createTerminalBinding({
    workspaceId: wsId, agentId: agent.id, sessionId,
    tmuxSessionName: pane.session, tmuxWindowIndex: pane.window, tmuxPaneIndex: pane.pane
  })
  return agent
}

function goQuiet(db: any, sessionId: string, agentId: string) {
  const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  db.raw().prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(stale, sessionId)
  db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agentId)
}

const isActive = async (service: MemoryService, wsId: string, agentId: string) =>
  (await service.listActiveAgentInstancesAsync(wsId)).some((a) => a.id === agentId)

// The presence-mode contradiction, in one pair of assertions. AGENT_GUIDELINES tells an idle agent
// to stay registered; the TTL used to expire it for exactly that. ag-codorq-zeta lost its identity
// six times in ~25 hours this way, with its pane alive and running its CLI the whole time.
test('an idle pane running its agent CLI keeps its identity through a reaper pass', async () => {
  const pane: PaneRow = { session: 'tns-idle-live', window: 0, pane: 1, command: 'claude' }
  const { db, service } = await newService({ tmuxRunner: paneRunner([pane]), agentHeartbeatTtlMs: 2000 })
  try {
    const wsId = 'ws-idle-live'
    service.upsertWorkspace({ id: wsId, title: 'Idle but live', paths: ['/tmp/ws-idle-live'] })
    const agent = await idleBoundAgent(service, wsId, 'sess-idle-live', pane)
    goQuiet(db, 'sess-idle-live', agent.id)

    await service.expireStaleAgents(wsId)

    assert.equal(
      await isActive(service, wsId, agent.id),
      true,
      'an idle agent that obeyed presence mode must not be reaped for being quiet'
    )
  } finally {
    await db.close()
  }
})

// The immortal-agent guard on the same path: a pane outlives its CLI, so a pane that fell back to a
// shell is a dead agent and the TTL must still take it. Without this the fix above would make every
// bound identity permanent.
test('an idle pane that fell back to a shell is still expired', async () => {
  const pane: PaneRow = { session: 'tns-idle-shell', window: 0, pane: 1, command: 'zsh' }
  const { db, service } = await newService({ tmuxRunner: paneRunner([pane]), agentHeartbeatTtlMs: 2000 })
  try {
    const wsId = 'ws-idle-shell'
    service.upsertWorkspace({ id: wsId, title: 'Shell pane', paths: ['/tmp/ws-idle-shell'] })
    const agent = await idleBoundAgent(service, wsId, 'sess-idle-shell', pane)
    goQuiet(db, 'sess-idle-shell', agent.id)

    await service.expireStaleAgents(wsId)

    assert.equal(
      await isActive(service, wsId, agent.id),
      false,
      'a pane with no agent in it must not keep the identity alive on the strength of its binding'
    )
  } finally {
    await db.close()
  }
})

async function leadWithStrandedCandidate(
  wsId: string,
  pane: PaneRow,
  opts: { reusePaneWithLiveAgent?: boolean } = {}
) {
  const { db, service } = await newService({ tmuxRunner: paneRunner([pane]) })
  service.upsertWorkspace({ id: wsId, title: 'Stranded pane', paths: [`/tmp/${wsId}`] })
  const lead = await service.registerAgentInstance({
    workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: `${wsId}-lead`, claimLeadIfMissing: true
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId, agentId: lead.id, sessionId: `${wsId}-lead`, pid: process.pid
  })

  const worker = await idleBoundAgent(service, wsId, `${wsId}-worker`, pane)
  // Expired directly rather than through a sweep: the sweep now protects this exact pane, and the
  // residue this signal exists for (a proven-dead session, an unregister, a runtime restart) leaves
  // the same row state.
  const now = new Date().toISOString()
  db.raw().prepare(`UPDATE agent_instances SET status = 'expired', expires_at = ? WHERE id = ?`).run(now, worker.id)

  if (opts.reusePaneWithLiveAgent) {
    const successor = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: `${wsId}-successor`
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId, agentId: successor.id, sessionId: `${wsId}-successor`, pid: process.pid
    })
    await service.createTerminalBinding({
      workspaceId: wsId, agentId: successor.id, sessionId: `${wsId}-successor`,
      tmuxSessionName: pane.session, tmuxWindowIndex: pane.window, tmuxPaneIndex: pane.pane
    })
  }

  const work = await service.workspaceMyWork(wsId, lead.id)
  assert.equal(work.ok, true)
  const leadView = (work as { leadView?: { strandedPanes?: Array<Record<string, unknown>> } }).leadView
  assert.ok(leadView, 'the caller is lead, so leadView is attached')
  return { db, workerId: worker.id, strandedPanes: leadView!.strandedPanes ?? [] }
}

test('a live pane behind an expired identity surfaces to the lead, naming pane and agent', async () => {
  const { db, workerId, strandedPanes } = await leadWithStrandedCandidate('ws-stranded-live', {
    session: 'tns-stranded', window: 0, pane: 2, command: 'claude'
  })
  try {
    assert.equal(strandedPanes.length, 1, 'the lost slot must not be invisible while work queues')
    assert.equal(strandedPanes[0].agentId, workerId, 'the item names the expired identity')
    assert.equal(strandedPanes[0].paneKey, 'tns-stranded:0.2', 'and the pane, so no manual list-panes diff is needed')
    assert.equal(strandedPanes[0].currentCommand, 'claude', 'and what is running there, which is the evidence')
  } finally {
    await db.close()
  }
})

test('an expired identity whose pane sits at a bare shell is not reported as stranded', async () => {
  const { db, strandedPanes } = await leadWithStrandedCandidate('ws-stranded-shell', {
    session: 'tns-stranded-shell', window: 0, pane: 3, command: 'zsh'
  })
  try {
    assert.deepEqual(strandedPanes, [], 'a pane whose CLI exited is dead, not stranded')
  } finally {
    await db.close()
  }
})

test('a pane a live agent has taken over is not reported as stranded', async () => {
  const { db, strandedPanes } = await leadWithStrandedCandidate(
    'ws-stranded-reused',
    { session: 'tns-stranded-reused', window: 0, pane: 4, command: 'claude' },
    { reusePaneWithLiveAgent: true }
  )
  try {
    assert.deepEqual(strandedPanes, [], 'the CLI in that pane belongs to the successor, so no slot was lost')
  } finally {
    await db.close()
  }
})
