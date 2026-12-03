import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import {
  startMcpHttpServer,
  MCP_SESSION_RECOVERY_SEQUENCE
} from '../src/mcp/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { metadataView } from './support/task-metadata.js'
import { withSummaryWorkflowRuntime } from './support/summary-workflow-harness.js'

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

async function withRuntime<T>(fn: (base: string, service: MemoryService) => Promise<T>): Promise<T> {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-recovery-'))
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')

  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir, longTermMemoryPath },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    return await fn(base, service)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('POST with unknown Mcp-Session-Id restores the session after runtime restart', async () => {
  await withRuntime(async (base) => {
    const response = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'stale-session-id-that-does-not-exist'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {}
      })
    })

    assert.equal(response.status, 200)
    const text = await response.text()
    const line = text.split('\n').find((entry) => entry.startsWith('data: '))
    assert.ok(line, text)
    const body = JSON.parse(line.slice('data: '.length)) as {
      result?: { tools?: unknown[] }
      error?: unknown
    }
    assert.equal(body.error, undefined)
    assert.ok(Array.isArray(body.result?.tools))
  })
})

test('POST without session and without initialize returns 200 with server info (softened probe)', async () => {
  await withRuntime(async (base) => {
    const response = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {}
      })
    })

    assert.equal(response.status, 200)
    const body = await response.json() as {
      result?: { status?: string }
    }
    assert.equal(body.result?.status, 'ready_for_initialize')
  })
})

test('GET without Mcp-Session-Id returns 200 with server info (softened probe)', async () => {
  await withRuntime(async (base) => {
    const response = await fetch(base, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream'
      }
    })

    assert.equal(response.status, 200)
    const body = await response.json() as {
      status?: string
    }
    assert.equal(body.status, 'running')
  })
})

test('successful initialize is not affected by recovery error path', async () => {
  await withRuntime(async (base) => {
    const response = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      })
    })

    assert.equal(response.status, 200)
    assert.ok(response.headers.get('mcp-session-id'))
  })
})

test('session_start binds the MCP session so lead claims audit the calling agent', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const init = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      })
    })
    assert.equal(init.status, 200)
    const mcpSessionId = init.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    // A live agent is reachable only from a transport it bound (eb7980dc); registering over this
    // transport is the hookless path, and session_start then moves it to a fresh runtime session.
    await mcpCall(base, mcpSessionId, 1, 'agent_register', {
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'bootstrap-session'
    })
    const [agent] = await service.listActiveAgentInstancesAsync('ws1')
    assert.ok(agent, 'agent_register created the agent')

    await mcpCall(base, mcpSessionId, 2, 'session_start', {
      workspaceId: 'ws1',
      agentId: agent.id,
      projectPath: '/tmp/ws1',
      title: 'test session'
    })
    const updatedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    assert.ok(updatedAgent?.sessionId, 'Agent should have a session ID')
    assert.notEqual(updatedAgent?.sessionId, mcpSessionId, 'Runtime session ID should not be transport ID')
    const runtimeSession = await service.getRuntimeSessionByIdAsync(updatedAgent!.sessionId!)
    assert.equal(runtimeSession?.agentId, agent.id)

    await mcpCall(base, mcpSessionId, 3, 'workspace_claim_lead', {
      workspaceId: 'ws1',
      agentId: agent.id,
      operatorOverride: true
    })

    const [transition] = service.listLeadTransitions('ws1', 1)
    assert.equal(transition.trigger, 'manual')
    assert.equal(transition.actorAgentId, agent.id)
  })
})

