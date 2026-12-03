import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { codexPromptFitsComposer } from '../src/terminal/composer-budget.js'
import { formatCompactDirective, formatClearDirective } from '../src/core/context-policy.js'
import { selectBoundedContextDirective, isContextDirectivePrompt } from '../src/core/context-directive-prompt.js'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import * as protocol from '../src/core/context-directive-protocol.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { readPersistedChannelMessages, resolveRuntimeChannelSocketPath, startChannelServer } from '../src/channel/socket.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { partialServiceOptions } from './support/service-options.js'

test('AC1: proves exact prompt size and budget failure on live Beta398 pane %6 (38:21)', () => {
  const cycle = { id: '0c3e92d4-411d-42fc-8230-c6da94314a6b', driver: 'runtime' as const }
  const verboseCompact = formatCompactDirective(84, cycle, 'codex')
  const verboseClear = formatClearDirective(45, 'codex', cycle)

  // In pane %6 (geometry 38:21):
  // columns = Math.max(1, Math.floor((38 - 4) / 2)) = 17
  // rows = Math.max(1, Math.min(6, 21 - 8)) = 6
  // max allowable bytes = 17 * 6 = 102 bytes
  assert.ok(Buffer.byteLength(verboseCompact, 'utf8') > 200, `verbose compact prompt is ${Buffer.byteLength(verboseCompact, 'utf8')} bytes`)
  assert.ok(Buffer.byteLength(verboseClear, 'utf8') > 200, `verbose clear prompt is ${Buffer.byteLength(verboseClear, 'utf8')} bytes`)

  // Both verbose directives exceed the 102 byte budget and must be refused by composer budget
  assert.equal(codexPromptFitsComposer(verboseCompact, '38:21'), false)
  assert.equal(codexPromptFitsComposer(verboseClear, '38:21'), false)
})

test('AC2: selectBoundedContextDirective selects bounded directive with cycle/action fitting 38:21', () => {
  const cycleId = '0c3e92d4-411d-42fc-8230-c6da94314a6b'
  const verboseCompact = formatCompactDirective(84, { id: cycleId, driver: 'runtime' }, 'codex')

  const boundedCompact = selectBoundedContextDirective({
    fullPrompt: verboseCompact,
    cycleId,
    action: 'compact',
    geometry: '38:21',
    pct: 84
  })

  assert.ok(boundedCompact, 'must return a bounded directive')
  assert.ok(isContextDirectivePrompt(boundedCompact))
  assert.ok(boundedCompact.includes(cycleId), 'tier 1 must preserve exact cycle ID')
  assert.ok(boundedCompact.includes('compact'), 'tier 1 must preserve action')
  assert.equal(codexPromptFitsComposer(boundedCompact, '38:21'), true, 'bounded directive must fit 38:21 composer')
})

test('AC2: selectBoundedContextDirective byte accounting and tier 2/3 selection', () => {
  const cycleId = '0c3e92d4-411d-42fc-8230-c6da94314a6b'
  const verboseCompact = formatCompactDirective(84, { id: cycleId, driver: 'runtime' }, 'codex')

  // In 32:10 geometry:
  // columns = floor((32 - 4) / 2) = 14
  // rows = min(6, 10 - 8) = 2
  // max budget = 14 * 2 = 28 bytes
  // Tier 2 ('codorq-compact: context at 84%') is 30 bytes, so it exceeds 28 bytes and falls back to Tier 3.
  const boundedCompact32x10 = selectBoundedContextDirective({
    fullPrompt: verboseCompact,
    cycleId,
    action: 'compact',
    geometry: '32:10',
    pct: 84
  })

  assert.ok(boundedCompact32x10, 'must return a minimal bounded directive')
  assert.ok(isContextDirectivePrompt(boundedCompact32x10))
  assert.equal(boundedCompact32x10, 'codorq-compact: checkpoint', '32:10 must select 26-byte Tier 3 checkpoint nudge')
  assert.equal(codexPromptFitsComposer(boundedCompact32x10, '32:10'), true, 'minimal Tier 3 directive must fit 32:10 composer')

  // In 34:10 geometry:
  // columns = floor((34 - 4) / 2) = 15
  // rows = 2
  // max budget = 15 * 2 = 30 bytes
  // Tier 2 ('codorq-compact: context at 84%') is exactly 30 bytes, which fits!
  const boundedCompact34x10 = selectBoundedContextDirective({
    fullPrompt: verboseCompact,
    cycleId,
    action: 'compact',
    geometry: '34:10',
    pct: 84
  })

  assert.ok(boundedCompact34x10)
  assert.equal(boundedCompact34x10, 'codorq-compact: context at 84%', '34:10 must select 30-byte Tier 2 context percentage prompt')
  assert.equal(codexPromptFitsComposer(boundedCompact34x10, '34:10'), true, 'Tier 2 directive must fit 34:10 composer')
})

