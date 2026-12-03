process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import * as protocol from '../src/core/context-directive-protocol.js'
import { formatCompactDirective, formatClearDirective, type ContextPolicyDeps } from '../src/core/context-policy.js'
import { sendTextToTargetWithEnterVerification, TmuxDeliveryFailed, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'

const WS = 'directive-private'
async function fixture(ctx: TestContext, action: 'compact' | 'clear' = 'compact') {
  const root = mkdtempSync(join(tmpdir(), 'codorq-398-directive-'))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  ctx.after(async () => { try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) } })
  db = await createTestMemoryDb({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir: root,
    memoryDir: join(root, 'memory'), longTermMemoryPath: join(root, 'MEMORY.md'),
    events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  const now = new Date().toISOString()
  db.raw().prepare('INSERT INTO workspaces (id,title,namespace,created_at,updated_at) VALUES (?,?,?,?,?)').run(WS, WS, 'work', now, now)
  let clock = Date.now()
  const scope: protocol.DirectiveScope = { workspaceId: WS, agentId: 'private-agent', sessionId: 'private-session',
    bindingId: 'private-binding', paneId: '%990398', transportId: 'private-transport', nativeSessionId: 'private-native-chat' }
  const deps = { adapter: db.getAdapter(), now: () => clock }
  const cycle = await lifecycle.createCycle(deps, { ...scope, tmuxPaneId: scope.paneId,
    family: 'codex', action, mode: 'advisory', threshold: 75, pct: 85 })
  const identity = { workspaceId: WS, agentId: scope.agentId, runtimeSessionId: scope.sessionId, transportSessionId: scope.transportId }
  const agent = { id: scope.agentId, workspaceId: WS, sessionId: scope.sessionId, family: 'codex', status: 'active', roles: ['dev'] }
  const session = { sessionId: scope.sessionId, agentId: scope.agentId, workspaceId: WS, status: 'active', primaryPaneId: scope.paneId, nativeSessionId: scope.nativeSessionId }
  const binding = { id: scope.bindingId, workspaceId: WS, agentId: scope.agentId, sessionId: scope.sessionId,
    tmuxPaneId: scope.paneId, tmuxSessionName: 'tns-directive-private', tmuxWindowIndex: 0, tmuxPaneIndex: 1, status: 'live' }
  let transport = scope.transportId
  let mode = 'advisory'
  // Actual public/private method bodies with explicit database/identity doubles;
  // MemoryService constructor/init and native host readers are never started.
  const service = Object.create(MemoryService.prototype) as MemoryService
  Object.assign(service, { options: {}, getAdapter: () => db!.getAdapter(), getAgentInstanceByIdAsync: async () => agent,
    getRuntimeSessionByIdAsync: async () => session, getTerminalBinding: async () => binding,
    getMcpTransportSessionIdForRuntimeSessionAsync: async () => transport,
    getWorkspaceByIdAsync: async () => ({ id: WS, metadata: { contextPolicy: { mode } } }) })
  const optIn = async () => {
    const offered = await protocol.offerDirectiveProtocol(deps, scope)
    assert.equal((await protocol.acknowledgeDirectiveProtocol(deps, scope, offered.challenge, offered.contractDigest)).ok, true)
    return offered
  }
  return { root, db, scope, deps, cycle, identity, agent, session, binding, service, optIn,
    advance: (ms: number) => { clock += ms }, now: () => clock,
    setTransport: (next: string) => { transport = next }, setMode: (next: string) => { mode = next } }
}

for (const action of ['compact', 'clear'] as const) {
  test(`legacy ${action} cannot create an envelope without explicit protocol ACK`, async ctx => {
    const f = await fixture(ctx, action)
    Object.assign(f.agent, { metadata: { directiveProtocol: protocol.DIRECTIVE_PROTOCOL, loaded: true } })
    assert.equal(await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id), null)
    await protocol.offerDirectiveProtocol(f.deps, f.scope)
    assert.equal(await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id), null)
    const cycle = await lifecycle.getCycle(f.deps, f.cycle.id)
    assert.equal(cycle?.status, 'pending')
    assert.equal(cycle?.acknowledgedAt, undefined)
  })

  test(`explicit ${action} offer/ACK yields one exact envelope and preserves full UUID one-use checkpoint semantics`, async ctx => {
    const f = await fixture(ctx, action)
    const offered = await f.optIn()
    assert.ok(offered.instructions.includes('capture_checkpoint'))
    const first = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
    const again = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
    assert.ok(first)
    assert.deepEqual(again, first)
    assert.equal(first.prompt, `codorq-${action}: @${first.selector}`)
    assert.ok(!first.prompt.includes(f.cycle.id), 'the selector is not a truncated UUID')
    f.setMode('automatic') // A current automatic policy cannot upgrade advisory issuance.
    const result = await f.service.contextDirectiveProtocolAsync({ ...f.identity, operation: 'read', selector: first.selector, action })
    assert.equal(result.ok, true)
    if (!('envelope' in result) || !result.envelope) throw new Error('Expected exact envelope')
    assert.equal(result.envelope.contextLifecycleCycleId, f.cycle.id)
    assert.equal(result.envelope.contextLifecycleAction, action)
    assert.equal(result.envelope.issuedMode, 'advisory')
    assert.equal(result.envelope.driver, 'operator')
    assert.match(result.envelope.instructions, /perAgentCheckpoint written and contextLifecycle ready/)
    assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.acknowledgedAt, undefined, 'reading never acknowledges')
    const checkpointAt = new Date().toISOString()
    const ackInput = { id: f.cycle.id, workspaceId: WS, agentId: f.scope.agentId, sessionId: f.scope.sessionId,
      bindingId: f.scope.bindingId, action, checkpointAt }
    const wrong = await lifecycle.acknowledgeCycle(f.deps, { ...ackInput, action: action === 'clear' ? 'compact' : 'clear' })
    assert.equal(wrong.ok, false)
    assert.equal((await lifecycle.acknowledgeCycle(f.deps, ackInput)).ok, true)
    assert.equal((await lifecycle.acknowledgeCycle(f.deps, ackInput)).ok, false)
    assert.equal(await protocol.readDirectiveEnvelope(f.deps, f.scope, first.selector, action), null)
    assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.mode, 'advisory')
  })
}