test('agent_register without explicit sessionId does not bind to MCP transport session (finding 4c3b96b8)', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const init = await initializeMcp(base)
    assert.equal(init.status, 200)
    const mcpSessionId = init.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    await mcpCall(base, mcpSessionId, 2, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev', 'reviewer', 'qa']
    })

    // The MCP transport sessionId must not be silently injected into the persistent
    // agent record — that injection defeats displayName-based identity continuity
    // across MCP reconnects.
    const boundByTransport = await service.listActiveAgentInstancesBySessionAsync('ws1', mcpSessionId)
    assert.equal(boundByTransport.length, 0, 'agent_register must not bind agent.sessionId to MCP transport id')

    // Agent is registered with an independent runtime session generated by the server; the MCP
    // transport id is only bound to that runtime session, never written into the agent record.
    // @ts-ignore - private db access for verification
    const claudeRows = service['db'].prepare(
      "SELECT id, session_id as sessionId, status FROM agent_instances WHERE workspace_id = ? AND family = 'claude' AND status = 'active'"
    ).all('ws1') as Array<{ id: string; sessionId: string | null; status: string }>
    assert.equal(claudeRows.length, 1, 'agent_register must still create exactly one active agent instance')
    const claudeAgent = claudeRows[0]
    assert.ok(claudeAgent.sessionId, 'agent_register without a caller sessionId must create a runtime session for the agent')
    assert.notEqual(claudeAgent.sessionId, mcpSessionId, 'the generated runtime session must be distinct from the MCP transport session')

    // A later session_start with the agent id must still not yield the transport id.
    await mcpCall(base, mcpSessionId, 3, 'session_start', {
      workspaceId: 'ws1',
      agentId: claudeAgent.id,
      projectPath: '/tmp/ws1',
      title: 'same mcp session'
    })

    const agentActual = await service.getAgentInstanceByIdAsync(claudeAgent.id)
    assert.ok(agentActual?.sessionId, 'Agent should now have a session ID')
    assert.notEqual(agentActual?.sessionId, mcpSessionId, 'Session ID should not be transport ID')

    const afterSessionStart = await service.listActiveAgentInstancesBySessionAsync('ws1', agentActual!.sessionId!)
    assert.deepEqual(afterSessionStart.map((entry) => entry.id), [claudeAgent.id])
  })
})

// Finding 4c3b96b8 once asserted that a second transport reclaims the lapsed id. An unrelated fresh
// transport cannot be told apart from the owner reconnecting, so since task f97337d3 it registers a
// fresh agent and the lapsed identity is left untouched.
test('agent_register from a second MCP transport does not reclaim a lapsed sessionless identity (task f97337d3)', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const init1 = await initializeMcp(base)
    assert.equal(init1.status, 200)
    const mcpSession1 = init1.headers.get('mcp-session-id')
    assert.ok(mcpSession1)

    await mcpCall(base, mcpSession1, 2, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    // @ts-ignore - private db access for verification
    const firstRows = service['db'].prepare(
      "SELECT id FROM agent_instances WHERE workspace_id = ? AND family = 'claude'"
    ).all('ws1') as Array<{ id: string }>
    assert.equal(firstRows.length, 1, 'first agent_register should produce one claude agent')
    const firstAgent = firstRows[0]

    // Simulate the agent expiring between MCP reconnects (reaper sweeps it).
    // @ts-ignore - private db access for test setup
    service['db'].prepare("UPDATE agent_instances SET status = 'expired', session_id = NULL WHERE id = ?").run(firstAgent.id)

    // New MCP transport session (different mcp-session-id).
    const init2 = await initializeMcp(base)
    assert.equal(init2.status, 200)
    const mcpSession2 = init2.headers.get('mcp-session-id')
    assert.ok(mcpSession2)
    assert.notEqual(mcpSession2, mcpSession1, 'precondition: second initialize must yield a different transport session')

    await mcpCall(base, mcpSession2, 2, 'agent_register', {
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    // @ts-ignore - private db access for verification
    const secondRows = service['db'].prepare(
      "SELECT id, status FROM agent_instances WHERE workspace_id = ? AND family = 'claude'"
    ).all('ws1') as Array<{ id: string; status: string }>
    assert.equal(secondRows.length, 2, 'second agent_register must mint a fresh agent')
    assert.equal(secondRows.find((row) => row.id === firstAgent.id)?.status, 'expired', 'the lapsed identity must stay untouched')
    assert.equal(secondRows.find((row) => row.id !== firstAgent.id)?.status, 'active')
  })
})

