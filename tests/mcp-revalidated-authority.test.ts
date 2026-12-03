process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { PANE, withHarness, mint, openTransport, callTool, mcpCall } from './support/identity-adopt-harness.js'
import type { Harness } from './support/identity-adopt-harness.js'

// Task b2ce73eb. Authority must come from the transport identity as revalidated for the current
// request. A transport whose pane identity was adopted by another transport must be refused on its
// first call, not just from the second one on.

async function refusal(base: string, transportId: string, name: string, args: Record<string, unknown>): Promise<string> {
  const response = await mcpCall(base, transportId, 3, 'tools/call', { name, arguments: args })
  const text: string = response.json.result.content[0].text
  if (response.json.result.isError) return text
  const payload = JSON.parse(text)
  assert.equal(payload.ok, false, `${name} must be refused on the replaced transport, got ${text}`)
  return String(payload.error)
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: a replaced lead transport cannot set or end holds or change family policy on its first call`, async () => {
    await withHarness(async (h) => {
      const session = `authority-revocation-${dbEngine}`
      const lead = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['lead'], sessionId: session, claimLeadIfMissing: true })
      await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: lead.id, sessionId: session, primaryPaneId: PANE, tmuxSessionName: 'tns-adopt', primaryWindowIndex: 1 })
      assert.equal((await h.service.getAgentInstanceByIdAsync(lead.id))?.isLead, true)

      const a = await openTransport(h.base)
      assert.equal((await callTool(h.base, a, 'identity_adopt', { workspaceId: h.workspaceId, agentId: lead.id, proof: ((await mint(h, lead.id, PANE, session)) as any).proof })).ok, true)
      const held = await callTool(h.base, a, 'operator_hold_set', { scope: 'workspace', workspaceId: h.workspaceId, reason: 'before replacement' })
      assert.equal(held.ok, true, JSON.stringify(held))

      const b = await openTransport(h.base)
      assert.equal((await callTool(h.base, b, 'identity_adopt', { workspaceId: h.workspaceId, agentId: lead.id, proof: ((await mint(h, lead.id, PANE, session)) as any).proof })).ok, true)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(session), b)

      assert.match(await refusal(h.base, a, 'operator_hold_end', { holdId: held.hold.id }), /lead of workspace|authority/i, 'first call on the revoked transport')
      assert.equal((await h.service.getOperatorHoldAsync(held.hold.id))?.endedAt, undefined, 'the hold is still in force')
      assert.match(await refusal(h.base, a, 'operator_hold_set', { scope: 'workspace', workspaceId: h.workspaceId }), /lead of workspace|authority/i)
      assert.match(await refusal(h.base, a, 'agent_family_policy_set', { scope: 'workspace', workspaceId: h.workspaceId, family: 'codex', mode: 'disabled' }), /authority/i)
      assert.equal((await h.service.listOperatorHoldsAsync()).length, 1, 'the revoked transport created no hold')

      const ended = await callTool(h.base, b, 'operator_hold_end', { holdId: held.hold.id })
      assert.equal(ended.hold.endReason, 'resumed', 'the transport now holding the identity keeps lead authority')
      const policy = await callTool(h.base, b, 'agent_family_policy_set', { scope: 'workspace', workspaceId: h.workspaceId, family: 'codex', mode: 'disabled' })
      assert.equal(policy.ok, true, JSON.stringify(policy))
    }, { dbEngine })
  })

  test(`${dbEngine}: a replaced transport whose id is also the runtime session id stays revoked, a same-id bound caller keeps authority`, async () => {
    await withHarness(async (h) => {
      // The runtime session id equals transport A's id, so A reaches the runtime session by its
      // own id. After B adopts the identity, that alias must not authorize A.
      const a = await openTransport(h.base)
      const lead = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['lead'], sessionId: a, claimLeadIfMissing: true })
      await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: lead.id, sessionId: a, primaryPaneId: PANE, tmuxSessionName: 'tns-adopt', primaryWindowIndex: 1 })
      const leadId = lead.id
      assert.equal((await h.service.getAgentInstanceByIdAsync(leadId))?.isLead, true)
      const adoptA = await callTool(h.base, a, 'identity_adopt', { workspaceId: h.workspaceId, agentId: leadId, proof: ((await mint(h, leadId, PANE, a)) as any).proof })
      assert.equal(adoptA.ok, true, JSON.stringify(adoptA))
      const held = await callTool(h.base, a, 'operator_hold_set', { scope: 'workspace', workspaceId: h.workspaceId, reason: 'same-id bound caller' })
      assert.equal(held.ok, true, `a legitimately bound same-id caller keeps authority: ${JSON.stringify(held)}`)

      const b = await openTransport(h.base)
      const adoptB = await callTool(h.base, b, 'identity_adopt', { workspaceId: h.workspaceId, agentId: leadId, proof: ((await mint(h, leadId, PANE, a)) as any).proof })
      assert.equal(adoptB.ok, true, JSON.stringify(adoptB))
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(a), b)

      for (const attempt of ['first', 'second']) {
        assert.match(await refusal(h.base, a, 'operator_hold_end', { holdId: held.hold.id }), /lead of workspace|authority/i, `${attempt} call on the revoked alias transport`)
        assert.match(await refusal(h.base, a, 'agent_family_policy_set', { scope: 'workspace', workspaceId: h.workspaceId, family: 'codex', mode: 'disabled' }), /authority/i)
      }
      assert.equal((await h.service.getOperatorHoldAsync(held.hold.id))?.endedAt, undefined, 'the hold is still in force')

      const ended = await callTool(h.base, b, 'operator_hold_end', { holdId: held.hold.id })
      assert.equal(ended.hold.endReason, 'resumed', 'the transport now holding the identity keeps lead authority')
    }, { dbEngine })
  })
}

// Task 4e61cabd, milestone 1. approval_resolve takes its actor from the same revalidated transport
// resolver as the hold tools, and a binding revalidation error refuses the whole request.

async function rawTool(base: string, transportId: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const response = await mcpCall(base, transportId, 6, 'tools/call', { name, arguments: args })
  return { isError: response.json.result.isError === true, text: String(response.json.result.content[0].text) }
}

async function resolveApproval(base: string, transportId: string, id: string, actorAgentId?: string): Promise<{ isError: boolean; text: string }> {
  return rawTool(base, transportId, 'approval_resolve', { id, status: 'approved', decidedBy: 'reviewer', ...(actorAgentId ? { actorAgentId } : {}) })
}

// The complete stored approval row, request payload and all metadata included.
async function approvalRow(h: Harness, id: string): Promise<string> {
  const row = await h.service.getApprovalRequestByIdAsync(id)
  assert.equal(row === null, false, `approval ${id} exists`)
  assert.equal(row?.id, id)
  return JSON.stringify(row)
}

async function heartbeat(h: Harness, sessionId: string): Promise<string | null> {
  return (await h.service.getRuntimeSessionByIdAsync(sessionId))?.lastHeartbeatAt ?? null
}

async function pendingRequest(h: Harness, requesterId: string, requesterSession: string, label: string): Promise<string> {
  const created = await h.service.createApprovalRequestAsync({ workspaceId: h.workspaceId, sessionId: requesterSession, agentId: requesterId, requestType: 'shell', description: `protected command ${label}` })
  return created.id
}

async function requester(h: Harness, session: string): Promise<string> {
  return (await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: session })).id
}

async function boundAgent(h: Harness, session: string, roles: Array<'dev' | 'lead'>, transportId?: string): Promise<{ agentId: string; transport: string }> {
  const transport = transportId ?? await openTransport(h.base)
  const agent = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles, sessionId: session, claimLeadIfMissing: roles.includes('lead') })
  await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: agent.id, sessionId: session, primaryPaneId: PANE, tmuxSessionName: 'tns-adopt', primaryWindowIndex: 1 })
  const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId: agent.id, proof: ((await mint(h, agent.id, PANE, session)) as any).proof })
  assert.equal(adopted.ok, true, JSON.stringify(adopted))
  return { agentId: agent.id, transport }
}

// Arms a fault on the root service's durable transport lookup, which the request preamble calls
// directly; per-request session clones do not inherit the override. Exactly one call throws.
function armRevalidationFault(h: Harness): { fired: () => number; restore: () => void } {
  const key = 'getMcpTransportSessionIdForRuntimeSessionAsync'
  const service = h.service as any
  assert.equal(Object.prototype.hasOwnProperty.call(service, key), false, 'the lookup is a prototype method before arming')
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

const REVALIDATION_REFUSAL = /^transport_binding_revalidation_failed: /

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: approval_resolve records the bound reviewer's decision and refuses a different claimed actor`, async () => {
    await withHarness(async (h) => {
      const requesterSession = `approval-requester-${dbEngine}`
      const requesterId = await requester(h, requesterSession)
      const reviewer = await boundAgent(h, `approval-reviewer-${dbEngine}`, ['dev'])
      const otherId = (await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: `approval-other-${dbEngine}` })).id
      assert.notEqual(requesterId, reviewer.agentId)

      // A5: a different active agent named as the actor is refused, and nothing is decided.
      const mismatchId = await pendingRequest(h, requesterId, requesterSession, 'mismatch')
      const beforeMismatch = await approvalRow(h, mismatchId)
      const mismatch = await resolveApproval(h.base, reviewer.transport, mismatchId, otherId)
      assert.match(mismatch.text, /refused \(actor_mismatch\)/)
      assert.equal(await approvalRow(h, mismatchId), beforeMismatch)

      // A1: the decision carries the server-stamped reviewer, and the request itself is unchanged.
      const approvalId = await pendingRequest(h, requesterId, requesterSession, 'positive')
      const resolved = await resolveApproval(h.base, reviewer.transport, approvalId)
      assert.equal(resolved.isError, false, resolved.text)
      const row = await h.service.getApprovalRequestByIdAsync(approvalId)
      assert.equal(row?.status, 'approved')
      assert.equal(row?.metadata?.decidedByKind, 'agent')
      assert.equal(row?.metadata?.decidedByAgentId, reviewer.agentId)
      assert.equal(row?.agentId, requesterId)
      assert.equal(row?.workspaceId, h.workspaceId)
      assert.equal(row?.requestType, 'shell')
      assert.equal(row?.description, 'protected command positive')
    }, { dbEngine })
  })

  test(`${dbEngine}: a replaced reviewer transport cannot decide an approval on its first or second call`, async () => {
    await withHarness(async (h) => {
      // A2: distinct runtime session and transport ids.
      const requesterSession = `approval-requester-${dbEngine}`
      const requesterId = await requester(h, requesterSession)
      const reviewerSession = `approval-reviewer-${dbEngine}`
      const reviewer = await boundAgent(h, reviewerSession, ['dev'])
      const approvalId = await pendingRequest(h, requesterId, requesterSession, 'replaced')

      const b = await openTransport(h.base)
      assert.equal((await callTool(h.base, b, 'identity_adopt', { workspaceId: h.workspaceId, agentId: reviewer.agentId, proof: ((await mint(h, reviewer.agentId, PANE, reviewerSession)) as any).proof })).ok, true)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(reviewerSession), b)

      const before = await approvalRow(h, approvalId)
      for (const attempt of ['first', 'second']) {
        const refused = await resolveApproval(h.base, reviewer.transport, approvalId)
        assert.match(refused.text, /refused \(unbound_agent\)/, `${attempt} call on the replaced transport`)
        assert.equal(await approvalRow(h, approvalId), before, `${attempt} refusal changed no field of the approval row`)
      }

      const decided = await resolveApproval(h.base, b, approvalId)
      assert.equal(decided.isError, false, decided.text)
      assert.equal((await h.service.getApprovalRequestByIdAsync(approvalId))?.metadata?.decidedByAgentId, reviewer.agentId)
    }, { dbEngine })
  })

  test(`${dbEngine}: a revoked same-id alias transport cannot decide an approval after identity_adopt`, async () => {
    await withHarness(async (h) => {
      // A3: the runtime session id equals transport A's id, so A reaches the session by its own id.
      const requesterSession = `approval-requester-${dbEngine}`
      const requesterId = await requester(h, requesterSession)
      const a = await openTransport(h.base)
      const reviewer = await boundAgent(h, a, ['dev'], a)

      const firstId = await pendingRequest(h, requesterId, requesterSession, 'same-id bound')
      const first = await resolveApproval(h.base, a, firstId)
      assert.equal(first.isError, false, `a legitimately bound same-id caller can decide: ${first.text}`)
      assert.equal((await h.service.getApprovalRequestByIdAsync(firstId))?.metadata?.decidedByAgentId, reviewer.agentId)

      const b = await openTransport(h.base)
      assert.equal((await callTool(h.base, b, 'identity_adopt', { workspaceId: h.workspaceId, agentId: reviewer.agentId, proof: ((await mint(h, reviewer.agentId, PANE, a)) as any).proof })).ok, true)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(a), b)

      const secondId = await pendingRequest(h, requesterId, requesterSession, 'same-id revoked')
      const before = await approvalRow(h, secondId)
      for (const attempt of ['first', 'second']) {
        const refused = await resolveApproval(h.base, a, secondId)
        assert.match(refused.text, /refused \(unbound_agent\)/, `${attempt} call on the revoked alias transport`)
        assert.equal(await approvalRow(h, secondId), before, `${attempt} refusal changed no field of the approval row`)
      }

      const decided = await resolveApproval(h.base, b, secondId)
      assert.equal(decided.isError, false, decided.text)
      assert.equal((await h.service.getApprovalRequestByIdAsync(secondId))?.metadata?.decidedByAgentId, reviewer.agentId)
    }, { dbEngine })
  })

  test(`${dbEngine}: a binding revalidation error refuses approval_resolve for that request only`, async () => {
    await withHarness(async (h) => {
      // A4a
      const requesterSession = `approval-requester-${dbEngine}`
      const requesterId = await requester(h, requesterSession)
      const reviewerSession = `approval-reviewer-${dbEngine}`
      const reviewer = await boundAgent(h, reviewerSession, ['dev'])
      const approvalId = await pendingRequest(h, requesterId, requesterSession, 'faulted')
      assert.equal((await rawTool(h.base, reviewer.transport, 'approval_list_pending', { workspaceId: h.workspaceId })).isError, false)
      await new Promise(resolve => setTimeout(resolve, 5))
      const heartbeatBefore = await heartbeat(h, reviewerSession)
      assert.equal(typeof heartbeatBefore, 'string', 'a healthy request recorded a heartbeat before the fault')
      const rowBefore = await approvalRow(h, approvalId)

      const fault = armRevalidationFault(h)
      try {
        const refused = await resolveApproval(h.base, reviewer.transport, approvalId)
        assert.equal(fault.fired(), 1, 'the injected lookup failure fired exactly once')
        assert.equal(refused.isError, true)
        assert.match(refused.text, REVALIDATION_REFUSAL)
        assert.equal(refused.text.includes('injected binding lookup failure'), false, 'the lookup error is not echoed')
      } finally {
        fault.restore()
      }
      assert.equal(await approvalRow(h, approvalId), rowBefore, 'the faulted request decided nothing')
      assert.equal(await heartbeat(h, reviewerSession), heartbeatBefore, 'the faulted request touched no liveness')

      const recovered = await resolveApproval(h.base, reviewer.transport, approvalId)
      assert.equal(recovered.isError, false, `the next healthy request on the same transport succeeds: ${recovered.text}`)
      assert.equal((await h.service.getApprovalRequestByIdAsync(approvalId))?.metadata?.decidedByAgentId, reviewer.agentId)
    }, { dbEngine })
  })

  test(`${dbEngine}: a binding revalidation error refuses operator_hold_set for that request only`, async () => {
    await withHarness(async (h) => {
      // A4b
      const leadSession = `hold-lead-${dbEngine}`
      const lead = await boundAgent(h, leadSession, ['lead'])
      assert.equal((await h.service.getAgentInstanceByIdAsync(lead.agentId))?.isLead, true)
      assert.equal((await h.service.listOperatorHoldsAsync()).length, 0)
      assert.equal((await rawTool(h.base, lead.transport, 'approval_list_pending', { workspaceId: h.workspaceId })).isError, false)
      await new Promise(resolve => setTimeout(resolve, 5))
      const heartbeatBefore = await heartbeat(h, leadSession)
      assert.equal(typeof heartbeatBefore, 'string', 'a healthy request recorded a heartbeat before the fault')

      const fault = armRevalidationFault(h)
      try {
        const refused = await rawTool(h.base, lead.transport, 'operator_hold_set', { scope: 'workspace', workspaceId: h.workspaceId, reason: 'faulted request' })
        assert.equal(fault.fired(), 1, 'the injected lookup failure fired exactly once')
        assert.equal(refused.isError, true)
        assert.match(refused.text, REVALIDATION_REFUSAL)
      } finally {
        fault.restore()
      }
      assert.equal((await h.service.listOperatorHoldsAsync()).length, 0, 'the faulted request created no hold')
      assert.equal(await heartbeat(h, leadSession), heartbeatBefore, 'the faulted request touched no liveness')

      const held = await callTool(h.base, lead.transport, 'operator_hold_set', { scope: 'workspace', workspaceId: h.workspaceId, reason: 'healthy request' })
      assert.equal(held.ok, true, `the next healthy request on the same transport succeeds: ${JSON.stringify(held)}`)
    }, { dbEngine })
  })
}
