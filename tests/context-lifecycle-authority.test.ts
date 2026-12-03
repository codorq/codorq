process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { startWebServer } from '../src/web/server.js'
import * as contextLifecycle from '../src/core/context-lifecycle.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task ecf52da7, AC6 and the three security findings on parent 7fa1c0fe. Only the exact agent, from
// its own verified transport, in the pane and runtime session the cycle was issued to, with a
// checkpoint this very call wrote, can acknowledge a cycle; only the current workspace lead or the
// operator can resolve one. Everything runs through the registered MCP handler and the Web route,
// because that is where identity is resolved.

const semanticDisabled = {
  enabled: false, provider: 'local-hash' as const, model: 'test', dims: 384, minScore: 0.22,
  maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const WS = 'ws-lifecycle-authority'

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

async function openTransport(base: string): Promise<string> {
  const init = await mcpCall(base, null, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  return init.sessionId as string
}

function agentIdOf(body: any): string {
  return body.kind === 'file-ref' ? body.summary.agentId : (body.data?.agentId || body.agentId || body.data?.agent?.id || body.agent?.id || body.id)
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      const port = typeof address === 'object' && address ? address.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

interface Harness {
  service: MemoryService
  db: Awaited<ReturnType<typeof createTestMemoryDb>>
  base: string
  register(roles: string[], runtimeSessionId: string, paneIndex: number): Promise<{ transport: string; agentId: string; bindingId: string; runtimeSessionId: string }>
  issue(agent: { agentId: string; bindingId: string; runtimeSessionId: string }, action?: 'compact' | 'clear'): Promise<contextLifecycle.ContextLifecycleCycle>
}

async function withHarness(fn: (h: Harness) => Promise<void>) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-lifecycle-authority-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const setup = await openTransport(base)
    await tool(base, setup, 'workspace_upsert', { workspaceId: WS, title: WS, paths: [`/tmp/${WS}`] })
    const harness: Harness = {
      service, db, base,
      register: async (roles, runtimeSessionId, paneIndex) => {
        const transport = await openTransport(base)
        const reg = await tool(base, transport, 'agent_register', {
          family: 'claude', workspaceId: WS, roles, sessionId: runtimeSessionId, tmuxSessionName: 'tns-authority', primaryWindowIndex: 0
        })
        assert.equal(reg.isError, false, reg.text)
        const agentId = agentIdOf(reg.body)
        const binding = await service.createTerminalBinding({
          workspaceId: WS, agentId, sessionId: runtimeSessionId,
          tmuxSessionName: 'tns-authority', tmuxWindowIndex: 0, tmuxPaneIndex: paneIndex, tmuxPaneId: `%${paneIndex}`
        })
        return { transport, agentId, bindingId: binding.id, runtimeSessionId }
      },
      issue: (agent, action = 'compact') => contextLifecycle.createCycle({ adapter: db.getAdapter() }, {
        workspaceId: WS, agentId: agent.agentId, sessionId: agent.runtimeSessionId, bindingId: agent.bindingId,
        tmuxPaneId: undefined, family: 'claude', action, mode: 'automatic', threshold: 90, pct: 93
      })
    }
    await fn(harness)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

const structured = { trigger: 'pre_compact', activeTaskId: 'task-1', status: 'in_progress', nextSteps: ['resume'] }
const statusOf = async (h: Harness, id: string) => (await contextLifecycle.getCycle({ adapter: h.db.getAdapter() }, id))?.status

test('the exact agent acknowledges its cycle once, and only with a checkpoint this call wrote', async () => {
  await withHarness(async (h) => {
    const a = await h.register(['dev'], 'rs-authority-a', 11)
    // The answer reflects the family's current mode, not the one stamped on the cycle at issuance.
    await h.service.updateWorkspaceContextPolicyAsync(WS, { mode: 'automatic' })
    const cycle = await h.issue(a)

    const unwritten = await tool(h.base, a.transport, 'capture_checkpoint', {
      workspaceId: WS, trigger: 'pre_compact', contextLifecycleCycleId: cycle.id, contextLifecycleAction: 'compact'
    })
    assert.deepEqual(unwritten.body.contextLifecycle, { cycleId: cycle.id, status: 'refused', reason: 'checkpoint_skipped_no_structured_fields' })
    assert.equal(await statusOf(h, cycle.id), 'pending', 'no written checkpoint, no authorization (815517c0)')

    const wrongAction = await tool(h.base, a.transport, 'capture_checkpoint', {
      workspaceId: WS, ...structured, contextLifecycleCycleId: cycle.id, contextLifecycleAction: 'clear'
    })
    assert.equal(wrongAction.body.contextLifecycle.reason, 'action_mismatch')
    assert.equal(await statusOf(h, cycle.id), 'pending')

    const missingAction = await tool(h.base, a.transport, 'capture_checkpoint', { workspaceId: WS, ...structured, contextLifecycleCycleId: cycle.id })
    assert.equal(missingAction.body.contextLifecycle.reason, 'action_required')

    const ok = await tool(h.base, a.transport, 'capture_checkpoint', {
      workspaceId: WS, ...structured, contextLifecycleCycleId: cycle.id, contextLifecycleAction: 'compact'
    })
    assert.equal(ok.body.perAgentCheckpoint, 'written')
    assert.equal(ok.body.contextLifecycle.status, 'ready')
    assert.match(ok.body.contextLifecycle.next, /runtime runs \/compact/)
    assert.equal(await statusOf(h, cycle.id), 'ready')

    const replay = await tool(h.base, a.transport, 'capture_checkpoint', {
      workspaceId: WS, ...structured, contextLifecycleCycleId: cycle.id, contextLifecycleAction: 'compact'
    })
    assert.equal(replay.body.contextLifecycle.reason, 'not_pending', 'acknowledgements are one-time')
  })
})

test('another agent, a spoofed actor id, or an unbound transport cannot acknowledge the cycle', async () => {
  await withHarness(async (h) => {
    const a = await h.register(['dev'], 'rs-authority-a', 21)
    const b = await h.register(['dev'], 'rs-authority-b', 22)
    const cycle = await h.issue(a)
    const ackArgs = { workspaceId: WS, ...structured, contextLifecycleCycleId: cycle.id, contextLifecycleAction: 'compact' }

    const own = await tool(h.base, a.transport, 'capture_checkpoint', { workspaceId: WS, trigger: 'pre_compact', activeTaskId: 'task-a', nextSteps: ['a resumes'] })
    assert.equal(own.body.perAgentCheckpoint, 'written')

    // B writes a checkpoint in A's name from B's own transport.
    const spoofed = await tool(h.base, b.transport, 'capture_checkpoint', { ...ackArgs, actorAgentId: a.agentId })
    assert.equal(spoofed.body.contextLifecycle.reason, 'checkpoint_skipped_unverified_transport')
    assert.equal(spoofed.body.perAgentCheckpoint, 'skipped_unverified_transport')
    const victim = await h.service.getLatestAgentCheckpoint({ workspaceId: WS, agentId: a.agentId })
    assert.equal(victim?.activeTaskId, 'task-a', "the refusal left A's continuation state untouched (65ebb715)")
    assert.deepEqual(victim?.nextSteps, ['a resumes'])

    // B acknowledges as itself: its own checkpoint, but not its cycle.
    const other = await tool(h.base, b.transport, 'capture_checkpoint', ackArgs)
    assert.equal(other.body.contextLifecycle.reason, 'agent_mismatch')

    // A fresh transport that never registered only names A in its arguments.
    const stranger = await openTransport(h.base)
    const unbound = await tool(h.base, stranger, 'capture_checkpoint', { ...ackArgs, actorAgentId: a.agentId })
    assert.equal(unbound.body.perAgentCheckpoint, 'skipped_unverified_transport')
    assert.equal(unbound.body.contextLifecycle.reason, 'checkpoint_skipped_unverified_transport')
    assert.equal((await h.service.getLatestAgentCheckpoint({ workspaceId: WS, agentId: a.agentId }))?.activeTaskId, 'task-a', 'an unbound transport cannot write the victim checkpoint (9f2ba2ed)')

    assert.equal(await statusOf(h, cycle.id), 'pending', 'none of them moved the cycle')
  })
})

test('a replaced binding cannot acknowledge a cycle issued to it', async () => {
  await withHarness(async (h) => {
    const a = await h.register(['dev'], 'rs-authority-a', 31)
    const cycle = await h.issue(a)
    h.db.getAdapter().requireSqlite().prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE id = ?").run(a.bindingId)
    const res = await tool(h.base, a.transport, 'capture_checkpoint', {
      workspaceId: WS, ...structured, contextLifecycleCycleId: cycle.id, contextLifecycleAction: 'compact'
    })
    assert.equal(res.body.contextLifecycle.reason, 'no_current_binding_for_session')
    assert.equal(await statusOf(h, cycle.id), 'pending')
  })
})

test('only the current workspace lead resolves a cycle over MCP; a lead role alone is not enough (5035ecb1)', async () => {
  await withHarness(async (h) => {
    const lead = await h.register(['lead'], 'rs-authority-lead', 41)
    await tool(h.base, lead.transport, 'workspace_claim_lead', { workspaceId: WS, agentId: lead.agentId })
    assert.equal((await h.service.getWorkspaceByIdAsync(WS))?.leadAgentId, lead.agentId)
    const secondLead = await h.register(['lead', 'reviewer'], 'rs-authority-lead-2', 42)
    const worker = await h.register(['dev'], 'rs-authority-worker', 43)
    const cycle = await h.issue(worker)
    const args = { workspaceId: WS, cycleId: cycle.id, resolution: 'retire' }

    const byWorker = await tool(h.base, worker.transport, 'context_lifecycle_resolve', args)
    assert.equal(byWorker.isError, true)
    assert.match(byWorker.text, /only the current workspace lead or the operator/)

    const bySecondLead = await tool(h.base, secondLead.transport, 'context_lifecycle_resolve', args)
    assert.equal(bySecondLead.isError, true, 'carrying the lead role is not being the lead')

    const claimed = await tool(h.base, worker.transport, 'context_lifecycle_resolve', { ...args, actorAgentId: lead.agentId })
    assert.equal(claimed.isError, true, 'naming the lead in the arguments is not being the lead')
    assert.match(claimed.text, /does not match the agent bound to this MCP transport/)

    const stranger = await openTransport(h.base)
    const actorless = await tool(h.base, stranger, 'context_lifecycle_resolve', args)
    assert.equal(actorless.isError, true, 'an unbound transport has no identity to authorize')

    assert.equal(await statusOf(h, cycle.id), 'pending')
    const byLead = await tool(h.base, lead.transport, 'context_lifecycle_resolve', args)
    assert.equal(byLead.isError, false, byLead.text)
    assert.equal(byLead.body.cycle.status, 'superseded')
    assert.match(byLead.body.cycle.lastOutcome, /^superseded:retire_by_lead:/)
  })
})

test('the Web route resolves only with operator authority, never with a body-supplied agent', async () => {
  await withHarness(async (h) => {
    const worker = await h.register(['dev'], 'rs-authority-web', 51)
    const cycle = await h.issue(worker)
    await contextLifecycle.transitionCycle({ adapter: h.db.getAdapter() }, cycle.id, ['pending'], 'awaiting_operator', 'awaiting_operator:advisory_mode')
    const port = await freePort()
    const web = await startWebServer({ host: '127.0.0.1', port, db: h.db })
    const url = `http://127.0.0.1:${port}/api/context-lifecycle/resolve`
    const headers = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` }
    try {
      const actorless = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ workspaceId: WS, cycleId: cycle.id, resolution: 'complete' }) })
      assert.equal(actorless.status, 403)
      const claimed = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ workspaceId: WS, cycleId: cycle.id, resolution: 'complete', actorAgentId: worker.agentId }) })
      assert.equal(claimed.status, 403, 'a body actorAgentId is never authority')
      assert.equal(await statusOf(h, cycle.id), 'awaiting_operator')

      const operator = await fetch(url, {
        method: 'POST', headers: { ...headers, 'x-operator-authority': 'true' },
        body: JSON.stringify({ workspaceId: WS, cycleId: cycle.id, resolution: 'complete' })
      })
      assert.equal(operator.status, 200)
      const body = await operator.json() as any
      assert.equal(body.cycle.status, 'completed')
      assert.equal(body.cycle.lastOutcome, 'completed:manual_by_operator')

      const again = await fetch(url, {
        method: 'POST', headers: { ...headers, 'x-operator-authority': 'true' },
        body: JSON.stringify({ workspaceId: WS, cycleId: cycle.id, resolution: 'complete' })
      })
      assert.equal(again.status, 409, 'a completed cycle cannot be resolved again')

      const listed = await (await fetch(`http://127.0.0.1:${port}/api/context-lifecycle?workspaceId=${WS}`)).json() as any
      assert.deepEqual(listed.cycles, [], 'only open cycles are listed')
    } finally {
      await web.close()
    }
  })
})