test('task_create preserves complexity from MCP input', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    const init = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      })
    })
    assert.equal(init.status, 200)
    const mcpSessionId = init.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    await mcpCall(base, mcpSessionId, 2, 'task_create', {
      workspaceId: 'ws1',
      title: 'Complexity preservation',
      priority: 3,
      complexity: 2,
      metadata: {
        workspaceId: 'ws1',
        acceptanceCriteria: ['complexity is preserved'],
        testPlan: ['read task detail']
      }
    })

    const graph = await service.getTaskGraphAsync('work::workspace-ws1')
    const task = graph.tasks.find((entry) => entry.title === 'Complexity preservation')
    assert.ok(task)
    assert.equal(task.priority, 3)
    assert.equal(task.complexity, 2)
  })
})

test('task_update preserves complexity from MCP input', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const created = await service.createTaskAsync({
      listId: 'work::workspace-ws1',
      title: 'Complexity update',
      priority: 3,
      complexity: 1,
      metadata: { workspaceId: 'ws1' }
    })

    const init = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      })
    })
    assert.equal(init.status, 200)
    const mcpSessionId = init.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    await mcpCall(base, mcpSessionId, 2, 'task_update', {
      taskId: created.id,
      complexity: 2
    })

    const graph = await service.getTaskGraphAsync('work::workspace-ws1')
    const task = graph.tasks.find((entry) => entry.id === created.id)
    assert.ok(task)
    assert.equal(task.priority, 3)
    assert.equal(task.complexity, 2)
  })
})

test('summary_task_brief_update points MCP leads at summary_workflow_start when workflow state is missing', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    // A summary in a workspace list is scoped on creation, which syncs its workflow row. Only a
    // summary whose list names no workspace is created without one.
    const summary = await service.createTaskAsync({
      listId: 'work::unscoped-summaries',
      title: 'Summary without workflow row',
      status: 'draft',
      metadata: {
        isSummaryTask: true,
        summaryTask: true,
        requiredRoles: ['lead']
      }
    })

    void base
    await assert.rejects(
      () => service.updateSummaryTaskBriefAsync({
        summaryTaskId: summary.id,
        livingBrief: 'brief'
      }),
      /summary_workflow_start/
    )
  })
})

