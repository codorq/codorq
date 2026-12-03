process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { PANE, OTHER_PANE, withHarness, mint, openTransport, callTool, mcpCall } from './support/identity-adopt-harness.js'
import type { Harness } from './support/identity-adopt-harness.js'

// Task 6c3cc4d9, milestone 2: workspace_claim_lead, workspace_clear_lead,
// summary_workflow_approve and summary_workflow_release resolve their actor from the
// verified transport occupant on both SQLite and PostgreSQL.

async function rawTool(base: string, transportId: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const response = await mcpCall(base, transportId, 7, 'tools/call', { name, arguments: args })
  return { isError: response.json.result.isError === true, text: String(response.json.result.content[0].text) }
}

function armRevalidationFault(h: Harness): { fired: () => number; restore: () => void } {
  const key = 'getMcpTransportSessionIdForRuntimeSessionAsync'
  const service = h.service as any
  assert.equal(Object.prototype.hasOwnProperty.call(service, key), false)
  const original = service[key].bind(service)
  let fired = 0
  service[key] = async (...args: unknown[]) => {
    if (fired === 0) {
      fired++
      throw new Error('injected binding lookup failure')
    }
    return original(...args)
  }
  return { fired: () => fired, restore: () => { delete service[key] } }
}

async function boundAgent(
  h: Harness,
  session: string,
  roles: Array<'dev' | 'lead'>,
  opts: { transportId?: string; workspaceId?: string; claimLeadIfMissing?: boolean; pane?: string } = {}
): Promise<{ agentId: string; transport: string }> {
  const workspaceId = opts.workspaceId ?? h.workspaceId
  const pane = opts.pane ?? PANE
  const transport = opts.transportId ?? await openTransport(h.base)
  const agent = await h.service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles,
    sessionId: session,
    claimLeadIfMissing: opts.claimLeadIfMissing ?? false
  })
  await h.service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agent.id,
    sessionId: session,
    primaryPaneId: pane,
    tmuxSessionName: 'tns-adopt',
    primaryWindowIndex: 1
  })
  const adopted = await callTool(h.base, transport, 'identity_adopt', {
    workspaceId,
    agentId: agent.id,
    proof: ((await mint(h, agent.id, pane, session)) as any).proof
  })
  assert.equal(adopted.ok, true, JSON.stringify(adopted))
  return { agentId: agent.id, transport }
}

async function leadSnapshot(h: Harness) {
  const ws = await h.service.getWorkspaceByIdAsync(h.workspaceId)
  return JSON.stringify({ leadAgentId: ws?.leadAgentId ?? null, leadState: ws?.leadState ?? null })
}