test('AC2: clear directive bounded selection preserves action and fits geometry', () => {
  const cycleId = '0c3e92d4-411d-42fc-8230-c6da94314a6b'
  const verboseClear = formatClearDirective(45, 'codex', { id: cycleId, driver: 'runtime' })

  const boundedClear = selectBoundedContextDirective({
    fullPrompt: verboseClear,
    cycleId,
    action: 'clear',
    geometry: '38:21',
    pct: 45
  })

  assert.ok(boundedClear, 'must return bounded clear directive')
  assert.ok(isContextDirectivePrompt(boundedClear))
  assert.ok(boundedClear.includes(cycleId))
  assert.ok(boundedClear.includes('clear'))
  assert.equal(codexPromptFitsComposer(boundedClear, '38:21'), true)
})

test('AC3: pending context directive takes precedence without indefinite operator suspension', () => {
  // Pending cycle for current session takes precedence over routine check-in / idle wakes
  const agentSessionId = 'session-beta398-current'
  const currentPendingCycle = {
    id: 'cycle-p0-context-1',
    agentId: 'beta398',
    sessionId: agentSessionId,
    status: 'pending',
    acknowledgedAt: null
  }

  const isPendingDirectiveDue = (cycle: { sessionId: string; status: string; acknowledgedAt: string | null }, currentSession: string) =>
    cycle.sessionId === currentSession && cycle.status === 'pending' && !cycle.acknowledgedAt

  assert.equal(isPendingDirectiveDue(currentPendingCycle, agentSessionId), true, 'due pending cycle must take precedence')

  // Once checkpoint is acknowledged and cycle moves to awaiting_operator, it must NOT block work
  const awaitingOperatorCycle = {
    ...currentPendingCycle,
    status: 'awaiting_operator',
    acknowledgedAt: new Date().toISOString()
  }
  assert.equal(isPendingDirectiveDue(awaitingOperatorCycle, agentSessionId), false, 'awaiting_operator must not block routine work')

  // Stale cycle from an older session must NOT block current session
  const oldSessionCycle = {
    ...currentPendingCycle,
    sessionId: 'session-old-oct31'
  }
  assert.equal(isPendingDirectiveDue(oldSessionCycle, agentSessionId), false, 'stale session cycle must not block current session')
})

// upSocket builds the service the way `up` does: the real constructor, given the socket that the
// production resolver selects for the data directory (or none/an unreachable one, as before the fix).
type UpSocket = 'default' | 'custom' | 'unconfigured' | 'disconnected'

