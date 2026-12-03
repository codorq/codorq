process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { startWebServer } from '../src/web/server.js'
import { classifyWorkspaceWakeSuppression } from '../src/core/scheduler-wake.js'
import {
  isOperatorHoldAuthorized,
  resolveWorkspaceHold,
  type OperatorHoldRecord
} from '../src/core/operator-holds.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Task 5d22f34b. Operator holds are separate records that compose with workspace status and family
// controls; resuming one hold must never clear another control, and a drain must let owned work finish.

function hold(overrides: Partial<OperatorHoldRecord> = {}): OperatorHoldRecord {
  return {
    id: 'hold-0000-runtime',
    scope: 'runtime',
    scopeId: null,
    families: null,
    state: 'draining',
    actor: 'operator',
    createdAt: '2026-10-10T00:00:00.000Z',
    updatedAt: '2026-10-10T00:00:00.000Z',
    ...overrides
  }
}

test('hold resolution composes workspace status and holds, honours families and expiry', () => {
  assert.equal(resolveWorkspaceHold({ status: 'active' }), null)
  assert.deepEqual(resolveWorkspaceHold({ status: 'paused' }), { state: 'paused', workspaceStatus: 'paused', holds: [], allowsOwnedContinuation: false })

  const drain = hold()
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [drain] })?.state, 'draining')
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [drain] })?.allowsOwnedContinuation, true)
  assert.equal(resolveWorkspaceHold({ status: 'draining', operatorHolds: [drain] })?.allowsOwnedContinuation, false,
    'a legacy drain keeps its stricter no-continuation rule')
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [drain, hold({ id: 'p', state: 'paused' })] })?.state, 'paused')

  const codexOnly = hold({ families: ['codex'] })
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [codexOnly] }), null, 'workspace-level checks ignore a family hold')
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [codexOnly] }, 'claude'), null)
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [codexOnly] }, 'codex')?.holds.length, 1)

  const now = Date.parse('2026-10-10T12:00:00.000Z')
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [hold({ expiresAt: '2026-10-10T11:59:59.000Z' })] }, undefined, now), null)
  assert.equal(resolveWorkspaceHold({ status: 'active', operatorHolds: [hold({ endedAt: '2026-10-10T11:00:00.000Z' })] }, undefined, now), null)

  const suppression = classifyWorkspaceWakeSuppression({ status: 'active', operatorHolds: [drain] })
  assert.equal(suppression?.reason, 'workspace_paused_or_draining')
  assert.equal(suppression?.allowsOwnedContinuation, true)
  assert.deepEqual(classifyWorkspaceWakeSuppression({ status: 'paused' } as any), {
    reason: 'workspace_paused_or_draining',
    detail: 'workspace paused: automated wake suppressed'
  })
})

test('hold authority: the operator boundary for any scope; a lead only for its own workspace', () => {
  const lead = { id: 'lead', workspaceId: 'ws-a', isLead: true }
  assert.equal(isOperatorHoldAuthorized({ scope: 'runtime', operatorBoundary: true }), true)
  assert.equal(isOperatorHoldAuthorized({ scope: 'runtime', actor: null }), false)
  assert.equal(isOperatorHoldAuthorized({ scope: 'runtime', actor: lead }), false, 'leading one workspace does not authorize a fleet-wide hold')
  assert.equal(isOperatorHoldAuthorized({ scope: 'workspace', workspaceId: 'ws-a', actor: lead }), true)
  assert.equal(isOperatorHoldAuthorized({ scope: 'workspace', workspaceId: 'ws-b', actor: lead }), false)
  assert.equal(isOperatorHoldAuthorized({ scope: 'workspace', workspaceId: 'ws-a', actor: { id: 'dev', workspaceId: 'ws-a', isLead: false } }), false)
})

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

async function newService(dbEngine: 'sqlite' | 'postgres') {
  const calls: string[][] = []
  const provider = providerProcessFixture()
  const runner: TmuxRunner = (args) => {
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: '› \n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const db = await createTestMemoryDb({ dbEngine })
  const options = {
    redactSensitive: false, namespace: 'work', policy: 'default' as const, sensitivity: 'private' as const,
    semantic: { enabled: false, provider: 'local-hash' as const, model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    schedulerDisabled: true, backgroundTimersDisabled: true,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => undefined,
    dataDir: mkdtempSync(join(tmpdir(), 'codorq-operator-holds-')),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: runner
  }
  const service = new MemoryService(db, options)
  providers.set(service, provider)
  return { db, service, calls, restart: () => new MemoryService(db, options) }
}

async function bound(service: MemoryService, wsId: string, session: string, pane: number, family: 'claude' | 'codex' = 'claude') {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family, roles: ['dev'], sessionId: session })
  const tmux = { tmuxSessionName: `tns-codorq-oh-${wsId}`, primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(pane) }
  providers.get(service)?.declare({ id: tmux.primaryPaneId, session: tmux.tmuxSessionName, window: 0, index: pane, family })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: session, ...tmux })
  // SessionStart already created a stable-pane binding; name that same pane when updating it.
  await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: session, tmuxSessionName: tmux.tmuxSessionName, tmuxWindowIndex: 0, tmuxPaneIndex: pane, tmuxPaneId: tmux.primaryPaneId })
  return agent
}