for (const bad of ['digest', 'challenge', 'expired-offer', 'replayed-ack'] as const) {
  test(`protocol rejects ${bad} without enabling legacy shorthand`, async ctx => {
    const f = await fixture(ctx)
    const offer = await protocol.offerDirectiveProtocol(f.deps, f.scope)
    if (bad === 'expired-offer') f.advance(5 * 60_000)
    if (bad === 'replayed-ack') assert.equal((await protocol.acknowledgeDirectiveProtocol(f.deps, f.scope, offer.challenge, offer.contractDigest)).ok, true)
    const ack = await protocol.acknowledgeDirectiveProtocol(f.deps, f.scope,
      bad === 'challenge' ? '0'.repeat(36) : offer.challenge, bad === 'digest' ? '0'.repeat(64) : offer.contractDigest)
    assert.equal(ack.ok, false)
    if (bad !== 'replayed-ack') assert.equal(await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id), null)
  })
}

for (const field of ['workspaceId', 'agentId', 'sessionId', 'bindingId', 'paneId', 'transportId', 'nativeSessionId'] as const) {
  test(`an envelope is not readable from a foreign ${field}`, async ctx => {
    const f = await fixture(ctx)
    await f.optIn()
    const e = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
    assert.ok(e)
    const foreign = { ...f.scope, [field]: 'foreign' }
    assert.equal(await protocol.readDirectiveEnvelope(f.deps, foreign, e.selector, 'compact'), null)
    assert.equal(await protocol.prepareDirectiveEnvelope(f.deps, foreign, f.cycle.id), null)
  })
}

test('expiry, explicit contract reload and verified reset revoke old handles, not newer offers', async ctx => {
  const f = await fixture(ctx)
  await f.optIn()
  const e = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
  assert.ok(e)
  f.advance(15 * 60_000)
  assert.equal(await protocol.readDirectiveEnvelope(f.deps, f.scope, e.selector, 'compact'), null)
  await f.optIn()
  assert.equal(await protocol.readDirectiveEnvelope(f.deps, f.scope, e.selector, 'compact'), null)
  const newer = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
  assert.ok(newer)
  const resetAt = new Date(f.now()).toISOString()
  await protocol.revokeDirectiveProtocols(f.deps, f.scope, resetAt)
  assert.equal(await protocol.readDirectiveEnvelope(f.deps, f.scope, newer.selector, 'compact'), null)
  f.advance(1)
  await f.optIn()
  const current = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
  assert.ok(current)
  await protocol.revokeDirectiveProtocols(f.deps, f.scope, resetAt)
  assert.ok(await protocol.readDirectiveEnvelope(f.deps, f.scope, current.selector, 'compact'), 'old boundary replay cannot revoke later explicit load')
})

