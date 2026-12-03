import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import {
  EXECUTION_AGENT_FAMILIES,
  evaluateEffectiveAgentFamilyPolicy,
  defaultGlobalAgentFamilyPolicy,
  defaultWorkspaceAgentFamilyPolicy
} from '../src/core/agent-family-policy.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

const semantic = {
  enabled: false,
  provider: 'local-hash' as const,
  model: 'test',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function registerAgent(
  service: MemoryService,
  workspaceId: string,
  family: 'codex' | 'claude' | 'antigravity' | 'opencode',
  sessionId: string
) {
  const agent = await service.registerAgentInstance({ workspaceId, family, roles: ['dev'], sessionId })
  const paneIndex = Math.floor(Math.random() * 1000) + 1
  providers.get(service)?.declare({ id: namespacedPaneId(paneIndex), session: `tns-${workspaceId}`, window: 0, index: paneIndex, family })
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: `tns-${workspaceId}`,
    primaryWindowIndex: 0,
    primaryPaneId: namespacedPaneId(paneIndex)
  })
  await service.createTerminalBinding({
    workspaceId,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: `tns-${workspaceId}`,
    tmuxWindowIndex: 0,
    tmuxPaneIndex: paneIndex
  })
  return agent
}

test('pure domain: matrix evaluation across all four families with global disable precedence (AC1 & AC2)', () => {
  const global = defaultGlobalAgentFamilyPolicy()
  const workspace = defaultWorkspaceAgentFamilyPolicy()

  // Codex: global enabled, workspace inherit -> effective enabled (source: global)
  // Claude: global enabled, workspace disabled -> effective disabled (source: workspace)
  // Antigravity: global disabled, workspace enabled -> effective disabled (source: global, cannot bypass!)
  // OpenCode: global disabled, workspace inherit -> effective disabled (source: global)
  global.antigravity.enabled = false
  global.antigravity.reason = 'global maintenance'
  global.opencode.enabled = false
  global.opencode.reason = 'cost controls'

  workspace.claude.mode = 'disabled'
  workspace.claude.reason = 'workspace test disable'
  workspace.antigravity.mode = 'enabled'
  workspace.antigravity.reason = 'workspace attempt bypass'

  const effective = evaluateEffectiveAgentFamilyPolicy(global, workspace)

  assert.equal(effective.codex.effective, true)
  assert.equal(effective.codex.source, 'global')

  assert.equal(effective.claude.effective, false)
  assert.equal(effective.claude.source, 'workspace')
  assert.equal(effective.claude.reason, 'workspace test disable')

  // AC2: workspace enabled cannot bypass a global disable
  assert.equal(effective.antigravity.effective, false)
  assert.equal(effective.antigravity.source, 'global')
  assert.equal(effective.antigravity.configuredWorkspace, 'enabled')
  assert.equal(effective.antigravity.configuredGlobal, false)
  assert.equal(effective.antigravity.reason, 'global maintenance')

  assert.equal(effective.opencode.effective, false)
  assert.equal(effective.opencode.source, 'global')
  assert.equal(effective.opencode.reason, 'cost controls')
})

test('persistence & defaults: unconfigured database defaults to all families enabled (AC7)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })

  try {
    const global = await service.getGlobalAgentFamilyPolicyAsync()
    for (const fam of EXECUTION_AGENT_FAMILIES) {
      assert.equal(global[fam].enabled, true, `default global ${fam} must be enabled`)
    }

    const wsId = 'ws-policy-defaults'
    service.upsertWorkspace({ id: wsId, title: 'Defaults WS', paths: ['/tmp/ws-defaults'] })

    const wsPolicy = await service.getWorkspaceAgentFamilyPolicyAsync(wsId)
    for (const fam of EXECUTION_AGENT_FAMILIES) {
      assert.equal(wsPolicy[fam].mode, 'inherit', `default workspace ${fam} must be inherit`)
    }

    const effective = await service.getEffectiveAgentFamilyPolicyAsync(wsId)
    for (const fam of EXECUTION_AGENT_FAMILIES) {
      assert.equal(effective[fam].effective, true, `effective ${fam} must be enabled by default`)
      assert.equal(effective[fam].source, 'global')
    }
  } finally {
    await service.close()
    await db.close()
  }
})