async function readyTask(service: MemoryService, wsId: string, title: string, assignedAgentId?: string) {
  return service.createTaskAsync({
    listId: `work::workspace-${wsId}`, title, status: 'ready', actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...(assignedAgentId ? { assignedAgentId } : {}) }
  })
}

const claim = (service: MemoryService, taskId: string, agentId: string) =>
  service.updateTaskAsync({ id: taskId, status: 'in_progress', actorAgentId: agentId })

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: a runtime hold blocks new claims everywhere, covers a workspace created later, and survives a restart`, async () => {
    const { db, service, restart } = await newService(dbEngine)
    const runtime = await service.createOperatorHoldAsync({ scope: 'runtime', reason: 'maintenance window', actor: 'operator:test' })
    try {
      const wsId = `oh-runtime-${dbEngine}-${Date.now().toString(36)}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Created after the hold', paths: [`/tmp/${wsId}`] })
      const dev = await bound(service, wsId, 'sess-dev', 1)
      const task = await readyTask(service, wsId, 'Blocked claim', dev.id)

      const workspace = await service.getWorkspaceByIdAsync(wsId)
      assert.equal(workspace?.status, 'active', 'the hold never rewrites workspace status')
      await assert.rejects(claim(service, task.id, dev.id), /held for new work \(runtime hold [0-9a-f]{8} paused\)/)
      assert.equal(runtime.state, 'paused', 'nothing was in flight, so the drain settled at once')

      const restarted = restart()
      const [survivor] = await restarted.listOperatorHoldsAsync()
      assert.equal(survivor?.id, runtime.id, 'the hold is durable across a service restart')
      await assert.rejects(claim(restarted, task.id, dev.id), /held for new work/)

      await restarted.endOperatorHoldAsync({ holdId: runtime.id, actor: 'operator:test' })
      assert.equal((await claim(restarted, task.id, dev.id)).status, 'in_progress', 'ending the hold restores ordinary eligibility')
    } finally {
      await service.endOperatorHoldAsync({ holdId: runtime.id, actor: 'operator:test' }).catch(() => undefined)
      await db.close()
    }
  })

  test(`${dbEngine}: a family hold blocks only that family, and resume leaves every other control in place`, async () => {
    const { db, service } = await newService(dbEngine)
    try {
      const wsId = `oh-family-${dbEngine}-${Date.now().toString(36)}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Family hold', paths: [`/tmp/${wsId}`] })
      const claude = await bound(service, wsId, 'sess-claude', 1, 'claude')
      const codex = await bound(service, wsId, 'sess-codex', 2, 'codex')
      const forCodex = await readyTask(service, wsId, 'Codex work', codex.id)
      const forClaude = await readyTask(service, wsId, 'Claude work', claude.id)

      await service.setWorkspaceFamilyPauseAsync({ workspaceId: wsId, family: 'antigravity', paused: true, reason: 'independent' })
      const familyHold = await service.createOperatorHoldAsync({ scope: 'workspace', workspaceId: wsId, families: ['codex'], actor: 'operator:test' })
      await assert.rejects(claim(service, forCodex.id, codex.id), /held for new work/)
      assert.equal((await claim(service, forClaude.id, claude.id)).status, 'in_progress', 'another family keeps working')

      const workspaceHold = await service.createOperatorHoldAsync({ scope: 'workspace', workspaceId: wsId, actor: 'operator:test' })
      await service.endOperatorHoldAsync({ holdId: familyHold.id, actor: 'operator:test' })
      await assert.rejects(claim(service, forCodex.id, codex.id), /held for new work/, 'the workspace hold still applies')

      await service.setWorkspaceStatusAsync(wsId, 'paused')
      await service.endOperatorHoldAsync({ holdId: workspaceHold.id, actor: 'operator:test' })
      const after = await service.getWorkspaceByIdAsync(wsId)
      assert.equal(after?.status, 'paused', 'resume does not clear the legacy workspace pause')
      assert.ok((after?.metadata?.familyPauses as Record<string, unknown>)?.antigravity, 'resume does not clear a family pause')
      await assert.rejects(claim(service, forCodex.id, codex.id), /maintenance mode \(paused\)/)
    } finally {
      await db.close()
    }
  })

  test(`${dbEngine}: a drain waits for owned in-flight work, lets it continue, then becomes paused`, async () => {
    const { db, service } = await newService(dbEngine)
    try {
      const wsId = `oh-drain-${dbEngine}-${Date.now().toString(36)}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Drain', paths: [`/tmp/${wsId}`] })
      const dev = await bound(service, wsId, 'sess-dev', 1)
      const owned = await readyTask(service, wsId, 'Owned work', dev.id)
      await claim(service, owned.id, dev.id)

      const drain = await service.createOperatorHoldAsync({ scope: 'workspace', workspaceId: wsId, actor: 'operator:test' })
      assert.equal(drain.state, 'draining')
      assert.equal(await service.getOperatorHoldInFlightCountAsync(drain), 1)
      assert.equal((await service.reconcileOperatorHoldsAsync()).paused.length, 0, 'in-flight work keeps the hold draining')

      const [binding] = await service.listTerminalBindings(wsId)
      const send = (taskId: string) => (service as any).sendWakeToBindingAsync({
        workspaceId: wsId, agent: dev, binding, target: `${binding.tmuxSessionName}:0.1`, taskId, title: 'wake', reason: 'idle_tick'
      })
      const fresh = await readyTask(service, wsId, 'New work', dev.id)
      assert.deepEqual(await send(fresh.id), { ok: false, reason: 'workspace_paused_or_draining' }, 'new work is refused at final send')
      const continuation = await send(owned.id)
      assert.notEqual(continuation.reason, 'workspace_paused_or_draining', 'owned in-flight work may still be woken')

      await service.updateTaskAsync({
        id: owned.id, status: 'ready_for_review', actorAgentId: dev.id,
        metadata: { evidence: { branch: 'b', commit: 'c'.repeat(40) } }
      })
      const settled = await service.getOperatorHoldAsync(drain.id)
      assert.equal(settled?.state, 'paused', 'the hold pauses once nothing it covers is in flight')
      ;(service as any).lastEquivalentWakeAt?.clear?.()
      assert.deepEqual(await send(owned.id), { ok: false, reason: 'workspace_paused_or_draining' }, 'a paused hold refuses every automated wake')
    } finally {
      await db.close()
    }
  })

  test(`${dbEngine}: an expired hold ends itself with an expiry reason`, async () => {
    const { db, service } = await newService(dbEngine)
    try {
      const wsId = `oh-expiry-${dbEngine}-${Date.now().toString(36)}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Expiry', paths: [`/tmp/${wsId}`] })
      await assert.rejects(service.createOperatorHoldAsync({ scope: 'workspace', workspaceId: wsId, expiresAt: '2000-01-01T00:00:00.000Z', actor: 'operator:test' }), /future/)
      const expiring = await service.createOperatorHoldAsync({ scope: 'workspace', workspaceId: wsId, expiresAt: new Date(Date.now() + 60_000).toISOString(), actor: 'operator:test' })
      const { expired } = await service.reconcileOperatorHoldsAsync(Date.now() + 120_000)
      assert.deepEqual(expired, [expiring.id])
      const ended = await service.getOperatorHoldAsync(expiring.id)
      assert.equal(ended?.endReason, 'expired')
      assert.equal(await service.endOperatorHoldAsync({ holdId: expiring.id, actor: 'operator:test' }).then(h => h.endReason), 'expired', 'ending twice is a no-op')
    } finally {
      await db.close()
    }
  })
}

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

async function openTransport(base: string): Promise<string> {
  const init = await mcpCall(base, null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  return init.sessionId as string
}

test('mcp transport: only the bound lead of the workspace may set or end its hold, and no lead touches a runtime hold', async () => {
  const { db, service } = await newService('sqlite')
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-holds-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-mcp-a', title: 'A', paths: ['/tmp/ws-mcp-a'] })
    await service.upsertWorkspaceAsync({ id: 'ws-mcp-b', title: 'B', paths: ['/tmp/ws-mcp-b'] })
    const dev = await service.registerAgentInstance({ workspaceId: 'ws-mcp-a', family: 'claude', roles: ['dev'] })
    const lead = await service.registerAgentInstance({ workspaceId: 'ws-mcp-a', family: 'codex', roles: ['lead'], claimLeadIfMissing: true })
    const call = (transport: string, id: number, name: string, args: Record<string, unknown>) =>
      mcpCall(base, transport, id, 'tools/call', { name, arguments: args })

    const unbound = await openTransport(base)
    const refused = await call(unbound, 2, 'operator_hold_set', { scope: 'workspace', workspaceId: 'ws-mcp-a' })
    assert.equal(refused.json.result.isError, true, 'an unbound caller has no authority')

    const devTransport = await openTransport(base)
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-mcp-a', agentId: dev.id, sessionId: devTransport })
    const devRefused = await call(devTransport, 3, 'operator_hold_set', { scope: 'runtime' })
    assert.equal(devRefused.json.result.isError, true, 'a worker cannot hold the runtime')

    const leadTransport = await openTransport(base)
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-mcp-a', agentId: lead.id, sessionId: leadTransport })
    const otherWorkspace = await call(leadTransport, 4, 'operator_hold_set', { scope: 'workspace', workspaceId: 'ws-mcp-b' })
    assert.equal(otherWorkspace.json.result.isError, true, 'a lead cannot hold another workspace')
    const leadRuntime = await call(leadTransport, 41, 'operator_hold_set', { scope: 'runtime' })
    assert.equal(leadRuntime.json.result.isError, true, 'a lead cannot start a runtime hold')
    assert.match(leadRuntime.json.result.content[0].text, /Operator authority \(HTTP operator header or local CLI\) is required/)
    const operatorRuntime = await service.createOperatorHoldAsync({ scope: 'runtime', reason: 'operator maintenance', actor: 'operator:ops-desk' })
    const leadLift = await call(leadTransport, 42, 'operator_hold_end', { holdId: operatorRuntime.id })
    assert.equal(leadLift.json.result.isError, true, 'a lead cannot lift the operator runtime hold')
    assert.equal((await service.getOperatorHoldAsync(operatorRuntime.id))?.endedAt, undefined, 'the runtime hold is still in force')
    await service.endOperatorHoldAsync({ holdId: operatorRuntime.id, actor: 'operator:ops-desk' })

    const created = JSON.parse((await call(leadTransport, 5, 'operator_hold_set', { scope: 'workspace', workspaceId: 'ws-mcp-a', families: ['claude'], reason: 'lead pause' })).json.result.content[0].text)
    assert.equal(created.ok, true)
    assert.equal(created.hold.actor, lead.id)
    assert.deepEqual(created.hold.families, ['claude'])

    const devEnd = await call(devTransport, 6, 'operator_hold_end', { holdId: created.hold.id })
    assert.equal(devEnd.json.result.isError, true, 'a worker cannot resume a hold')
    const listed = JSON.parse((await call(devTransport, 7, 'operator_hold_list', {})).json.result.content[0].text)
    assert.equal(listed.holds.length, 1, 'anyone may read holds')

    const ended = JSON.parse((await call(leadTransport, 8, 'operator_hold_end', { holdId: created.hold.id })).json.result.content[0].text)
    assert.equal(ended.hold.endReason, 'resumed')
  } finally {
    await runtime.close()
    rmSync(dataDir, { recursive: true, force: true })
    await service.close()
    await db.close()
  }
})

test('http api: setting or ending a hold requires the operator header', async () => {
  const db = await createTestMemoryDb()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const base = `http://${runtime.host}:${runtime.port}`
  const post = (path: string, body: Record<string, unknown>, operator: boolean) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(operator ? { 'x-codorq-operator': 'true' } : {}) },
    body: JSON.stringify(body)
  })
  try {
    assert.equal((await post('/api/operator/holds', { scope: 'runtime' }, false)).status, 403)
    assert.equal((await post('/api/operator/holds', { scope: 'nowhere' }, true)).status, 400)
    assert.equal((await post('/api/operator/holds', { scope: 'workspace', workspaceId: 'missing-ws' }, true)).status, 400)

    const created = await post('/api/operator/holds', { scope: 'runtime', reason: 'http', actor: 'ops-desk' }, true)
    assert.equal(created.status, 201)
    const { hold } = await created.json() as { hold: OperatorHoldRecord & { inFlight: number } }
    assert.equal(hold.actor, 'operator:ops-desk')
    assert.equal(hold.inFlight, 0)

    const listed = await (await fetch(`${base}/api/operator/holds`)).json() as { holds: OperatorHoldRecord[] }
    assert.deepEqual(listed.holds.map(entry => entry.id), [hold.id])

    assert.equal((await post(`/api/operator/holds/${hold.id}/end`, {}, false)).status, 403)
    const ended = await post(`/api/operator/holds/${hold.id}/end`, {}, true)
    assert.equal(ended.status, 200)
    assert.equal(((await ended.json()) as { hold: OperatorHoldRecord }).hold.endReason, 'resumed')
  } finally {
    await runtime.close()
    await db.close()
  }
})
