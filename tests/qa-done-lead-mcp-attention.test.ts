import { randomUUID } from 'node:crypto'
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { recordActiveChannelSocket, startChannelServer } from '../src/channel/socket.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task 05ac7ef0, QA cycle 1 (result bd63e365): through the real MCP task_update handler and a real channel
// server, a QA pass must post one completion event to the lead topic (a tested event for Git-delivered
// work since task f83b1e7b), show in the lead's compact
// workspace_my_work even when routine lead instructions fill the capped list, stay out of non-lead
// queues, and not be re-posted by a later metadata-only write to the tested task. Adapted from the QA
// agent's probe.
const semanticDisabled = {
  enabled: false, provider: 'local-hash' as const, model: 'test', dims: 384, minScore: 0.22,
  maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const WS = 'ws-qa-done-lead-mcp'

async function mcpCall(base: string, sessionId: string | null, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Connection: 'close', Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}
async function tool(base: string, transport: string, name: string, args: Record<string, unknown>) {
  const res = await mcpCall(base, transport, 'tools/call', { name, arguments: args })
  const content = res.json.result.content[0].text as string
  return { isError: Boolean(res.json.result.isError), text: content, body: (() => { try { return JSON.parse(content) } catch { return null } })() }
}
async function openTransport(base: string) {
  return (await mcpCall(base, null, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'qa', version: '1' } })).sessionId as string
}
const agentIdOf = (body: any) => body.kind === 'file-ref' ? body.summary.agentId : (body.data?.agentId || body.agentId || body.data?.agent?.id || body.agent?.id || body.id)
const tick = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))