test('dispatch suppression & diagnostics: workspace disabled family excluded from dispatch (AC2)', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  providers.set(service, provider)

  try {
    const wsId = 'ws-dispatch-suppression'
    service.upsertWorkspace({ id: wsId, title: 'Dispatch WS', paths: ['/tmp/ws-dispatch'] })
    const claude = await registerAgent(service, wsId, 'claude', 'sess-claude')
    const codex = await registerAgent(service, wsId, 'codex', 'sess-codex')

    // Disable claude on the workspace
    await service.setWorkspaceAgentFamilyPolicyAsync({
      workspaceId: wsId,
      family: 'claude',
      mode: 'disabled',
      reason: 'testing claude disable',
      updatedBy: 'operator'
    })

    const { dispatchable, diagnostics } = await service.getDispatchableAgentsAsync(wsId)
    assert.equal(dispatchable.some((a) => a.id === claude.id), false, 'claude must not be dispatchable')
    assert.equal(dispatchable.some((a) => a.id === codex.id), true, 'codex must be dispatchable')

    const claudeDiag = diagnostics.find((d) => d.agentId === claude.id)
    assert.ok(claudeDiag, 'diagnostic entry must exist for claude')
    assert.equal(claudeDiag.reason, 'agent_family_disabled')
    assert.match(claudeDiag.details || '', /testing claude disable/)

    // Direct task assignment without forceAssignment must reject
    assert.throws(() => {
      service.createTask({
        listId: `work::workspace-${wsId}`,
        title: 'Task for disabled family',
        status: 'ready',
        metadata: {
          workspaceId: wsId,
          requiredRoles: ['dev'],
          assignedAgentId: claude.id,
          acceptanceCriteria: ['AC1'],
          testPlan: ['TP1']
        }
      })
    }, /family claude is (paused|disabled)/)

    // Manual operator assignment with forceAssignment: true succeeds (AC4)
    const forced = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Manual forced task for disabled family',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: claude.id,
        forceAssignment: true,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    assert.equal(forced.metadata?.assignedAgentId, claude.id)
  } finally {
    await service.close()
    await db.close()
  }
})

test('active turn preservation: policy disable does not steal or cancel in-progress work (AC3)', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  providers.set(service, provider)

  try {
    const wsId = 'ws-active-turn'
    service.upsertWorkspace({ id: wsId, title: 'Active Turn WS', paths: ['/tmp/ws-active'] })
    const claude = await registerAgent(service, wsId, 'claude', 'sess-claude-active')

    // Create a task and transition to in_progress assigned to claude
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Active in-progress task',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: claude.id,
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })
    service.updateTask({
      listId: `work::workspace-${wsId}`,
      id: task.id,
      status: 'in_progress',
      actorAgentId: claude.id
    })

    // Now disable claude globally via policy
    await service.setGlobalAgentFamilyPolicyAsync({
      family: 'claude',
      enabled: false,
      reason: 'global claude emergency halt',
      updatedBy: 'admin'
    })

    // 1. Task must still be in_progress and assigned to claude (not stolen or canceled)
    const taskAfter = service.getTaskGraph(`work::workspace-${wsId}`).tasks.find((t) => t.id === task.id)
    assert.equal(taskAfter?.status, 'in_progress')
    assert.equal(taskAfter?.metadata?.assignedAgentId, claude.id)

    // 2. Claude's check-in (workspaceMyWork) allows seeing and finishing the active turn
    const claudeWork = await service.workspaceMyWork(wsId, claude.id)
    assert.equal(claudeWork.ok, true, 'in-progress agent must still check in to complete active turn')
    if (claudeWork.ok) {
      assert.equal(claudeWork.myInProgress.length, 1)
      assert.equal(claudeWork.myInProgress[0].id, task.id)
      // AC3: receives no NEW unassigned ready work
      assert.deepEqual(claudeWork.readyForMyRoles, {})
    }

    // 3. Register a second claude agent without active work
    const idleClaude = await registerAgent(service, wsId, 'claude', 'sess-claude-idle')
    const idleWork = await service.workspaceMyWork(wsId, idleClaude.id)
    assert.equal(idleWork.ok, false)
    assert.equal(idleWork.errorCode, 'agent_family_disabled')

    // 4. Prompting the disabled agent refuses with agent_family_disabled
    const promptRes = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [idleClaude.id],
      prompt: 'do some work'
    })
    assert.equal(promptRes.refused.length, 1)
    assert.equal(promptRes.refused[0].reason, 'agent_family_disabled:claude')
  } finally {
    await service.close()
    await db.close()
  }
})