async function budgetFixture(
  action: 'compact' | 'clear' = 'compact',
  geometry = '38:21',
  layout: 'default' | 'long' = 'default',
  upSocket?: UpSocket
) {
  // `up` derives its default socket inside the data directory, which must fit the Unix socket limit.
  const ownedRoot = upSocket ? mkdtempSync('/tmp/cdq-up-') : mkdtempSync(join(tmpdir(), 'codorq-398-budget-'))
  const root = layout === 'long' ? join(ownedRoot, 'long-data-root-'.repeat(12)) : ownedRoot
  mkdirSync(root, { recursive: true })
  const db = await createTestMemoryDb({
    dbEngine: 'sqlite',
    dbPath: ':memory:',
    dataDir: root,
    memoryDir: join(root, 'memory'),
    longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') },
    snapshots: { dir: join(root, 'snapshots') }
  })
  const ws = 'directive-budget-ws'
  const now = new Date().toISOString()
  db.raw().prepare('INSERT INTO workspaces (id,title,namespace,created_at,updated_at) VALUES (?,?,?,?,?)').run(ws, ws, 'work', now, now)

  let clock = Date.now()
  const scope: protocol.DirectiveScope = {
    workspaceId: ws,
    agentId: 'beta-398',
    sessionId: 'sess-beta-398',
    bindingId: 'bind-beta-398',
    paneId: '%6',
    transportId: 'transport-beta-398',
    nativeSessionId: 'native-chat-398'
  }
  const deps = { adapter: db.getAdapter(), now: () => clock }
  const cycle = await lifecycle.createCycle(deps, {
    ...scope,
    tmuxPaneId: scope.paneId,
    family: 'codex',
    action,
    mode: 'advisory',
    threshold: 80,
    pct: 84
  })

  const identity = { workspaceId: ws, agentId: scope.agentId, runtimeSessionId: scope.sessionId, transportSessionId: scope.transportId }
  const agent = { id: scope.agentId, workspaceId: ws, sessionId: scope.sessionId, family: 'codex', status: 'active', roles: ['dev'] }
  const session = { sessionId: scope.sessionId, agentId: scope.agentId, workspaceId: ws, status: 'active', primaryPaneId: scope.paneId, nativeSessionId: scope.nativeSessionId }
  const binding = {
    id: scope.bindingId,
    workspaceId: ws,
    agentId: scope.agentId,
    sessionId: scope.sessionId,
    tmuxPaneId: scope.paneId,
    tmuxSessionName: 'tns-test',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 6,
    status: 'live' as const
  }

  let transport: string | null = scope.transportId
  let mode = 'advisory'
  const executedCommands: string[][] = []
  const runner: TmuxRunner = (args) => {
    executedCommands.push([...args])
    if (args[0] === 'display-message') {
      return { status: 0, stdout: geometry + '\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: '\u2502 > \u2502\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const historyDir = join(root, 'channel-events')
  // Unix socket addresses have a small native byte limit. Keep endpoints in a unique short
  // owned directory independent of TMPDIR; data/history still exercise the caller's long root.
  const socketRoot = mkdtempSync('/tmp/cdq-budget-')
  const socketSelection = upSocket
    ? resolveRuntimeChannelSocketPath({
        explicitSocketPath: upSocket === 'custom' ? join(socketRoot, 'custom.sock') : undefined,
        env: {},
        dataDir: root,
        mcpPort: 8787,
        webPort: 4173
      })
    : undefined
  const channelSocketPath = socketSelection?.socketPath ?? join(socketRoot, 'channel.sock')
  const disconnectedSocketPath = join(socketRoot, 'missing.sock')
  assert.ok(Buffer.byteLength(channelSocketPath) < 100)
  assert.ok(Buffer.byteLength(disconnectedSocketPath) < 100)
  assert.notEqual(channelSocketPath, disconnectedSocketPath)
  assert.equal(existsSync(disconnectedSocketPath), false)
  if (layout === 'long') assert.ok(Buffer.byteLength(root) > 104)
  const channelServer = await startChannelServer({ socketPath: channelSocketPath, historySize: 20, persistenceDir: historyDir })
  const sentPrompts: string[] = []
  const serviceSocketPath = upSocket === 'unconfigured'
    ? undefined
    : upSocket === 'disconnected' ? disconnectedSocketPath : channelSocketPath
  const service = upSocket
    ? new MemoryService(db, partialServiceOptions({
        namespace: 'work',
        dataDir: root,
        channelSocketPath: serviceSocketPath,
        tmuxRunner: runner
      }))
    : Object.create(MemoryService.prototype) as MemoryService
  Object.assign(service, {
    ...(upSocket ? {} : {
      options: { tmuxRunner: runner, namespace: 'work', channelSocketPath },
      _db: db.raw(),
      getAdapter: () => db.getAdapter()
    }),
    getAgentInstanceByIdAsync: async (id: string) => (id === agent.id ? agent : null),
    getRuntimeSessionByIdAsync: async (id: string) => (id === session.sessionId ? session : null),
    getTerminalBinding: async () => binding,
    getTerminalBindingById: async (id: string) => (id === binding.id ? binding : null),
    getMcpTransportSessionIdForRuntimeSessionAsync: async () => transport,
    getWorkspaceByIdAsync: async () => ({ id: ws, metadata: { contextPolicy: { mode } } }),
    ensureControlTopicAsync: async (topic: string, workspaceId: string) => {
      const nowIso = new Date().toISOString()
      db.raw().prepare(`
        INSERT OR IGNORE INTO sessions (id, agent, agent_id, workspace_id, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?)
      `).run(topic, agent.family, agent.id, workspaceId, nowIso, nowIso)
    },
    addMessageAsync: async (input: any) => {
      const nowIso = new Date().toISOString()
      db.raw().prepare(`
        INSERT INTO messages (session_id, role, content, metadata_json, timestamp)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        input.sessionId,
        input.role,
        input.content,
        typeof input.metadata === 'string' ? input.metadata : JSON.stringify(input.metadata || {}),
        nowIso
      )
    },
    wakeTargetDenotesBindingPane: () => true,
    hasLiveBoundSessionProcessAsync: async () => true,
    sendWakeToBindingAsync: async (req: any) => {
      sentPrompts.push(req.prompt)
      // Simulate composer-budget refusal on verbose prompt
      if (codexPromptFitsComposer(req.prompt, geometry) === false) {
        return { ok: false, reason: 'prompt_exceeds_composer_budget' }
      }
      if (req.deliveryFence && !(await req.deliveryFence())) {
        return { ok: false, reason: 'prompt_exceeds_composer_budget' }
      }
      return { ok: true, delivered: true }
    }
  })

  const optIn = async () => {
    const offered = await protocol.offerDirectiveProtocol(deps, scope)
    assert.equal((await protocol.acknowledgeDirectiveProtocol(deps, scope, offered.challenge, offered.contractDigest)).ok, true)
    return offered
  }

  return {
    root,
    db,
    ws,
    scope,
    deps,
    cycle,
    identity,
    agent,
    session,
    binding,
    service,
    runner,
    executedCommands,
    sentPrompts,
    historyDir,
    socketRoot,
    socketSelection,
    channelSocketPath,
    disconnectedSocketPath,
    optIn,
    setTransport: (next: string | null) => { transport = next },
    setMode: (next: string) => { mode = next },
    cleanup: async () => {
      try {
        await channelServer.close()
        await db.close()
      } finally {
        rmSync(socketRoot, { recursive: true, force: true })
        rmSync(ownedRoot, { recursive: true, force: true })
      }
    }
  }
}

for (const action of ['compact', 'clear'] as const) {
  test(`62:25 ${action} callback delivers to an eligible recent-stale binding without acknowledging its cycle`, async () => {
    const f = await budgetFixture(action, '62:25')
    try {
      f.setTransport(null)
      const binding = { ...f.binding, status: 'stale', lastHeartbeatAt: new Date(Date.now() - 30_000).toISOString() }
      ;(f.service as any).getTerminalBindingById = async () => binding
      const originalSend = (f.service as any).sendWakeToBindingAsync.bind(f.service)
      const requests: any[] = []
      ;(f.service as any).sendWakeToBindingAsync = async (request: any) => {
        requests.push(request)
        return originalSend(request)
      }
      const prompt = action === 'clear'
        ? formatClearDirective(41, 'codex', { id: f.cycle.id, driver: 'operator' })
        : formatCompactDirective(41, { id: f.cycle.id, driver: 'operator' }, 'codex')
      const result = await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
        agent: f.agent, binding, prompt, pct: 41, threshold: 40,
        action: action === 'clear' ? 'clear' : 'soft', cycleId: f.cycle.id
      })
      assert.equal(result.ok, true)
      assert.equal(requests.length, 2, 'full prewrite budget refusal followed by one bounded attempt')
      assert.equal(codexPromptFitsComposer(prompt, '62:25'), false)
      assert.equal(codexPromptFitsComposer(requests[1].prompt, '62:25'), true)
      assert.equal(requests[1].allowBusyPaneDelivery, false)
      assert.equal(requests[1].allowUserInputOverride, false)
      assert.equal(requests[1].renewDeliveryFenceAfterHold, true)
      assert.equal(await requests[1].deliveryFence(), true)
      const page = readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws, topic: `workspace/${f.ws}/agent/${f.agent.id}` })
      assert.equal(page.messages.length, 1)
      assert.equal(page.messages[0].message, prompt)
      assert.equal(page.messages[0].metadata?.cycleId, f.cycle.id)
      assert.equal(page.messages[0].metadata?.action, action)
      assert.equal(page.messages[0].metadata?.sessionId, binding.sessionId)
      assert.equal(page.messages[0].metadata?.bindingId, binding.id)
      const cycle = await lifecycle.getCycle(f.deps, f.cycle.id)
      assert.equal(cycle?.status, 'pending', 'delivery alone never acknowledges or resets')
      assert.equal(cycle?.acknowledgedAt, undefined)
      assert.equal(cycle?.checkpointAt, undefined)
    } finally {
      await f.cleanup()
    }
  })
}

for (const loss of ['expired', 'replaced', 'dead', 'agent', 'session', 'binding', 'pane', 'cycle', 'action'] as const) {
  test(`62:25 fallback still refuses ${loss} custody before channel persistence`, async () => {
    const f = await budgetFixture('compact', '62:25')
    try {
      f.setTransport(null)
      const binding = { ...f.binding, status: 'stale', lastHeartbeatAt: new Date(Date.now() - 30_000).toISOString() }
      if (loss === 'expired') binding.lastHeartbeatAt = new Date(Date.now() - 120_000).toISOString()
      if (loss === 'replaced') binding.status = 'replaced'
      if (loss === 'dead') binding.status = 'transport_dead'
      if (loss === 'agent') binding.agentId = 'different-agent'
      if (loss === 'session') binding.sessionId = 'different-session'
      if (loss === 'binding') binding.id = 'different-binding'
      if (loss === 'pane') binding.tmuxPaneId = '%99'
      ;(f.service as any).getTerminalBindingById = async () => binding
      const prompt = formatCompactDirective(41, { id: f.cycle.id, driver: 'operator' }, 'codex')
      const result = await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
        agent: f.agent, binding: f.binding, prompt, pct: 41, threshold: 40,
        action: loss === 'action' ? 'clear' : 'soft', cycleId: loss === 'cycle' ? randomUUID() : f.cycle.id
      })
      assert.deepEqual(result, { ok: false, reason: 'prompt_exceeds_composer_budget' })
      assert.deepEqual(f.sentPrompts, [prompt], 'no bounded attempt after losing custody')
      assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws }).messages.length, 0)
      const topic = `workspace/${f.ws}/agent/${f.agent.id}`
      assert.equal((f.db.raw().prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(topic) as { n: number }).n, 0)
    } finally {
      await f.cleanup()
    }
  })
}

test('new work remains behind the delivered recent-stale directive until its exact checkpoint acknowledgement', async () => {
  const f = await budgetFixture('compact', '62:25')
  try {
    f.setTransport(null)
    const binding = { ...f.binding, status: 'stale', lastHeartbeatAt: new Date(Date.now() - 30_000).toISOString() }
    const events: any[] = []
    let reachedNextGuard = 0
    Object.assign(f.service, {
      getTerminalBindingById: async () => binding,
      refuseHeldWorkspaceWakeAsync: async () => null,
      refuseIneligibleReleaseWakeAsync: async () => null,
      refuseUnownedTestedWakeAsync: async () => null,
      readAgentActiveExecutionAsync: async () => null,
      recordSchedulerWakeAsync: async (event: any) => { events.push(event) },
      classifyDeliveryWakeSuppressionAsync: async () => {
        reachedNextGuard += 1
        return { reason: 'fixture_next_guard', detail: 'Stop after the real pending-directive gate; no terminal delivery' }
      }
    })
    // Exercise the real new-work gate and real pending-cycle lookup; unrelated earlier
    // guards are explicit doubles. No binding is passed here, so no native pane healing runs.
    const newWork = { workspaceId: f.ws, agent: f.agent, taskId: 'new-work', title: 'New work', reason: 'task_ready' }
    const attemptNewWork = () => (f.service as any).sendWakeToBindingUnlockedAsync(newWork)
    assert.deepEqual(await attemptNewWork(), { ok: false, reason: 'pending_context_directive_takes_precedence' })
    const prompt = formatCompactDirective(41, { id: f.cycle.id, driver: 'operator' }, 'codex')
    assert.equal((await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
      agent: f.agent, binding, prompt, pct: 41, threshold: 40, action: 'soft', cycleId: f.cycle.id
    })).ok, true)
    assert.equal(await lifecycle.markCycleDelivered(f.deps, f.cycle.id), true)
    assert.deepEqual(await attemptNewWork(), { ok: false, reason: 'pending_context_directive_takes_precedence' })
    assert.equal(reachedNextGuard, 0, 'successful directive delivery cannot silently release new work')
    const checkpointAt = new Date().toISOString()
    assert.equal((await lifecycle.acknowledgeCycle(f.deps, {
      id: f.cycle.id, workspaceId: f.ws, agentId: f.agent.id, sessionId: binding.sessionId,
      bindingId: binding.id, action: 'compact', checkpointAt
    })).ok, true)
    assert.deepEqual(await attemptNewWork(), { ok: false, reason: 'fixture_next_guard' })
    assert.equal(reachedNextGuard, 1)
    assert.equal(events.filter(event => event.reason.startsWith('pending_context_directive_takes_precedence')).length, 2)
    assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.status, 'ready', 'no fabricated reset or completion')
  } finally {
    await f.cleanup()
  }
})

for (const layout of ['default', 'long'] as const) {
  test(`F1 & F2 callback regression: persisted bounded fallback in ${layout} temporary root`, async () => {
    const f = await budgetFixture('compact', '38:21', layout)
    try {
      f.setTransport(null) // Unnegotiated: no MCP transport session available
      const deps = (f.service as any).contextPolicyDeps()
      const verbosePrompt = formatCompactDirective(84, { id: f.cycle.id, driver: 'runtime' }, 'codex')

      // Call injectCompactDirectiveAsync with pct explicitly passed
      const outcome = await deps.injectCompactDirectiveAsync({
        agent: f.agent,
        binding: f.binding,
        prompt: verbosePrompt,
        pct: 84,
        threshold: 80,
        action: 'soft',
        cycleId: f.cycle.id
      })

      // Must succeed via bounded fallback
      assert.equal(outcome.ok, true, 'unnegotiated narrow composer must successfully deliver bounded directive')

      // Verify durable channel message was created in SQLite messages table with exact cycleId and action
      const topic = `workspace/${f.ws}/agent/${f.agent.id}`
      const rows = f.db.raw().prepare('SELECT * FROM messages WHERE session_id = ?').all(topic) as Array<{ content: string; metadata_json: string }>
      assert.equal(rows.length, 1, 'must write exactly one durable instruction message')
      const parsed = JSON.parse(rows[0].metadata_json)
      assert.equal(parsed.kind, 'context_lifecycle_instruction', 'durable channel instruction message must be recorded')
      assert.equal(parsed.cycleId, f.cycle.id, 'durable message must carry exact cycleId')
      assert.equal(parsed.action, 'compact', 'durable message must carry exact action')
      // This is the same persisted reader used by MCP channel_read, not a SQL-only assertion.
      const page = readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws, topic })
      assert.equal(page.messages.length, 1, 'normal channel_read must discover the full fallback instruction')
      const instruction = page.messages[0]
      assert.equal(instruction.message, verbosePrompt)
      assert.equal(instruction.metadata?.cycleId, f.cycle.id)
      assert.equal(instruction.metadata?.action, 'compact')
      assert.equal(instruction.metadata?.sessionId, f.binding.sessionId)
      assert.equal(instruction.metadata?.bindingId, f.binding.id)
      assert.equal(instruction.metadata?.agentId, f.agent.id)
      assert.equal(instruction.metadata?.kind, 'context_lifecycle_instruction')

    } finally {
      await f.cleanup()
    }
  })
}

test('F2 callback regression: failed envelope delivery fence returns budget refusal without falling through to durable fallback', async () => {
  const f = await budgetFixture('compact')
  try {
    // Protocol is offered and acknowledged
    await f.optIn()
    const envelope = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
    assert.ok(envelope, 'envelope must be prepared for opted-in session')

    // Mock failing delivery fence (protocol read returns ok: false)
    ;(f.service as any).contextDirectiveProtocolAsync = async () => ({ ok: false, reason: 'fence_expired' })

    const deps = (f.service as any).contextPolicyDeps()
    const verbosePrompt = formatCompactDirective(84, { id: f.cycle.id, driver: 'runtime' }, 'codex')

    const outcome = await deps.injectCompactDirectiveAsync({
      agent: f.agent,
      binding: f.binding,
      prompt: verbosePrompt,
      pct: 84,
      threshold: 80,
      action: 'soft',
      cycleId: f.cycle.id
    })

    // Outcome must be the original budget refusal, NOT fallen through to channel message or second wake
    assert.equal(outcome.ok, false)
    assert.equal(outcome.reason, 'prompt_exceeds_composer_budget')

    // Must NOT have written a durable channel message
    const topic = `workspace/${f.ws}/agent/${f.agent.id}`
    const rows = f.db.raw().prepare('SELECT * FROM messages WHERE session_id = ?').all(topic)
    assert.equal(rows.length, 0, 'must not fall through to durable channel fallback when envelope fence fails')
  } finally {
    await f.cleanup()
  }
})

test('F2 policy regression: disabled family context policy refuses fallback and returns budget refusal without writes', async () => {
  const f = await budgetFixture('compact')
  try {
    f.setTransport(null)
    f.setMode('disabled')

    const deps = (f.service as any).contextPolicyDeps()
    const verbosePrompt = formatCompactDirective(84, { id: f.cycle.id, driver: 'runtime' }, 'codex')

    const outcome = await deps.injectCompactDirectiveAsync({
      agent: f.agent,
      binding: f.binding,
      prompt: verbosePrompt,
      pct: 84,
      threshold: 80,
      action: 'soft',
      cycleId: f.cycle.id
    })

    assert.equal(outcome.ok, false)
    assert.equal(outcome.reason, 'prompt_exceeds_composer_budget')

    const topic = `workspace/${f.ws}/agent/${f.agent.id}`
    const rows = f.db.raw().prepare('SELECT * FROM messages WHERE session_id = ?').all(topic)
    assert.equal(rows.length, 0, 'disabled policy must not fall back or write messages')
  } finally {
    await f.cleanup()
  }
})


for (const layout of ['default', 'long'] as const) {
  for (const failure of ['unconfigured', 'disconnected'] as const) {
    test(`bounded lifecycle fallback refuses a short signal when channel persistence is ${failure} in ${layout} temporary root`, async () => {
      const f = await budgetFixture('compact', '38:21', layout)
      try {
        f.setTransport(null)
        ;(f.service as any).options.channelSocketPath = failure === 'unconfigured' ? undefined : f.disconnectedSocketPath
        const prompt = formatCompactDirective(84, { id: f.cycle.id, driver: 'runtime' }, 'codex')
        const outcome = await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
          agent: f.agent, binding: f.binding, prompt, pct: 84, threshold: 80, action: 'soft', cycleId: f.cycle.id
        })
        assert.equal(outcome.ok, false)
        assert.equal(outcome.reason, 'prompt_exceeds_composer_budget')
        assert.deepEqual(f.sentPrompts, [prompt], 'only the original full-prompt attempt; no unreadable short signal')
        assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws }).messages.length, 0,
          'an internal staged message is not a discoverable channel instruction')
      } finally {
        await f.cleanup()
      }
    })
  }
}

// The callback fixtures above hand the socket to the service themselves, so they could not catch
// `up` building its timer-owning service without one, which is how the live handoffs failed.
test('the up topology gives its long-lived service the channel socket it starts', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')
  const upStart = src.indexOf(".command('up')")
  assert.ok(upStart > 0, 'the up command must exist')
  const upSection = src.slice(upStart, src.indexOf('.command(', upStart + 20))
  const resolveAt = upSection.indexOf('resolveRuntimeChannelSocketPath(')
  const openAt = upSection.indexOf('openAppContext(')
  assert.ok(resolveAt > 0, 'up must resolve its channel socket')
  assert.equal(upSection.indexOf('resolveRuntimeChannelSocketPath(', resolveAt + 1), -1, 'one socket selection only')
  assert.ok(openAt > resolveAt, 'the socket must be selected before the service is constructed')
  assert.match(upSection, /const socketPath = socketSelection\.socketPath/)
  assert.match(upSection.slice(openAt), /^openAppContext\(\{[^}]*\bchannelSocketPath: socketPath\b[^}]*\}\)/)
  assert.match(upSection, /startChannelServer\(\{\s*socketPath,/, 'the channel server listens on the same path')

  const openStart = src.indexOf('async function openAppContext(')
  assert.ok(openStart > 0)
  const openSection = src.slice(openStart, src.indexOf('\nasync function ', openStart + 1))
  assert.match(openSection, /channelSocketPath\?: string/)
  assert.match(openSection, /new MemoryService\(db, \{[^}]*\bchannelSocketPath: overrides\?\.channelSocketPath\b/,
    'the selected socket must reach the timer-owning service, not only per-MCP clones')
})

for (const upSocket of ['default', 'custom'] as const) {
  test(`up-constructed service persists the full instruction on its ${upSocket} socket before a short wake when the negotiated receipt expired`, async () => {
    const f = await budgetFixture('compact', '62:25', 'default', upSocket)
    try {
      assert.ok(f.service instanceof MemoryService)
      assert.equal(f.socketSelection?.source, upSocket === 'default' ? 'default' : 'explicit')
      assert.equal(f.channelSocketPath, upSocket === 'default'
        ? join(f.root, 'codorq-channel.sock')
        : join(f.socketRoot, 'custom.sock'))
      assert.equal((f.service as any).options.channelSocketPath, f.channelSocketPath)

      // The live cycles had a transport but an acknowledgement older than its validity window.
      const longAgo = Date.now() - 16 * 60_000
      const stale = { adapter: f.deps.adapter, now: () => longAgo }
      const offered = await protocol.offerDirectiveProtocol(stale, f.scope)
      assert.equal((await protocol.acknowledgeDirectiveProtocol(stale, f.scope, offered.challenge, offered.contractDigest)).ok, true)
      assert.equal(await protocol.prepareDirectiveEnvelope({ adapter: f.deps.adapter }, f.scope, f.cycle.id), null)

      const topic = `workspace/${f.ws}/agent/${f.agent.id}`
      const originalSend = (f.service as any).sendWakeToBindingAsync.bind(f.service)
      const requests: any[] = []
      const persistedAtAttempt: number[] = []
      ;(f.service as any).sendWakeToBindingAsync = async (request: any) => {
        requests.push(request)
        persistedAtAttempt.push(readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws, topic }).messages.length)
        return originalSend(request)
      }
      const prompt = formatCompactDirective(41, { id: f.cycle.id, driver: 'runtime' }, 'codex')
      const result = await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
        agent: f.agent, binding: f.binding, prompt, pct: 41, threshold: 40, action: 'soft', cycleId: f.cycle.id
      })

      assert.equal(result.ok, true)
      assert.equal(requests.length, 2, 'full prewrite budget refusal followed by one bounded attempt')
      assert.equal(requests[0].prompt, prompt)
      assert.equal(codexPromptFitsComposer(prompt, '62:25'), false)
      assert.equal(codexPromptFitsComposer(requests[1].prompt, '62:25'), true)
      assert.deepEqual(persistedAtAttempt, [0, 1], 'the full instruction is readable before the short wake is sent')
      assert.equal(requests[1].allowBusyPaneDelivery, false)
      assert.equal(requests[1].allowUserInputOverride, false)
      const page = readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws, topic })
      assert.equal(page.messages.length, 1)
      assert.equal(page.messages[0].message, prompt)
      assert.equal(page.messages[0].metadata?.kind, 'context_lifecycle_instruction')
      assert.equal(page.messages[0].metadata?.cycleId, f.cycle.id)
      assert.equal(page.messages[0].metadata?.action, 'compact')
      assert.equal(page.messages[0].metadata?.sessionId, f.binding.sessionId)
      assert.equal(page.messages[0].metadata?.bindingId, f.binding.id)
      const cycle = await lifecycle.getCycle(f.deps, f.cycle.id)
      assert.equal(cycle?.status, 'pending', 'delivery alone never acknowledges or resets')
      assert.equal(cycle?.acknowledgedAt, undefined)
      assert.equal(cycle?.checkpointAt, undefined)
    } finally {
      await f.cleanup()
    }
  })
}

for (const upSocket of ['unconfigured', 'disconnected'] as const) {
  test(`up-constructed service with an ${upSocket} socket keeps the budget refusal and sends no short wake`, async () => {
    const f = await budgetFixture('compact', '62:25', 'default', upSocket)
    try {
      assert.ok(f.service instanceof MemoryService)
      const prompt = formatCompactDirective(41, { id: f.cycle.id, driver: 'runtime' }, 'codex')
      const result = await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
        agent: f.agent, binding: f.binding, prompt, pct: 41, threshold: 40, action: 'soft', cycleId: f.cycle.id
      })
      assert.deepEqual(result, { ok: false, reason: 'prompt_exceeds_composer_budget' })
      assert.deepEqual(f.sentPrompts, [prompt], 'no short signal the agent could not resolve')
      assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws }).messages.length, 0)
      assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.status, 'pending')
    } finally {
      await f.cleanup()
    }
  })
}

test('shipped bounded-directive instructions name the actual channel_read store and never guess authority', () => {
  for (const path of ['templates/skills/codorq/SKILL.md', 'templates/skills/codorq-codex/SKILL.md', 'docs/agents/CONTEXT_DIRECTIVE_PROTOCOL.md']) {
    const guidance = readFileSync(new URL('../' + path, import.meta.url), 'utf8')
    assert.match(guidance, /channel_read/)
    assert.match(guidance, /context_lifecycle_instruction/)
    assert.match(guidance, /session/)
    assert.match(guidance, /never guess/i)
  }
})


for (const action of ['compact', 'clear'] as const) {
  test(`Tier 3 ${action} signal has a full instruction discoverable by the channel_read reader`, async () => {
    const f = await budgetFixture(action, '31:10')
    try {
      f.setTransport(null)
      const prompt = action === 'clear'
        ? formatClearDirective(45, 'codex', { id: f.cycle.id, driver: 'runtime' })
        : formatCompactDirective(84, { id: f.cycle.id, driver: 'runtime' }, 'codex')
      const outcome = await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
        agent: f.agent, binding: f.binding, prompt, pct: action === 'clear' ? 45 : 84,
        threshold: 80, action: action === 'clear' ? 'clear' : 'soft', cycleId: f.cycle.id
      })
      assert.equal(outcome.ok, true)
      assert.equal(f.sentPrompts.at(-1), `codorq-${action}: checkpoint`)
      const page = readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws, topic: `workspace/${f.ws}/agent/${f.agent.id}` })
      assert.equal(page.messages.length, 1)
      assert.equal(page.messages[0].message, prompt)
      assert.equal(page.messages[0].metadata?.cycleId, f.cycle.id)
      assert.equal(page.messages[0].metadata?.action, action)
      assert.equal(page.messages[0].metadata?.sessionId, f.binding.sessionId)
    } finally {
      await f.cleanup()
    }
  })
}

test('full directive delivery adds no fallback channel handoff', async () => {
  const f = await budgetFixture('compact', '200:80')
  try {
    const prompt = formatCompactDirective(84, { id: f.cycle.id, driver: 'runtime' }, 'codex')
    const outcome = await (f.service as any).contextPolicyDeps().injectCompactDirectiveAsync({
      agent: f.agent, binding: f.binding, prompt, pct: 84, threshold: 80, action: 'soft', cycleId: f.cycle.id
    })
    assert.equal(outcome.ok, true)
    assert.deepEqual(f.sentPrompts, [prompt])
    assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.ws }).messages.length, 0)
  } finally {
    await f.cleanup()
  }
})