async function summarySnapshot(h: Harness, taskId: string) {
  const wf = await h.service.getSummaryWorkflowStateAsync(taskId)
  return JSON.stringify(wf ?? null)
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: workspace_claim_lead and workspace_clear_lead enforce verified transport occupant`, async () => {
    await withHarness(async (h) => {
      const a = await openTransport(h.base)
      const lead = await boundAgent(h, a, ['lead'], { transportId: a, pane: PANE })
      const otherId = (await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: `other-claim-${dbEngine}` })).id

      const foreignWs = 'ws-foreign-claim'
      const baseWs = await h.service.getWorkspaceByIdAsync(h.workspaceId)
      const foreignPath = join(baseWs!.paths[0], foreignWs)
      await h.service.upsertWorkspaceAsync({ id: foreignWs, title: 'Foreign', paths: [foreignPath] })
      const foreignSession = `foreign-claim-${dbEngine}`
      const foreignAgent = await h.service.registerAgentInstance({ workspaceId: foreignWs, family: 'claude', roles: ['lead'], sessionId: foreignSession })
      const foreignTransport = await openTransport(h.base)
      await h.service.startRuntimeSessionAsync({
        workspaceId: foreignWs,
        agentId: foreignAgent.id,
        sessionId: foreignSession,
        primaryPaneId: OTHER_PANE,
        tmuxSessionName: 'tns-adopt',
        primaryWindowIndex: 1
      })
      await h.service.bindMcpTransportSessionAsync({
        transportSessionId: foreignTransport,
        runtimeSessionId: foreignSession
      })
      const foreign = { agentId: foreignAgent.id, transport: foreignTransport }

      const unbound = await openTransport(h.base)
      for (const args of [
        { workspaceId: h.workspaceId, agentId: lead.agentId },
        { workspaceId: h.workspaceId, agentId: lead.agentId, actorAgentId: lead.agentId }
      ]) {
        const res = await rawTool(h.base, unbound, 'workspace_claim_lead', args)
        assert.equal(res.isError, true)
        assert.match(res.text, /unbound_agent/)
      }
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: null, leadState: 'missing' }))

      // Mismatching claimed actorAgentId is refused.
      const mismatchClaim = await rawTool(h.base, lead.transport, 'workspace_claim_lead', {
        workspaceId: h.workspaceId,
        agentId: lead.agentId,
        actorAgentId: otherId
      })
      assert.equal(mismatchClaim.isError, true)
      assert.match(mismatchClaim.text, /actor_mismatch/)
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: null, leadState: 'missing' }))

      // Foreign-workspace occupant is refused.
      const foreignClaim = await rawTool(h.base, foreign.transport, 'workspace_claim_lead', {
        workspaceId: h.workspaceId,
        agentId: lead.agentId
      })
      assert.equal(foreignClaim.isError, true)
      assert.match(foreignClaim.text, /not a live agent in workspace/)
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: null, leadState: 'missing' }))

      // Revalidation fault refuses without mutating lead state, then same-id bound caller succeeds.
      const faultClaim = armRevalidationFault(h)
      try {
        const faulted = await rawTool(h.base, a, 'workspace_claim_lead', {
          workspaceId: h.workspaceId,
          agentId: lead.agentId,
          actorAgentId: lead.agentId
        })
        assert.equal(faultClaim.fired(), 1)
        assert.equal(faulted.isError, true)
        assert.match(faulted.text, /^transport_binding_revalidation_failed: /)
      } finally {
        faultClaim.restore()
      }
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: null, leadState: 'missing' }))

      // Same-id live positive claim succeeds.
      const claimed = await rawTool(h.base, a, 'workspace_claim_lead', {
        workspaceId: h.workspaceId,
        agentId: lead.agentId,
        actorAgentId: lead.agentId
      })
      assert.equal(claimed.isError, false, claimed.text)
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: lead.agentId, leadState: 'locked' }))

      // Replace transport A with transport B; revoked A (same-id alias) cannot clear or claim.
      const b = await openTransport(h.base)
      assert.equal((await callTool(h.base, b, 'identity_adopt', {
        workspaceId: h.workspaceId,
        agentId: lead.agentId,
        proof: ((await mint(h, lead.agentId, PANE, a)) as any).proof
      })).ok, true)

      for (const attempt of ['first', 'second']) {
        const revokedClear = await rawTool(h.base, a, 'workspace_clear_lead', {
          workspaceId: h.workspaceId,
          actorAgentId: lead.agentId
        })
        assert.equal(revokedClear.isError, true, `${attempt} clear on revoked transport`)
        assert.match(revokedClear.text, /unbound_agent/)
      }
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: lead.agentId, leadState: 'locked' }))

      // Unbound and mismatching clear are refused.
      const unboundClear = await rawTool(h.base, unbound, 'workspace_clear_lead', {
        workspaceId: h.workspaceId,
        actorAgentId: lead.agentId
      })
      assert.equal(unboundClear.isError, true)
      assert.match(unboundClear.text, /unbound_agent/)

      const mismatchClear = await rawTool(h.base, b, 'workspace_clear_lead', {
        workspaceId: h.workspaceId,
        actorAgentId: otherId
      })
      assert.equal(mismatchClear.isError, true)
      assert.match(mismatchClear.text, /actor_mismatch/)
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: lead.agentId, leadState: 'locked' }))

      // Bound replacement B succeeds in clearing lead.
      const cleared = await rawTool(h.base, b, 'workspace_clear_lead', {
        workspaceId: h.workspaceId,
        actorAgentId: lead.agentId
      })
      assert.equal(cleared.isError, false, cleared.text)
      assert.equal(await leadSnapshot(h), JSON.stringify({ leadAgentId: null, leadState: 'missing' }))
    }, { dbEngine })
  })

  test(`${dbEngine}: summary_workflow_approve and summary_workflow_release enforce verified transport occupant`, async () => {
    await withHarness(async (h) => {
      const a = await openTransport(h.base)
      const lead = await boundAgent(h, a, ['lead'], { transportId: a, claimLeadIfMissing: true, pane: PANE })
      const dev = await boundAgent(h, `wf-dev-${dbEngine}`, ['dev'], { pane: OTHER_PANE })
      const unbound = await openTransport(h.base)

      const summary = await h.service.createTaskAsync({
        listId: `work::workspace-${h.workspaceId}`,
        title: 'Milestone 2 workflow summary',
        status: 'draft',
        priority: 0,
        complexity: 5,
        ownerAgent: 'claude',
        releaseExecution: 'hold',
        metadata: { workspaceId: h.workspaceId, summaryTask: true, isSummaryTask: true, requiredRoles: ['lead'] }
      })

      const started = await rawTool(h.base, a, 'summary_workflow_start', { summaryTaskId: summary.id })
      assert.equal(started.isError, false, started.text)

      // Unbound, mismatching, non-lead refused before approve.
      const beforeApprove = await summarySnapshot(h, summary.id)
      for (const [t, args] of [
        [unbound, { summaryTaskId: summary.id, actorAgentId: lead.agentId }],
        [a, { summaryTaskId: summary.id, actorAgentId: dev.agentId }],
        [dev.transport, { summaryTaskId: summary.id }]
      ] as const) {
        const res = await rawTool(h.base, t, 'summary_workflow_approve', args)
        assert.equal(res.isError, true)
        assert.equal(await summarySnapshot(h, summary.id), beforeApprove)
      }

      // Same-id bound lead approves.
      const approved = await rawTool(h.base, a, 'summary_workflow_approve', {
        summaryTaskId: summary.id,
        actorAgentId: lead.agentId
      })
      assert.equal(approved.isError, false, approved.text)

      // Replace A with B; revoked A cannot release, while B succeeds after a revalidation fault recovery.
      const b = await openTransport(h.base)
      assert.equal((await callTool(h.base, b, 'identity_adopt', {
        workspaceId: h.workspaceId,
        agentId: lead.agentId,
        proof: ((await mint(h, lead.agentId, PANE, a)) as any).proof
      })).ok, true)

      const beforeRelease = await summarySnapshot(h, summary.id)
      const revokedRelease = await rawTool(h.base, a, 'summary_workflow_release', {
        summaryTaskId: summary.id,
        actorAgentId: lead.agentId
      })
      assert.equal(revokedRelease.isError, true)
      assert.equal(await summarySnapshot(h, summary.id), beforeRelease)

      const faultRelease = armRevalidationFault(h)
      try {
        const faulted = await rawTool(h.base, b, 'summary_workflow_release', {
          summaryTaskId: summary.id,
          actorAgentId: lead.agentId
        })
        assert.equal(faultRelease.fired(), 1)
        assert.equal(faulted.isError, true)
        assert.match(faulted.text, /^transport_binding_revalidation_failed: /)
      } finally {
        faultRelease.restore()
      }
      assert.equal(await summarySnapshot(h, summary.id), beforeRelease)

      const released = await rawTool(h.base, b, 'summary_workflow_release', {
        summaryTaskId: summary.id,
        actorAgentId: lead.agentId
      })
      assert.equal(released.isError, false, released.text)
      const finalState = await h.service.getSummaryWorkflowStateAsync(summary.id)
      assert.equal(finalState?.executionReady, true)
    }, { dbEngine })
  })
}