test('exact selector/action lookup refuses missing, wrong-action and colliding envelopes', async ctx => {
  const f = await fixture(ctx)
  await f.optIn()
  const deps = { ...f.deps, selector: () => 'same0000' }
  const first = await protocol.prepareDirectiveEnvelope(deps, f.scope, f.cycle.id)
  assert.ok(first)
  assert.equal(await protocol.readDirectiveEnvelope(deps, f.scope, first.selector, 'clear'), null)
  assert.equal(await protocol.readDirectiveEnvelope(deps, f.scope, 'missing0', 'compact'), null)
  const secondCycle = await lifecycle.createCycle(f.deps, { workspaceId: WS, agentId: f.scope.agentId, sessionId: f.scope.sessionId,
    bindingId: f.scope.bindingId, tmuxPaneId: f.scope.paneId, family: 'codex', action: 'compact', mode: 'advisory', threshold: 75, pct: 85 })
  assert.equal(await protocol.prepareDirectiveEnvelope(deps, f.scope, secondCycle.id), null, 'bounded collision does not pick another cycle')
  assert.equal((await protocol.readDirectiveEnvelope(deps, f.scope, first.selector, 'compact'))?.contextLifecycleCycleId, f.cycle.id)
})

for (const changed of ['transport', 'native-chat', 'disabled-policy'] as const) {
  test(`actual own-session service read refuses a changed ${changed}`, async ctx => {
    const f = await fixture(ctx)
    await f.optIn()
    const e = await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id)
    assert.ok(e)
    if (changed === 'transport') f.setTransport('rebound-transport')
    if (changed === 'native-chat') f.session.nativeSessionId = 'new-chat'
    if (changed === 'disabled-policy') f.setMode('disabled')
    const read = await f.service.contextDirectiveProtocolAsync({ ...f.identity, operation: 'read', selector: e.selector, action: 'compact' })
    assert.equal(read.ok, false)
  })
}

function composer(width: number, height: number, initial = '', busy = false) {
  const writes: string[][] = []
  let text = initial
  let submitted = false
  const runner: TmuxRunner = args => {
    let stdout = ''
    if (args.includes('#{pane_width}:#{pane_height}')) stdout = `${width}:${height}`
    if (args[0] === 'set-buffer') { text = args.at(-1)!; writes.push([...args]) }
    if (args[0] === 'paste-buffer') writes.push([...args])
    if (args[0] === 'send-keys') { writes.push([...args]); submitted = true }
    if (args[0] === 'capture-pane') stdout = [submitted || busy ? '• Working (1s • esc to interrupt)' : 'Worked for 1m', '',
      `› ${submitted ? 'Ask Codex to do anything' : text}`, '', '  GPT-6.1-Sol · Context 85% used', '  ? for shortcuts', ''].join('\n')
    return { status: 0, stdout, stderr: '' }
  }
  return { runner, writes }
}

for (const [width, height, action, fits] of [[32, 10, 'compact', true], [80, 24, 'clear', true], [59, 25, 'compact', true], [32, 9, 'compact', false]] as const) {
  test(`actual policy callback falls back only after no-write budget refusal at ${width}x${height}, ${action}`, async ctx => {
    const f = await fixture(ctx, action)
    const c = composer(width, height)
    const requests: Array<{ prompt?: string; allowBusyPaneDelivery?: boolean; allowUserInputOverride?: boolean }> = []
    Object.assign(f.service, { sendWakeToBindingAsync: async (input: { prompt: string; allowBusyPaneDelivery?: boolean; allowUserInputOverride?: boolean; deliveryFence?: () => Promise<boolean> }) => {
      requests.push(input)
      if (input.deliveryFence && !await input.deliveryFence()) return { ok: false, reason: 'delivery_fence_refused' }
      try {
        sendTextToTargetWithEnterVerification(f.scope.paneId, input.prompt, c.runner,
          { family: 'codex', settleMs: 0, refuseSubmitWhileBusy: true, processLister: () => [] })
        return { ok: true }
      } catch (error) {
        if (error instanceof TmuxDeliveryFailed) return { ok: false, reason: error.diagnostic.reason }
        throw error
      }
    } })
    const deps = (f.service as unknown as { contextPolicyDeps(): ContextPolicyDeps }).contextPolicyDeps()
    const prompt = action === 'clear' ? formatClearDirective(85, 'codex', { id: f.cycle.id, driver: 'operator' })
      : formatCompactDirective(85, { id: f.cycle.id, driver: 'operator' }, 'codex')
    const input = { agent: f.agent, binding: f.binding, prompt, cycleId: f.cycle.id, pct: 85, threshold: 75, action: action === 'clear' ? 'clear' as const : 'soft' as const }
    // Explicit structural doubles; actual native process/MCP transport qualification is separate.
    const legacy = await deps.injectCompactDirectiveAsync(input as Parameters<ContextPolicyDeps['injectCompactDirectiveAsync']>[0])
    assert.equal(legacy.ok, false)
    assert.deepEqual(c.writes, [])
    await f.optIn()
    requests.length = 0
    const result = await deps.injectCompactDirectiveAsync(input as Parameters<ContextPolicyDeps['injectCompactDirectiveAsync']>[0])
    assert.equal(result.ok, fits)
    assert.equal(requests.length, 2)
    assert.ok(requests[1].prompt?.startsWith(`codorq-${action}: @`))
    assert.equal(requests[1].allowBusyPaneDelivery, false)
    assert.equal(requests[1].allowUserInputOverride, false)
    assert.equal(c.writes.filter(args => args[0] === 'paste-buffer').length, fits ? 1 : 0)
    if (!fits) assert.deepEqual(c.writes, [])
    assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.acknowledgedAt, undefined)
  })
}