test('an MCP QA pass reaches the lead topic once and stays visible in the lead compact queue', async () => {
  const db = await createTestMemoryDb()
  const dataDir = mkdtempSync(join(tmpdir(), 'qa05-'))
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled,
    dataDir, wakeLeadDebounceMs: 0, tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })
  const socketPath = join('/tmp', `cdq-test-${randomUUID()}.sock`)
  const channel = await startChannelServer({ socketPath, historySize: 50, persistenceDir: join(dataDir, 'channel-events') })
  recordActiveChannelSocket(dataDir, socketPath, 'channel-server')
  const prev = process.env.CODORQ_CHANNEL_SOCKET
  process.env.CODORQ_CHANNEL_SOCKET = socketPath
  const runtime = await startMcpHttpServer(service, { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' })
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const setup = await openTransport(base)
    await tool(base, setup, 'workspace_upsert', { workspaceId: WS, title: WS, paths: [`/tmp/${WS}`] })
    const reg = async (roles: string[], sid: string) => {
      const transport = await openTransport(base)
      const r = await tool(base, transport, 'agent_register', { family: 'claude', workspaceId: WS, roles, sessionId: sid, tmuxSessionName: 'tns-qa05', primaryWindowIndex: 0 })
      assert.equal(r.isError, false, r.text)
      return { transport, id: agentIdOf(r.body) as string }
    }
    const lead = await reg(['lead'], 'rs-qa05-lead')
    const qa = await reg(['qa'], 'rs-qa05-qa')
    await service.setWorkspaceLeadAsync({ workspaceId: WS, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })

    const dev = await reg(['dev'], 'rs-qa05-dev')
    const reviewer = await reg(['reviewer'], 'rs-qa05-rev')
    const task = service.createTask({
      listId: `work::workspace-${WS}`, title: 'Probe task under QA', status: 'ready', actorAgentId: dev.id,
      metadata: { workspaceId: WS, assignedAgentId: dev.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { branch: 'feat/probe', commit: 'a'.repeat(40) } }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    const leadTopicTested = () => service.listChannelHistory(`workspace/${WS}/lead`, 1000)
      .filter((row: any) => row.metadata?.taskId === task.id && row.metadata?.status === 'tested')

    const baseline = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: 'full' })
    assert.equal(baseline.isError, false, baseline.text)

    let r = await tool(base, qa.transport, 'task_update', { taskId: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
    assert.equal(r.isError, false, r.text)
    await tool(base, qa.transport, 'qa_result_add', { workspaceId: WS, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['probe'], candidateCommit: 'a'.repeat(40) })
    r = await tool(base, qa.transport, 'task_update', { taskId: task.id, status: 'tested', actorAgentId: qa.id })
    assert.equal(r.isError, false, r.text)
    await tick()

    assert.equal(leadTopicTested().length, 1, 'AC1: exactly one durable tested event on the lead topic')

    // Newer routine lead instructions (backlog-exhausted, capacity runway, dispatcher wake) are the
    // shape QA saw crowd the completion out of the five-row compact list; more than the 20-row
    // per-topic history window is the shape review saw drop it entirely (finding 59fa1cef).
    // More than any history lookback: the completion must survive every window (finding bb67b36f).
    for (let index = 0; index < 205; index++) {
      await tool(base, dev.transport, 'channel_post', {
        workspaceId: WS, topic: `workspace/${WS}/lead`, sender: 'codorq', message: `routine lead instruction ${index}`,
        metadata: { type: 'instruction', audience: [{ type: 'role', role: 'lead' }] }
      })
    }
    await tick()
    const testedAttn = (body: any) => (body?.data?.channelAttention ?? body?.channelAttention ?? [])
      .filter((a: any) => a.eventTaskId === task.id && a.eventStatus === 'tested')
    const delta = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, responseMode: 'inline' })
    assert.equal(testedAttn(delta.body).length, 1, `AC3: compact delta shows the completion: ${JSON.stringify(delta.body?.data?.channelAttention)}`)
    const baselineAgain = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: 'full', responseMode: 'inline' })
    assert.equal(testedAttn(baselineAgain.body).length, 1, 'AC3: compact full baseline still shows the unconsumed completion')

    const devView = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: WS, agentId: dev.id, cursor: 'full', responseMode: 'inline' })
    assert.equal(
      testedAttn(devView.body).filter((a: any) => a.topic === `workspace/${WS}/lead`).length,
      0,
      'the lead-addressed completion is not pushed into a non-lead queue'
    )

    // A delta after an unrelated change still carries the unacknowledged completion.
    const deltaCursor = delta.body?.data?.nextCursor
    assert.ok(deltaCursor, 'delta returns a cursor')
    await tool(base, dev.transport, 'channel_post', {
      workspaceId: WS, topic: `workspace/${WS}/lead`, sender: 'codorq', message: 'one more routine instruction',
      metadata: { type: 'instruction', audience: [{ type: 'role', role: 'lead' }] }
    })
    await tick()
    // A later ledger write moves the delta cursor's timestamp past the completion post, which is
    // where a plain since-filter would drop it.
    service.createTask({
      listId: `work::workspace-${WS}`, title: 'Later unrelated task', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: WS, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    const movedDelta = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: deltaCursor, responseMode: 'inline' })
    const laterDelta = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: movedDelta.body?.data?.nextCursor, responseMode: 'inline' })
    assert.equal(testedAttn(laterDelta.body).length, 1, 'a later delta still shows the unacknowledged completion')

    // A cursor acknowledgement past the completion leaves it pending: a completion is consumed only
    // by the current lead acknowledging its exact completionEventId.
    const cursorAcked = await tool(base, lead.transport, 'workspace_my_work', {
      workspaceId: WS, agentId: lead.id, acknowledgeCursor: laterDelta.body?.data?.nextCursor, cursor: 'full', responseMode: 'inline'
    })
    assert.equal(cursorAcked.isError, false, cursorAcked.text)
    const afterCursorAck = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: 'full', responseMode: 'inline' })
    const stillPending = testedAttn(afterCursorAck.body)
    assert.equal(stillPending.length, 1, 'a cursor acknowledgement alone never consumes a completion')
    const completionEventId = stillPending[0]?.completionEventId
    assert.ok(Number.isSafeInteger(completionEventId) && completionEventId > 0, `completionEventId: ${JSON.stringify(stillPending[0])}`)

    await tool(base, dev.transport, 'workspace_my_work', {
      workspaceId: WS, agentId: dev.id, acknowledgeLeadCompletionEventIds: [completionEventId], cursor: 'full', responseMode: 'inline'
    })
    const afterForeignAck = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: 'full', responseMode: 'inline' })
    assert.equal(testedAttn(afterForeignAck.body).length, 1, 'only the current lead can acknowledge a completion')

    const acked = await tool(base, lead.transport, 'workspace_my_work', {
      workspaceId: WS, agentId: lead.id, acknowledgeLeadCompletionEventIds: [completionEventId], cursor: 'full', responseMode: 'inline'
    })
    assert.equal(acked.isError, false, acked.text)
    const afterAck = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: 'full', responseMode: 'inline' })
    assert.equal(testedAttn(afterAck.body).length, 0, 'an acknowledged completion no longer surfaces')

    // More later writes to the tested task than any capped per-task event scan (finding bb67b36f).
    for (let index = 0; index < 55; index++) {
      r = await tool(base, lead.transport, 'task_update', { taskId: task.id, actorAgentId: lead.id, metadata: { handoff: `merged ${index}` } })
      assert.equal(r.isError, false, r.text)
    }
    await tick()
    assert.equal(leadTopicTested().length, 1, 'metadata-only writes to a tested task do not re-post the completion')
    const afterRewrite = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: WS, agentId: lead.id, cursor: 'full', responseMode: 'inline' })
    assert.equal(testedAttn(afterRewrite.body).length, 0, 'later metadata-only writes do not resurrect an acknowledged completion')
  } finally {
    await runtime.close()
    channel.close()
    if (prev) process.env.CODORQ_CHANNEL_SOCKET = prev
    else delete process.env.CODORQ_CHANNEL_SOCKET
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