test('MCP-only summary workflow can start, update brief, approve, release, and create child tasks', async () => {
  await withSummaryWorkflowRuntime(async ({ base, service, leadTransport }) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const summary = await service.createTaskAsync({
      listId: 'work::workspace-ws1',
      title: 'MCP delivery summary',
      status: 'draft',
      metadata: {
        workspaceId: 'ws1',
        isSummaryTask: true,
        summaryTask: true,
        requiredRoles: ['lead']
      }
    })
    const dev = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'codex',
      roles: ['dev'],
      sessionId: 'dev-session'
    })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws1', agentId: dev.id, sessionId: 'dev-session' })

    const mcpSessionId = leadTransport
    await mcpCall(base, mcpSessionId, 2, 'summary_workflow_start', {
      summaryTaskId: summary.id,
      workspaceId: 'ws1',
      workflow: 'delivery',
      starterTitle: 'MCP delivery summary',
      starterSpec: 'Plan from terminal lead',
      starterRoster: [{ family: 'claude', role: 'frontend_dev', label: 'worker' }]
    })

    await mcpCall(base, mcpSessionId, 3, 'summary_task_brief_update', {
      summaryTaskId: summary.id,
      livingBrief: 'Living brief from MCP lead'
    })

    await mcpCall(base, mcpSessionId, 4, 'summary_workflow_approve', {
      summaryTaskId: summary.id,
      actor: 'lead'
    })

    const executableChild = await service.createTaskAsync({
      listId: 'work::workspace-ws1',
      title: 'Executable child',
      status: 'draft',
      metadata: {
        workspaceId: 'ws1',
        parentTaskId: summary.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['child is executable'],
        testPlan: ['inspect task graph']
      }
    })
    const dependency = await service.createTaskAsync({
      listId: 'work::workspace-ws1',
      title: 'Dependency still running',
      status: 'draft',
      metadata: {
        workspaceId: 'ws1',
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['finish dependency first'],
        testPlan: ['dependency is still open']
      }
    })
    const blockedChild = await service.createTaskAsync({
      listId: 'work::workspace-ws1',
      title: 'Dependency-blocked child',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        parentTaskId: summary.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['wait for dependency'],
        testPlan: ['dependency block is respected']
      }
    })
    await service.addTaskDependencyAsync({
      taskId: blockedChild.id,
      dependsOnTaskId: dependency.id
    })

    const preReleaseWork = await service.workspaceMyWork('ws1', dev.id, 20, { detail: 'full' })
    assert.equal(preReleaseWork.ok, true)
    const preReleaseChild = await service.getTaskByIdAsync(executableChild.id)
    assert.equal(preReleaseChild?.status, 'draft')
    assert.equal(metadataView(preReleaseChild).backlogDecision?.reasonCode, 'awaiting_workflow_gate')

    await mcpCall(base, mcpSessionId, 5, 'summary_workflow_release', {
      summaryTaskId: summary.id,
      actor: 'lead'
    })

    const workflow = await service.getSummaryWorkflowStateAsync(summary.id)
    assert.equal(workflow?.workflow, 'delivery')
    assert.equal(workflow?.phase, 'execution')
    assert.equal(workflow?.planStatus, 'approved')
    assert.equal(workflow?.executionReady, true)
    assert.equal(workflow?.livingBrief, 'Living brief from MCP lead')

    const graph = await service.getTaskGraphAsync('work::workspace-ws1')
    const child = graph.tasks.find((entry) => entry.title === 'Executable child')
    assert.ok(child)
    assert.equal(child.status, 'ready')
    assert.equal(metadataView(child).backlogDecision?.reasonCode, 'workflow_gate_released')
    assert.equal(child.metadata?.parentTaskId, summary.id)
    const stillBlocked = graph.tasks.find((entry) => entry.id === blockedChild.id)
    assert.ok(stillBlocked)
    assert.equal(stillBlocked.status, 'blocked')
    assert.deepEqual(stillBlocked.blockedBy, [dependency.id])
  })
})

function initializeMcp(base: string): Promise<Response> {
  return fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' }
      }
    })
  })
}

async function mcpCall(
  base: string,
  mcpSessionId: string,
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // Under full-suite load the work between two calls can outlast the server's 5s
      // keep-alive idle timeout; a POST on the socket it just closed fails with 'fetch failed'.
      'connection': 'close',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': mcpSessionId
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  const line = text.split('\n').find((entry) => entry.startsWith('data: '))
  assert.ok(line, text)
  const payload = JSON.parse(line.slice('data: '.length)) as {
    result?: { isError?: boolean }
    error?: unknown
  }
  assert.equal(payload.error, undefined)
  assert.notEqual(payload.result?.isError, true)
  return payload.result
}