test('state separation: operator policy is distinct from provider capacity and per-agent pause (AC4 & AC5)', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  })
  providers.set(service, provider)

  try {
    const wsId = 'ws-separation'
    service.upsertWorkspace({ id: wsId, title: 'Separation WS', paths: ['/tmp/ws-sep'] })
    const codex = await registerAgent(service, wsId, 'codex', 'sess-codex-sep')

    // Set operator policy
    await service.setWorkspaceAgentFamilyPolicyAsync({
      workspaceId: wsId,
      family: 'codex',
      mode: 'disabled',
      reason: 'operator scheduled pause',
      updatedBy: 'operator'
    })

    // Verify workspace metadata has agentFamilyPolicy and NOT capacitySuppressions
    const ws = await service.getWorkspaceByIdAsync(wsId)
    assert.ok(ws?.metadata?.agentFamilyPolicy)
    assert.equal(ws?.metadata?.capacitySuppressions, undefined, 'policy must not touch capacity suppressions')
    assert.equal(ws?.metadata?.capacityClearances, undefined, 'policy must not touch capacity clearances')

    // Diagnostics report agent_family_disabled
    const { diagnostics: diag1 } = await service.getDispatchableAgentsAsync(wsId)
    assert.equal(diag1.find((d) => d.agentId === codex.id)?.reason, 'agent_family_disabled')

    // Now set per-agent pause on codex
    await service.updateAgentInstanceAsync({ agentId: codex.id, metadata: { paused: true } })

    // Per-agent pause takes precedence over family policy
    const { diagnostics: diag2 } = await service.getDispatchableAgentsAsync(wsId)
    assert.equal(diag2.find((d) => d.agentId === codex.id)?.reason, 'paused')

    // Re-enabling policy does not clear individual pause
    await service.setWorkspaceAgentFamilyPolicyAsync({
      workspaceId: wsId,
      family: 'codex',
      mode: 'enabled',
      updatedBy: 'operator'
    })
    const { diagnostics: diag3 } = await service.getDispatchableAgentsAsync(wsId)
    assert.equal(diag3.find((d) => d.agentId === codex.id)?.reason, 'paused')
  } finally {
    await service.close()
    await db.close()
  }
})

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connection': 'close',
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

function toolPayload(response: { json: any }): any {
  return JSON.parse(response.json.result.content[0].text)
}

async function openTransport(base: string): Promise<string> {
  const init = await mcpCall(base, null, 1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' }
  })
  return init.sessionId as string
}

