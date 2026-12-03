import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readWorkflowState } from '../src/shared-workflow-state.js'
import { OTHER_WORKFLOW_PANE, withSummaryWorkflowRuntime } from './support/summary-workflow-harness.js'

type Harness = Parameters<Parameters<typeof withSummaryWorkflowRuntime>[0]>[0]
const workflowTools = ['summary_workflow_start', 'summary_workflow_approve', 'summary_workflow_release'] as const

async function fixtureWorkspace(h: Harness, id: string, title: string) {
  const current = await h.service.getWorkspaceByIdAsync(h.workspaceId)
  assert.ok(current?.paths[0], 'the harness owns an isolated temporary workspace root')
  return h.service.upsertWorkspaceAsync({ id, title, paths: [join(current.paths[0], id)] })
}

async function summary(h: Harness) {
  return h.service.createTaskAsync({
    listId: `work::workspace-${h.workspaceId}`, title: 'Protected workflow summary', status: 'draft',
    priority: 0, complexity: 5, ownerAgent: 'claude', releaseExecution: 'hold',
    metadata: {
      workspaceId: h.workspaceId, summaryTask: true, isSummaryTask: true, requiredRoles: ['lead'],
      unrelated: { retain: ['nested', 'value'] }, routing: { assignedAgentId: h.leadId }
    }
  })
}

async function ok(h: Harness, transport: string, name: string, args: Record<string, unknown>) {
  const result = await h.tool(transport, name, args)
  assert.equal(result.isError, false, result.text)
  assert.notEqual(result.payload.ok, false, result.text)
  return result.payload
}

async function prepare(h: Harness, tool: typeof workflowTools[number], taskId: string) {
  if (tool !== 'summary_workflow_start') await ok(h, h.leadTransport, 'summary_workflow_start', { summaryTaskId: taskId })
  if (tool === 'summary_workflow_release') await ok(h, h.leadTransport, 'summary_workflow_approve', { summaryTaskId: taskId })
}

async function snapshot(h: Harness, taskId: string) {
  return {
    task: await h.service.getTaskByIdAsync(taskId),
    workflow: await h.service.getSummaryWorkflowStateAsync(taskId)
  }
}

async function boundPeer(h: Harness, roles: ('lead' | 'dev')[] = ['dev'], workspaceId = h.workspaceId) {
  const sessionId = `workflow-peer-${workspaceId}`
  const peer = await h.service.registerAgentInstance({ workspaceId, family: 'claude', roles, model: 'claude-opus-5-5', sessionId })
  await h.service.startRuntimeSessionAsync({ workspaceId, agentId: peer.id, sessionId, primaryPaneId: OTHER_WORKFLOW_PANE, tmuxSessionName: 'tns-workflow-auth', primaryWindowIndex: 1 })
  const transport = await h.adopt(peer.id, sessionId, OTHER_WORKFLOW_PANE, workspaceId)
  return { peer, transport }
}

for (const priorLead of [false, true]) {
  test(`verified current lead preserves an override authored by ${priorLead ? 'a prior lead' : 'itself'} across start, approve and release`, async () => {
    await withSummaryWorkflowRuntime(async h => {
      const task = await summary(h)
      const override = { agentId: h.leadId, authorizedBy: h.leadId, reason: 'Original bounded mechanical work' }
      await ok(h, h.leadTransport, 'task_update', { taskId: task.id, metadata: { capabilityFloorOverride: override } })
      let transport = h.leadTransport
      let actorId = h.leadId
      if (priorLead) {
        const successor = await boundPeer(h, ['lead'])
        await h.service.setWorkspaceLeadAsync({ workspaceId: h.workspaceId, agentId: successor.peer.id, actorAgentId: 'operator' })
        transport = successor.transport
        actorId = successor.peer.id
        assert.notEqual(actorId, override.authorizedBy)
      }
      const before = await h.service.getTaskByIdAsync(task.id)
      for (const name of workflowTools) {
        const result = await ok(h, transport, name, { summaryTaskId: task.id, actor: 'human', actorAgentId: actorId })
        const after = await h.service.getTaskByIdAsync(task.id)
        const workflow = await h.service.getSummaryWorkflowStateAsync(task.id)
        assert.deepEqual(after?.metadata?.capabilityFloorOverride, override)
        assert.deepEqual(after?.metadata?.unrelated, before?.metadata?.unrelated)
        assert.deepEqual(after?.metadata?.routing, before?.metadata?.routing)
        assert.equal(after?.ownerAgent, before?.ownerAgent)
        assert.equal(after?.listId, before?.listId)
        assert.equal(after?.metadata?.namespace, 'work')
        assert.equal(after?.releaseExecution, 'hold')
        assert.equal(after?.priority, before?.priority)
        assert.equal(after?.complexity, before?.complexity)
        assert.equal(after?.metadata?.workspaceId, h.workspaceId)
        assert.deepEqual(readWorkflowState(after?.metadata), readWorkflowState(workflow as unknown as Record<string, unknown>))
        assert.equal(result.workflow.workspaceId, h.workspaceId)
        if (name === 'summary_workflow_approve') {
          // Audit fields belong to the durable workflow; the task metadata contract archives them.
          assert.equal(workflow?.metadata?.approvedBy, actorId)
          assert.equal(workflow?.planStatus, 'approved')
          assert.equal(workflow?.executionReady, false)
        }
        if (name === 'summary_workflow_release') {
          assert.equal(workflow?.metadata?.releasedBy, actorId)
          assert.equal(workflow?.phase, 'execution')
          assert.equal(workflow?.executionReady, true)
        }
      }
    })
  })
}