for (const outcome of ['delivered', 'delivery_failed:unverified', 'deferred:target_identity_changed'] as const) {
  test(`an earlier ${outcome} never authorizes another opaque paste`, async ctx => {
    const f = await fixture(ctx)
    await f.optIn()
    f.db.raw().prepare('UPDATE context_lifecycle_cycles SET delivered_at = ?, last_outcome = ? WHERE id = ?')
      .run(outcome === 'delivered' ? new Date().toISOString() : null, outcome, f.cycle.id)
    assert.equal(await protocol.prepareDirectiveEnvelope(f.deps, f.scope, f.cycle.id), null)
    assert.equal((f.db.raw().prepare('SELECT COUNT(*) AS n FROM context_directive_envelopes').get() as { n: number }).n, 0)
  })
}

for (const loss of ['expiry', 'transport', 'contract-reload'] as const) {
  test(`policy fallback fence refuses ${loss} after envelope preparation`, async ctx => {
    const f = await fixture(ctx)
    await f.optIn()
    let calls = 0
    let terminalWrites = 0
    Object.assign(f.service, { sendWakeToBindingAsync: async (input: {
      prompt: string; deliveryFence?: () => Promise<boolean>; renewDeliveryFenceAfterHold?: boolean
    }) => {
      calls += 1
      if (calls === 1) return { ok: false, reason: 'prompt_exceeds_composer_budget' }
      assert.equal(input.renewDeliveryFenceAfterHold, true)
      if (loss === 'expiry') f.db.raw().prepare('UPDATE context_directive_protocol SET valid_until = ?').run('2000-01-01T00:00:00.000Z')
      if (loss === 'transport') f.setTransport('replacement-transport')
      if (loss === 'contract-reload') await protocol.offerDirectiveProtocol(f.deps, f.scope)
      if (!input.deliveryFence || !await input.deliveryFence()) return { ok: false, reason: 'delivery_fence_superseded' }
      terminalWrites += 1
      return { ok: true }
    } })
    const deps = (f.service as unknown as { contextPolicyDeps(): ContextPolicyDeps }).contextPolicyDeps()
    const input = { agent: f.agent, binding: f.binding, prompt: 'full checkpoint instructions', cycleId: f.cycle.id, pct: 85, threshold: 75, action: 'soft' as const }
    const result = await deps.injectCompactDirectiveAsync(input as Parameters<ContextPolicyDeps['injectCompactDirectiveAsync']>[0])
    assert.equal(result.ok, false)
    assert.equal(calls, 2)
    assert.equal(terminalWrites, 0)
    assert.equal((await lifecycle.getCycle(f.deps, f.cycle.id))?.acknowledgedAt, undefined)
  })
}

test('a successful full directive never creates or sends an opaque fallback', async ctx => {
  const f = await fixture(ctx)
  await f.optIn()
  let calls = 0
  Object.assign(f.service, { sendWakeToBindingAsync: async () => { calls += 1; return { ok: true } } })
  const deps = (f.service as unknown as { contextPolicyDeps(): ContextPolicyDeps }).contextPolicyDeps()
  const input = { agent: f.agent, binding: f.binding, prompt: 'full checkpoint instructions', cycleId: f.cycle.id, pct: 85, threshold: 75, action: 'soft' as const }
  assert.equal((await deps.injectCompactDirectiveAsync(input as Parameters<ContextPolicyDeps['injectCompactDirectiveAsync']>[0])).ok, true)
  assert.equal(calls, 1)
  assert.equal((f.db.raw().prepare('SELECT COUNT(*) AS n FROM context_directive_envelopes').get() as { n: number }).n, 0)
})

for (const unsafe of ['operator-input', 'busy'] as const) {
  test(`short directive retains native prewrite ${unsafe} protection`, () => {
    const c = composer(32, 10, unsafe === 'operator-input' ? 'my unsent operator message' : '', unsafe === 'busy')
    assert.throws(() => sendTextToTargetWithEnterVerification('%990398', 'codorq-compact: @abcd1234', c.runner,
      { family: 'codex', settleMs: 0, refuseSubmitWhileBusy: true, processLister: () => [] }),
      (error: unknown) => error instanceof TmuxDeliveryFailed &&
        (error.diagnostic.reason === 'target_busy_before_insert' || error.diagnostic.reason === 'prompt_ownership_changed'))
    assert.deepEqual(c.writes, [], 'no buffer, paste, clear or Enter against unsafe input')
  })
}