test('transport-dead agents surface in leadView', async () => {
  await withRuntime(async (base, service) => {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })

    // Register a lead
    const lead = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'lead-session'
    })
    service.startRuntimeSession({
      workspaceId: 'ws1',
      agentId: lead.id,
      sessionId: 'lead-session'
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: 'ws1',
      agentId: lead.id,
      actorAgentId: lead.id,
      trigger: 'manual',
      operatorOverride: true
    })

    // Register a worker with a session that will be "unknown" to the new server
    const worker = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'dead-session'
    })
    service.startRuntimeSession({
      workspaceId: 'ws1',
      agentId: worker.id,
      sessionId: 'dead-session'
    })

    // Assign a task to the worker
    const task = service.createTask({
      listId: 'work::workspace-ws1',
      title: 'Work task',
      status: 'ready',
      metadata: {
        workspaceId: 'ws1',
        assignedAgentId: worker.id,
        acceptanceCriteria: ['done'],
        testPlan: ['test']
      }
    })

    const init = await initializeMcp(base)
    const mcpSessionId = init.headers.get('mcp-session-id')!
    await service.bindMcpTransportSessionAsync({
      transportSessionId: mcpSessionId,
      runtimeSessionId: 'lead-session'
    })

    // A stale transport session can be restored by the HTTP layer; durable
    // transport-dead state is produced by the runtime liveness/watchdog path,
    // not by a restored MCP transport request.
    const response = await fetch(base, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'dead-session'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    })
    assert.equal(response.status, 200)

    await service.markAgentTransportDeadAsync('dead-session')

    // Call workspace_my_work as the transport-bound lead.
    // 'dead-session' is NOT in the current server's memory Map.
    const rawResult = await mcpCall(base, mcpSessionId, 2, 'workspace_my_work', {
      workspaceId: 'ws1',
      agentId: lead.id,
      detail: 'full'
    }) as any
    const resultWrapper = JSON.parse(rawResult.content[0].text)
    const result = resultWrapper.kind === 'inline' ? resultWrapper.data : resultWrapper

    assert.ok(result.leadView, 'leadView should be present')
    assert.ok(result.leadView.transportDeadAgents.length >= 1, 'should find transport-dead agents')
    const deadWorker = result.leadView.transportDeadAgents.find((a: any) => a.id === worker.id)
    assert.ok(deadWorker, 'worker should be in transportDeadAgents')
    assert.equal(deadWorker.assignmentCount, 0, 'ready pin should be repaired before leadView counts assignments')

    // Verify ready pin repair leaves the task role-pullable instead of stale-assigned.
    assert.ok(result.leadView.unrouted.some((task: any) => task.title === 'Work task'), 'repaired task should be visible as unrouted')
    const repairedTask = service['getTaskById'](task.id)
    assert.equal(repairedTask?.metadata?.assignedAgentId, undefined)
    assert.equal(metadataView(repairedTask).dispatchDecision?.previousAssignedAgentId, worker.id)

    // Verify durable signal in DB
    const agent = await service.getAgentInstanceByIdAsync(worker.id)
    assert.equal(agent?.status, 'transport_dead')
  })
})

test('session_start without explicit sessionId does not substitute transport id', async () => {
  await withRuntime(async (base, service) => {
    const wsId = 'ws-sess-1'
    await service.upsertWorkspaceAsync({ id: wsId, name: 'sess-test', title: 'Sess Test', paths: ['/tmp/foo'] })
    const agent = await service.registerAgentInstance({ family: 'claude', workspaceId: wsId, roles: ['dev'] })

    const init = await initializeMcp(base)
    assert.equal(init.status, 200)
    const mcpSessionId = init.headers.get('mcp-session-id')!
    assert.ok(mcpSessionId)

    // Explicit runtime session binding
    await mcpCall(base, mcpSessionId, 2, 'session_start', {
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-explicit',
      pid: 9999
    })

    let a = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(a?.sessionId, 'sess-explicit')
    assert.equal(a?.metadata?.sessionPid, 9999)

    // Subsequent session_start on same transport without explicit sessionId
    await mcpCall(base, mcpSessionId, 3, 'session_start', {
      workspaceId: wsId,
      agentId: agent.id
    })

    a = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(a?.sessionId, 'sess-explicit', 'Should retain explicit canonical session id, not transport id')
    assert.equal(a?.metadata?.sessionPid, 9999, 'Should retain pid')
  })
})