test('mcp transport: agent_family_policy_get and agent_family_policy_set enforce operator authority (AC6)', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-policy-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`

  try {
    const wsId = 'ws-mcp-policy'
    service.upsertWorkspace({ id: wsId, title: 'MCP Policy WS', paths: ['/tmp/ws-mcp'] })
    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead'],
      claimLeadIfMissing: true
    })
    const transport = await openTransport(base)

    // 1. Read policy via agent_family_policy_get
    const getRes = toolPayload(await mcpCall(base, transport, 2, 'tools/call', {
      name: 'agent_family_policy_get',
      arguments: { workspaceId: wsId }
    }))
    assert.equal(getRes.ok, true)
    assert.equal(getRes.workspaceId, wsId)
    assert.equal(getRes.global.codex.enabled, true)
    assert.equal(getRes.workspace.codex.mode, 'inherit')
    assert.equal(getRes.effective.codex.effective, true)

    // 2. Unauthorized mutation without operator authority must fail
    const unauthRes = await mcpCall(base, transport, 3, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        updatedBy: 'agent'
      }
    })
    assert.equal(unauthRes.json.result.isError, true)
    assert.match(unauthRes.json.result.content[0].text, /Operator or admin authority is required/)

    // 2b. Forged updatedBy:'admin' without operator authority must also fail (finding fa90bcce)
    const forgedAdminRes = await mcpCall(base, transport, 31, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        updatedBy: 'admin'
      }
    })
    assert.equal(forgedAdminRes.json.result.isError, true)
    assert.match(forgedAdminRes.json.result.content[0].text, /Operator or admin authority is required/)

    // 2c. Unprivileged worker agent calling with forged admin and operatorOverride must fail
    const workerRes = await mcpCall(base, transport, 32, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        actorAgentId: dev.id,
        updatedBy: 'admin',
        operatorOverride: true
      }
    })
    assert.equal(workerRes.json.result.isError, true)
    assert.match(workerRes.json.result.content[0].text, /Operator or admin authority is required/)

    // 2d. Caller passing operatorOverride:true without an authenticated lead/admin actor must fail (finding 20eb683d)
    const overrideUnauthRes = await mcpCall(base, transport, 33, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        operatorOverride: true
      }
    })
    assert.equal(overrideUnauthRes.json.result.isError, true)
    assert.match(overrideUnauthRes.json.result.content[0].text, /Operator or admin authority is required/)

    // 2e. Unbound caller passing actorAgentId: lead.id without an authenticated session must fail (finding c11a37c1)
    const unboundImpersonateRes = await mcpCall(base, transport, 34, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        actorAgentId: lead.id
      }
    })
    assert.equal(unboundImpersonateRes.json.result.isError, true)
    assert.match(unboundImpersonateRes.json.result.content[0].text, /Operator or admin authority is required/)

    // 2f. Authenticated worker session attempting mutation or impersonating lead must fail
    const devTransport = await openTransport(base)
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: devTransport
    })
    const devMutationRes = await mcpCall(base, devTransport, 35, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        actorAgentId: dev.id
      }
    })
    assert.equal(devMutationRes.json.result.isError, true)
    assert.match(devMutationRes.json.result.content[0].text, /Operator or admin authority is required/)

    const devImpersonateRes = await mcpCall(base, devTransport, 36, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        actorAgentId: lead.id
      }
    })
    assert.equal(devImpersonateRes.json.result.isError, true)
    assert.match(devImpersonateRes.json.result.content[0].text, /cannot impersonate/)

    // Bind lead agent to transport so subsequent calls are authenticated as lead
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: transport
    })

    // 3. Unauthorized global mutation by lead actor fails because global policy requires operator authority (AC2 & AC6)
    const setGlobalLeadRes = await mcpCall(base, transport, 4, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'global',
        family: 'opencode',
        enabled: false,
        reason: 'lead mcp test disable',
        actorAgentId: lead.id,
        updatedBy: 'lead'
      }
    })
    assert.equal(setGlobalLeadRes.json.result.isError, true)
    assert.match(setGlobalLeadRes.json.result.content[0].text, /Operator or admin authority is required/)

    // 4. Authorized workspace mutation by trusted lead actor succeeds
    const setWsRes = toolPayload(await mcpCall(base, transport, 5, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'workspace',
        workspaceId: wsId,
        family: 'claude',
        mode: 'disabled',
        reason: 'lead disable for workspace',
        actorAgentId: lead.id
      }
    }))
    assert.equal(setWsRes.ok, true)
    assert.equal(setWsRes.scope, 'workspace')
    assert.equal(setWsRes.workspace.claude.mode, 'disabled')
    assert.equal(setWsRes.effective.claude.effective, false)

    // 5. Authorized workspace mutation by another trusted lead agent succeeds
    const lead2 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'antigravity',
      roles: ['lead']
    })
    const transport2 = await openTransport(base)
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: lead2.id,
      sessionId: transport2
    })
    const setAdminRes = toolPayload(await mcpCall(base, transport2, 6, 'tools/call', {
      name: 'agent_family_policy_set',
      arguments: {
        scope: 'workspace',
        workspaceId: wsId,
        family: 'opencode',
        mode: 'enabled',
        actorAgentId: lead2.id,
        reason: 'lead enabling family for workspace'
      }
    }))
    assert.equal(setAdminRes.ok, true)
    assert.equal(setAdminRes.workspace.opencode.mode, 'enabled')
  } finally {
    await runtime.close()
    rmSync(dataDir, { recursive: true, force: true })
    await service.close()
    await db.close()
  }
})

test('http api: POST /api/agent-family-policy enforces operator/admin authority (AC6)', async () => {
  const db = await createTestMemoryDb()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const base = `http://${runtime.host}:${runtime.port}`

  try {
    const wsId = 'ws-http-policy'
    const service = new MemoryService(db, {
      namespace: 'work',
      redactSensitive: true,
      agentHeartbeatTtlMs: 60_000,
      semantic,
      policy: 'default',
      sensitivity: 'private',
      tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
    })
    service.upsertWorkspace({ id: wsId, title: 'HTTP Policy WS', paths: ['/tmp/ws-http'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })
    const lead = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['lead'],
      claimLeadIfMissing: true
    })

    // 1. GET /api/agent-family-policy returns 200 with default policy
    const getRes = await fetch(`${base}/api/agent-family-policy?workspaceId=${encodeURIComponent(wsId)}`)
    assert.equal(getRes.status, 200)
    const getBody = await getRes.json() as any
    assert.equal(getBody.ok, true)
    assert.equal(getBody.global.codex.enabled, true)
    assert.equal(getBody.workspace.codex.mode, 'inherit')
    assert.equal(getBody.effective.codex.effective, true)

    // 2. Unprivileged POST without operator/admin authority returns 403
    const unauthRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'global',
        family: 'opencode',
        enabled: false,
        updatedBy: 'agent'
      })
    })
    assert.equal(unauthRes.status, 403)
    const unauthBody = await unauthRes.json() as any
    assert.equal(unauthBody.ok, false)
    assert.match(unauthBody.error, /Operator or admin authority is required/)

    // 3. Unprivileged POST with default/unspecified updatedBy returns 403
    const defaultUnauthRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'global',
        family: 'opencode',
        enabled: false
      })
    })
    assert.equal(defaultUnauthRes.status, 403)

    // 3b. Forged updatedBy:'admin' without operator authority must return 403 (finding fa90bcce)
    const forgedAdminRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'global',
        family: 'opencode',
        enabled: false,
        updatedBy: 'admin'
      })
    })
    assert.equal(forgedAdminRes.status, 403)
    const forgedAdminBody = await forgedAdminRes.json() as any
    assert.equal(forgedAdminBody.ok, false)
    assert.match(forgedAdminBody.error, /Operator or admin authority is required/)

    // 3c. Unprivileged worker agent caller with forged admin and operatorOverride returns 403
    const workerAgentRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'global',
        family: 'opencode',
        enabled: false,
        actorAgentId: dev.id,
        updatedBy: 'admin',
        operatorOverride: true
      })
    })
    assert.equal(workerAgentRes.status, 403)

    // 3d. Caller passing operatorOverride:true without operator headers or lead actor must return 403 (finding 20eb683d)
    const overrideUnauthHttpRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'global',
        family: 'opencode',
        enabled: false,
        operatorOverride: true
      })
    })
    assert.equal(overrideUnauthHttpRes.status, 403)
    const overrideUnauthBody = await overrideUnauthHttpRes.json() as any
    assert.equal(overrideUnauthBody.ok, false)
    assert.match(overrideUnauthBody.error, /Operator or admin authority is required/)

    // 3e. Caller supplying actorAgentId: lead.id without operator header must return 403 (finding c11a37c1)
    const leadImpersonateHttpRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'global',
        family: 'opencode',
        enabled: false,
        actorAgentId: lead.id
      })
    })
    assert.equal(leadImpersonateHttpRes.status, 403)
    const leadImpersonateBody = await leadImpersonateHttpRes.json() as any
    assert.equal(leadImpersonateBody.ok, false)
    assert.match(leadImpersonateBody.error, /Operator or admin authority is required/)

    // 4. Authorized POST with operator authority header succeeds for global scope
    const authGlobalRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-operator-authority': 'true'
      },
      body: JSON.stringify({
        scope: 'global',
        family: 'opencode',
        enabled: false,
        updatedBy: 'operator',
        reason: 'operator http test'
      })
    })
    assert.equal(authGlobalRes.status, 200)
    const authGlobalBody = await authGlobalRes.json() as any
    assert.equal(authGlobalBody.ok, true)
    assert.equal(authGlobalBody.global.opencode.enabled, false)

    // 5. Authorized POST with x-codorq-operator header succeeds for workspace scope
    const authWsRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codorq-operator': 'true'
      },
      body: JSON.stringify({
        scope: 'workspace',
        workspaceId: wsId,
        family: 'claude',
        mode: 'disabled',
        reason: 'operator header http test'
      })
    })
    assert.equal(authWsRes.status, 200)
    const authWsBody = await authWsRes.json() as any
    assert.equal(authWsBody.ok, true)
    assert.equal(authWsBody.workspace.claude.mode, 'disabled')
    assert.equal(authWsBody.effective.claude.effective, false)

    // 6. Authorized POST with operator header and lead actor succeeds with audit metadata
    const authLeadRes = await fetch(`${base}/api/agent-family-policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-operator-authority': 'true'
      },
      body: JSON.stringify({
        scope: 'workspace',
        workspaceId: wsId,
        family: 'opencode',
        mode: 'enabled',
        actorAgentId: lead.id,
        reason: 'lead authorized http test'
      })
    })
    assert.equal(authLeadRes.status, 200)
    const authLeadBody = await authLeadRes.json() as any
    assert.equal(authLeadBody.ok, true)
    assert.equal(authLeadBody.workspace.opencode.mode, 'enabled')
    assert.equal(authLeadBody.workspace.opencode.updatedBy, lead.displayName)
  } finally {
    await runtime.close()
    await db.close()
  }
})

test('postgresql persistence: global policy in schema_meta and workspace override in metadata_json (AC1, AC7, test plan item 4)', async (t: TestContext) => {
  const probe = new pg.Pool({ host: 'localhost', port: 5432, database: 'codorq-test', ssl: false, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return
    }
    throw error
  } finally {
    await probe.end()
  }

  const db = await createTestMemoryDb({
    dbEngine: 'postgres',
    postgres: { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
  })
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: true,
    agentHeartbeatTtlMs: 60_000,
    semantic,
    policy: 'default',
    sensitivity: 'private',
    tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })
  const pool = db.getAdapter().requirePostgres()
  const wsId = 'ws-pg-policy-test'

  try {
    // 1. Initial unconfigured state returns default global policy (all execution families enabled) (AC7)
    const initialGlobal = await service.getGlobalAgentFamilyPolicyAsync()
    assert.equal(initialGlobal.codex.enabled, true)
    assert.equal(initialGlobal.claude.enabled, true)
    assert.equal(initialGlobal.antigravity.enabled, true)
    assert.equal(initialGlobal.opencode.enabled, true)

    // 2. Set global policy via service and verify insertion into postgres schema_meta (AC1)
    const updatedGlobal = await service.setGlobalAgentFamilyPolicyAsync({
      family: 'claude',
      enabled: false,
      reason: 'postgres global maintenance',
      updatedBy: 'operator'
    })
    assert.equal(updatedGlobal.claude.enabled, false)
    assert.equal(updatedGlobal.claude.reason, 'postgres global maintenance')

    // Verify row directly in PostgreSQL schema_meta table
    const metaRow = await pool.query(`SELECT value FROM schema_meta WHERE key = 'agent_family_policy:global'`)
    assert.equal(metaRow.rows.length, 1)
    const parsedMeta = JSON.parse(metaRow.rows[0].value)
    assert.equal(parsedMeta.claude.enabled, false)
    assert.equal(parsedMeta.claude.reason, 'postgres global maintenance')
    assert.equal(parsedMeta.codex.enabled, true)

    // 3. Test ON CONFLICT update in postgres schema_meta
    const secondGlobal = await service.setGlobalAgentFamilyPolicyAsync({
      family: 'opencode',
      enabled: false,
      reason: 'postgres cost control',
      updatedBy: 'operator'
    })
    assert.equal(secondGlobal.opencode.enabled, false)
    assert.equal(secondGlobal.claude.enabled, false)

    const metaRow2 = await pool.query(`SELECT value FROM schema_meta WHERE key = 'agent_family_policy:global'`)
    assert.equal(metaRow2.rows.length, 1)
    const parsedMeta2 = JSON.parse(metaRow2.rows[0].value)
    assert.equal(parsedMeta2.opencode.enabled, false)
    assert.equal(parsedMeta2.claude.enabled, false)

    // 4. Per-workspace override persistence in postgres workspaces.metadata_json
    await service.upsertWorkspaceAsync({ id: wsId, title: 'PG Policy WS', paths: ['/tmp/ws-pg-policy'] })
    const initialWsPolicy = await service.getWorkspaceAgentFamilyPolicyAsync(wsId)
    assert.equal(initialWsPolicy.claude.mode, 'inherit')

    const setWsResult = await service.setWorkspaceAgentFamilyPolicyAsync({
      workspaceId: wsId,
      family: 'antigravity',
      mode: 'disabled',
      reason: 'postgres workspace disable',
      updatedBy: 'operator'
    })
    assert.equal(setWsResult.workspacePolicy.antigravity.mode, 'disabled')
    assert.equal(setWsResult.effectivePolicy.antigravity.effective, false)
    assert.equal(setWsResult.effectivePolicy.antigravity.source, 'workspace')

    // Verify row directly in PostgreSQL workspaces table
    const wsRow = await pool.query(`SELECT metadata_json FROM workspaces WHERE id = $1`, [wsId])
    assert.equal(wsRow.rows.length, 1)
    const wsMetadata = JSON.parse(wsRow.rows[0].metadata_json)
    assert.equal(wsMetadata.agentFamilyPolicy.antigravity.mode, 'disabled')
    assert.equal(wsMetadata.agentFamilyPolicy.antigravity.reason, 'postgres workspace disable')

    // 5. Global disable precedence in effective policy calculation on postgres (AC2)
    const effectivePolicy = await service.getEffectiveAgentFamilyPolicyAsync(wsId)
    assert.equal(effectivePolicy.claude.effective, false)
    assert.equal(effectivePolicy.claude.source, 'global')
    assert.equal(effectivePolicy.antigravity.effective, false)
    assert.equal(effectivePolicy.antigravity.source, 'workspace')
    assert.equal(effectivePolicy.codex.effective, true)
    assert.equal(effectivePolicy.codex.source, 'global')
  } finally {
    // Clean up test rows
    await pool.query(`DELETE FROM schema_meta WHERE key = 'agent_family_policy:global'`).catch(() => {})
    await pool.query(`DELETE FROM workspaces WHERE id = $1`, [wsId]).catch(() => {})
    await service.close()
    await db.close()
  }
})
