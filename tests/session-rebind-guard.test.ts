import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()
const declarePane = (service: MemoryService, index: number, providerPid?: number) =>
  providers.get(service)?.declare({ id: namespacedPaneId(index), session: 'tns-codorq', window: 0, index, family: 'codex', providerPid })

async function createTestService() {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args: readonly string[]) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  } as any)
  providers.set(service, provider)
  return { db, service }
}

async function setupLiveAgent(service: MemoryService, providerPid?: number) {
  service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
  service.upsertSession({ id: 'sess-live', agent: 'codex' })
  const agent = await service.registerAgentInstance({
    workspaceId: 'ws1',
    family: 'codex',
    roles: ['dev'],
    sessionId: 'sess-live'
  })
  declarePane(service, 0, providerPid)
  await service.startRuntimeSessionAsync({
    workspaceId: 'ws1',
    agentId: agent.id,
    sessionId: 'sess-live',
    tmuxSessionName: 'tns-codorq',
    primaryWindowIndex: 0,
    primaryPaneId: '%900000'
  })
  return agent
}

async function waitForOwnedExit(child: ChildProcess, exit: Promise<void>) {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([exit, new Promise<void>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Owned incumbent ${child.pid} exit unconfirmed`)), 5000)
    })])
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'owned incumbent exit was observed')
  } finally { clearTimeout(timer) }
}

test('session_start rejects rebinding a live agent identity from a different pane', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    declarePane(service, 7)

    await assert.rejects(
      service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-hijack',
        tmuxSessionName: 'tns-codorq',
        primaryWindowIndex: 0,
        primaryPaneId: '%900007'
      }),
      /already live on session sess-live/
    )

    const row = db.raw()
      .prepare('SELECT session_id as sessionId FROM agent_instances WHERE id = ?')
      .get(agent.id) as { sessionId: string }
    assert.equal(row.sessionId, 'sess-live', 'agent identity must stay bound to its live session')
  } finally {
    await db.close()
  }
})

test('session_start rejects a different session without pane evidence while the identity is live', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)

    await assert.rejects(
      service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-headless'
      }),
      /already live on session sess-live/
    )
    assert.throws(() => service.startRuntimeSession({
      workspaceId: 'ws1', agentId: agent.id, sessionId: 'sess-headless-sync'
    }), /already live on session sess-live/)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.sessionId, 'sess-live')
    assert.equal(await service.getRuntimeSessionByIdAsync('sess-headless'), null)
    assert.equal(await service.getRuntimeSessionByIdAsync('sess-headless-sync'), null)
  } finally {
    await db.close()
  }
})

test('session_start allows same-pane reclaim under a new session id', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)

    const bound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess-reclaim',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    assert.equal(bound.sessionId, 'sess-reclaim')

    const row = db.raw()
      .prepare('SELECT session_id as sessionId FROM agent_instances WHERE id = ?')
      .get(agent.id) as { sessionId: string }
    assert.equal(row.sessionId, 'sess-reclaim')
  } finally {
    await db.close()
  }
})

test('session_start allows rebinding once the live session heartbeat is stale', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)

    const oldDate = new Date(Date.now() - 35 * 60 * 1000).toISOString()
    db.raw()
      .prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?')
      .run(oldDate, oldDate, 'sess-live')
    declarePane(service, 7)

    const bound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess-recovered',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 0,
      primaryPaneId: '%900007'
    })
    assert.equal(bound.sessionId, 'sess-recovered')
  } finally {
    await db.close()
  }
})

test('session_start allows an operator-approved rotation the operator actually approved', async () => {
  const { db, service } = await createTestService()
  let child: ChildProcess | undefined
  let childExit: Promise<void> | undefined
  try {
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const incumbent = child
    childExit = new Promise(resolve => incumbent.once('exit', () => resolve()))
    await new Promise<void>((resolve, reject) => { incumbent.once('spawn', resolve); incumbent.once('error', reject) })
    assert.ok(incumbent.pid, 'the fixture owns a successfully spawned incumbent child')
    const agent = await setupLiveAgent(service, incumbent.pid)
    // The flag is a request, not a grant: a takeover also needs a single-use approval the operator
    // decided in the Cockpit, scoped to this exact displacement (task b629f49a).
    const approval = await service.createApprovalRequestAsync({
      workspaceId: 'ws1',
      sessionId: 'sess-live',
      agentId: agent.id,
      requestType: 'identity_takeover',
      description: 'rotation',
      metadata: { takeover: { workspaceId: 'ws1', agentId: agent.id, incumbentSessionId: 'sess-live', targetSessionId: 'sess-rotated' } }
    })
    await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })
    declarePane(service, 7)

    const request = {
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess-rotated',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 0,
      primaryPaneId: '%900007',
      metadata: { operatorApprovedRotation: true, takeoverApprovalId: approval.id }
    }
    await assert.rejects(service.startRuntimeSessionAsync(request, { route: 'operator_ui' }), /incumbent process.*still running/)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.sessionId, 'sess-live')
    const approvalWhileLive = await service.getApprovalRequestByIdAsync(approval.id)
    assert.equal((approvalWhileLive?.metadata?.takeover as Record<string, unknown>)?.consumedAt, undefined,
      'live-incumbent refusal must not consume the approval')
    incumbent.kill('SIGKILL')
    await waitForOwnedExit(incumbent, childExit)
    providers.get(service)?.retire(namespacedPaneId(0))
    const bound = await service.startRuntimeSessionAsync(request, { route: 'operator_ui' })
    assert.equal(bound.sessionId, 'sess-rotated')
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await waitForOwnedExit(child, childExit!)
    }
    await db.close()
  }
})

test('session_start re-run on the same session id is unaffected by the guard', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)

    const bound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess-live'
    })
    assert.equal(bound.sessionId, 'sess-live')
    assert.equal(service.startRuntimeSession({ workspaceId: 'ws1', agentId: agent.id, sessionId: 'sess-live' }).sessionId, 'sess-live')
  } finally {
    await db.close()
  }
})