for (const name of workflowTools) {
  for (const caller of ['unbound', 'spoofed actor', 'nonlead', 'lead role without lock', 'foreign lead', 'revoked'] as const) {
    test(`${name} refuses ${caller} before changing task or workflow`, async () => {
      await withSummaryWorkflowRuntime(async h => {
        const task = await summary(h)
        await prepare(h, name, task.id)
        let transport = h.leadTransport
        let currentTransport = h.leadTransport
        const args: Record<string, unknown> = { summaryTaskId: task.id, actor: 'human' }
        if (caller === 'unbound') {
          transport = await h.openTransport()
          args.actorAgentId = h.leadId
        } else if (caller === 'spoofed actor') {
          args.actorAgentId = 'operator'
        } else if (caller === 'revoked') {
          const replacement = await h.adopt(h.leadId, h.leadSessionId)
          currentTransport = replacement
          assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(h.leadSessionId), replacement)
        } else {
          const workspaceId = caller === 'foreign lead' ? 'ws-foreign-workflow' : h.workspaceId
          if (workspaceId !== h.workspaceId) await fixtureWorkspace(h, workspaceId, 'Foreign fixture')
          const { peer, transport: peerTransport } = await boundPeer(h, caller === 'nonlead' ? ['dev'] : ['lead'], workspaceId)
          if (caller === 'foreign lead') await h.service.setWorkspaceLeadAsync({ workspaceId, agentId: peer.id, actorAgentId: 'operator' })
          if (caller === 'lead role without lock') {
            assert.ok(peer.roles.includes('lead'))
            assert.notEqual((await h.service.getWorkspaceByIdAsync(h.workspaceId))?.leadAgentId, peer.id)
          }
          transport = peerTransport
          args.actorAgentId = peer.id
        }
        const before = await snapshot(h, task.id)
        // This is the revoked transport's first call after replacement; no warm-up refusal.
        const denied = await h.tool(transport, name, args)
        assert.equal(denied.isError, true, denied.text)
        assert.match(denied.text, /verified current.*lead|scope_denied|scope denied/i)
        assert.deepEqual(await snapshot(h, task.id), before)
        // The actual current lead still has a usable path after each refused caller.
        await ok(h, currentTransport, name, { summaryTaskId: task.id })
      })
    })
  }

  test(`${name} refuses scope moves and hidden protected writes`, async () => {
    await withSummaryWorkflowRuntime(async h => {
      const task = await summary(h)
      await prepare(h, name, task.id)
      await fixtureWorkspace(h, 'ws-move-workflow', 'Move target')
      const before = await snapshot(h, task.id)
      for (const extra of [
        { workspaceId: 'ws-move-workflow' },
        { metadata: { capabilityFloorOverride: { agentId: h.leadId, authorizedBy: 'operator', reason: 'Hidden write' } } },
        { verifiedOperator: true }
      ]) {
        const denied = await h.tool(h.leadTransport, name, { summaryTaskId: task.id, ...extra })
        assert.equal(denied.isError, true, denied.text)
        assert.match(denied.text, /workspaceId|unsupported argument/)
        assert.deepEqual(await snapshot(h, task.id), before)
      }
    })
  })
}

test('actual override writes and protected floor reductions still require verified authority', async () => {
  await withSummaryWorkflowRuntime(async h => {
    const task = await summary(h)
    const override = { agentId: h.leadId, authorizedBy: h.leadId, reason: 'Authorized original' }
    await ok(h, h.leadTransport, 'task_update', { taskId: task.id, metadata: { capabilityFloorOverride: override } })
    const { transport } = await boundPeer(h)
    for (const caller of [transport, await h.openTransport()]) {
      for (const extra of [
        { metadata: { capabilityFloorOverride: { ...override, reason: 'Unauthorized change' } } },
        { complexity: 1 }
      ]) {
        for (const claim of [{}, { actorAgentId: h.leadId, agent: 'human' }]) {
          const before = await snapshot(h, task.id)
          const denied = await h.tool(caller, 'task_update', { taskId: task.id, ...claim, ...extra })
          assert.equal(denied.isError, true, denied.text)
          assert.match(denied.text, /capabilityFloorOverride|capability floor|actor|identity|scope/i)
          assert.deepEqual(await snapshot(h, task.id), before)
        }
      }
    }
    // An actual authorized protected write remains possible through its dedicated task path.
    await ok(h, h.leadTransport, 'task_update', { taskId: task.id, metadata: { capabilityFloorOverride: { ...override, reason: 'Authorized change' } } })
    const after = await h.service.getTaskByIdAsync(task.id)
    assert.deepEqual(after?.metadata?.capabilityFloorOverride, { ...override, reason: 'Authorized change' })
  })
})
