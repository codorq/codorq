process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService, type TerminalBindingRecord } from '../src/core/service.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import { evaluateAndInjectContextPolicyAsync, formatCompactDirective, type ContextLifecycleCycleView, type ContextPolicyDeps } from '../src/core/context-policy.js'
import type { ContextLifecycleMode } from '../src/core/context-policy.js'
import { buildUsageBaseline } from '../src/core/context-usage-relief.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { createTestMemoryDb } from './support/memory-db.js'

const WS = 'pending-policy-private'

// Pure policy orchestration double: no file, service, native or database effects.
function policyFixture(issuedMode: ContextLifecycleMode | undefined, currentMode: ContextLifecycleMode = 'automatic', family: 'claude' | 'codex' = 'claude') {
  let clock = Date.now()
  let mode = currentMode
  let threshold = 75
  let refusal: string | undefined = 'target_busy_agent_work_visible'
  const agent = { id: 'private-agent', family, sessionId: 'private-session', status: 'active', roles: ['dev'] } as AgentInstanceRecord
  const binding = { id: 'private-binding', workspaceId: WS, agentId: agent.id, sessionId: agent.sessionId,
    tmuxPaneId: '%990398', status: 'live' } as TerminalBindingRecord
  const original = { id: 'fff00000-0000-4000-8000-000000000001', agentId: agent.id, bindingId: binding.id, sessionId: agent.sessionId!, family: agent.family,
    tmuxPaneId: binding.tmuxPaneId, action: 'compact' as const, status: 'pending', mode: issuedMode,
    threshold: 90, pct: 92.33, issuedAt: new Date(clock - 4 * 86400_000).toISOString() }
  const cycles: Array<ContextLifecycleCycleView & { threshold: number }> = [original]
  const attempts: Array<{ prompt: string; threshold: number }> = []
  const last = new Map<string, { atMs: number; pct: number; escalated: boolean }>()
  let created = 0
  let superseded = 0
  const deps: ContextPolicyDeps = {
    now: () => clock, getLastDirective: id => last.get(id), setLastDirective: (id, value) => { last.set(id, value) },
    lifecycle: {
      openCycles: cycles,
      createCycleAsync: async input => {
        created += 1
        const cycle = { ...original, id: `fresh-${created}`, agentId: input.agent.id, bindingId: input.binding.id,
          sessionId: input.binding.sessionId!, mode: input.mode, action: input.action, threshold: input.threshold, pct: input.pct,
          issuedAt: new Date(clock).toISOString() }
        cycles.push(cycle)
        return cycle
      },
      supersedeAsync: async () => { superseded += 1 },
      recordOutcomeAsync: async (id, outcome) => { const cycle = cycles.find(c => c.id === id)!; cycle.lastOutcome = outcome; cycle.updatedAt = new Date(clock).toISOString() },
      markDeliveredAsync: async id => { cycles.find(c => c.id === id)!.deliveredAt = new Date(clock).toISOString() }
    },
    injectCompactDirectiveAsync: async input => { attempts.push({ prompt: input.prompt, threshold: input.threshold }); return refusal ? { ok: false, reason: refusal } : { ok: true } },
    recordCompactDirectiveEventAsync: async () => {}
  }
  const run = () => evaluateAndInjectContextPolicyAsync(deps, {
    // The family override pins the drifting threshold, so the Claude product preset (50) does not mask it.
    workspace: { metadata: { contextPolicy: { mode, softPct: threshold, leadSoftPct: threshold, hardPct: 95,
      families: { [family]: { softPct: threshold, leadSoftPct: threshold } } } } },
    bindings: [{ ...binding, contextUsage: { pct: 85, source: 'claude-transcript', calibrated: true,
      measuredAt: new Date(clock).toISOString(), sourceEventAt: new Date(clock).toISOString() } }], agents: [agent]
  })
  return { original, cycles, attempts, binding, run, counts: () => ({ created, superseded }),
    setPolicy: (nextMode: ContextLifecycleMode, nextThreshold = 75) => { mode = nextMode; threshold = nextThreshold },
    refuse: (reason?: string) => { refusal = reason }, advance: (ms: number) => { clock += ms } }
}

for (const [issuedMode, currentMode, driver] of [
  ['advisory', 'automatic', 'operator'], ['automatic', 'advisory', 'operator'],
  ['automatic', 'automatic', 'runtime'], [undefined, 'automatic', 'operator']
] as const) {
  test(`pending ${issuedMode} issuance under ${currentMode} policy names ${driver} without upgrading the cycle`, async () => {
    const f = policyFixture(issuedMode, currentMode)
    const issuance = structuredClone(f.original)
    await f.run()
    await f.run()
    assert.equal(f.attempts.length, 2)
    for (const attempt of f.attempts) {
      assert.equal(attempt.prompt.split(f.original.id).length, 2, 'full cycle UUID appears once')
      // Soft and hard Claude compact share the three-row directive (task 94088f41).
      assert.equal(attempt.prompt, formatCompactDirective(85, { id: f.original.id, driver }, 'claude'))
      assert.ok(attempt.prompt.includes(`contextLifecycleCycleId ${f.original.id}, contextLifecycleAction compact`))
      assert.ok(attempt.prompt.includes(`Await ${driver} reset`))
      assert.equal(attempt.threshold, 75, 'current policy decides when to notify')
    }
    for (const key of ['id', 'mode', 'threshold', 'issuedAt', 'sessionId', 'bindingId'] as const) assert.equal(f.original[key], issuance[key])
    assert.deepEqual(f.counts(), { created: 0, superseded: 0 })
  })
}

test('an old Codex advisory cycle keeps operator wording under a newly automatic policy', async () => {
  const f = policyFixture('advisory', 'automatic', 'codex')
  await f.run()
  assert.match(f.attempts[0].prompt, /Await operator reset/)
  assert.ok(f.attempts[0].prompt.includes(`contextLifecycleCycleId ${f.original.id}`))
  assert.equal(f.original.mode, 'advisory')
  assert.deepEqual(f.counts(), { created: 0, superseded: 0 })
})

test('threshold and mode drift preserve one pending issuance and change only current delivery authority', async () => {
  const f = policyFixture('automatic')
  await f.run()
  f.setPolicy('advisory', 80)
  await f.run()
  assert.deepEqual(f.attempts.map(a => a.threshold), [75, 80])
  assert.match(f.attempts[0].prompt, /Await runtime reset/)
  assert.match(f.attempts[1].prompt, /Await operator reset/)
  assert.equal(f.original.mode, 'automatic')
  assert.equal(f.original.threshold, 90)
  assert.deepEqual(f.counts(), { created: 0, superseded: 0 })
})

for (const reason of ['user_input_present', 'target_busy_agent_work_visible', 'prompt_exceeds_composer_budget']) {
  test(`reconciliation retains the ${reason} refusal without delivery, acknowledgement or duplicate cycle`, async () => {
    const f = policyFixture('advisory')
    f.refuse(reason)
    await f.run()
    f.advance(30_000)
    await f.run()
    assert.equal(f.attempts.length, 2)
    assert.equal(f.original.status, 'pending')
    assert.equal(f.original.mode, 'advisory')
    assert.equal(f.cycles[0].deliveredAt, undefined)
    assert.equal(f.cycles[0].acknowledgedAt, undefined)
    assert.equal(f.cycles[0].lastOutcome, `deferred:${reason}`)
    assert.deepEqual(f.counts(), { created: 0, superseded: 0 })
  })
}

for (const changed of ['sessionId', 'bindingId'] as const) {
  test(`a foreign ${changed} cycle cannot supply authority for the current recipient`, async () => {
    const f = policyFixture('advisory')
    f.original[changed] = 'foreign'
    await f.run()
    assert.equal(f.attempts.length, 1)
    assert.ok(f.attempts[0].prompt.includes('fresh-1'))
    assert.ok(!f.attempts[0].prompt.includes(f.original.id))
    assert.equal(f.original.mode, 'advisory')
    assert.equal(f.cycles[1].mode, 'automatic', 'fresh issuance has a different ID and a new checkpoint obligation')
  })
}

for (const status of ['ready', 'awaiting_operator']) {
  test(`a ${status} cycle is not reprompted or reissued after a policy change`, async () => {
    const f = policyFixture('advisory')
    f.original.status = status
    await f.run()
    assert.deepEqual(f.attempts, [])
    assert.deepEqual(f.counts(), { created: 0, superseded: 0 })
    assert.equal(f.original.mode, 'advisory')
  })
}

test('an uncertain pending write remains fenced while policy changes', async () => {
  const f = policyFixture('advisory')
  f.cycles[0].lastOutcome = 'deferred:prompt_consumed_without_submitted_turn'
  await f.run()
  assert.deepEqual(f.attempts, [])
  assert.deepEqual(f.counts(), { created: 0, superseded: 0 })
})

// Actual store + public ACK + private executor body, with explicit dependency
// doubles instead of constructing/starting MemoryService or contacting a pane.
async function storeFixture(ctx: TestContext, issuedMode: ContextLifecycleMode, currentMode: ContextLifecycleMode) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-398-pending-policy-'))
  let db: Awaited<ReturnType<typeof createTestMemoryDb>> | undefined
  ctx.after(async () => { try { await db?.close() } finally { rmSync(root, { recursive: true, force: true }) } })
  db = await createTestMemoryDb({ dbEngine: 'sqlite', dataDir: root, dbPath: ':memory:', memoryDir: join(root, 'memory'),
    longTermMemoryPath: join(root, 'MEMORY.md'), events: { enabled: false, dir: join(root, 'events') }, snapshots: { dir: join(root, 'snapshots') } })
  const now = new Date().toISOString()
  db.raw().prepare('INSERT INTO workspaces (id,title,namespace,created_at,updated_at) VALUES (?,?,?,?,?)').run(WS, WS, 'work', now, now)
  const store = { adapter: db.getAdapter() }
  const agent = { id: 'stored-agent', workspaceId: WS, sessionId: 'stored-session', family: 'claude', model: 'claude-opus-4-8', status: 'active' }
  const usage = { usedTokens: 186_000, windowTokens: 200_000, pct: 93, calibrated: true,
    source: 'claude-transcript' as const, sourceEventAt: now, measuredAt: now }
  const binding = { contextUsage: usage, id: 'stored-binding', workspaceId: WS, agentId: agent.id, sessionId: agent.sessionId,
    tmuxPaneId: '%990398', tmuxSessionName: 'tns-pending-policy', tmuxWindowIndex: 0, tmuxPaneIndex: 1, status: 'live' }
  const workspace = { id: WS, metadata: { contextPolicy: { mode: currentMode } } }
  const issued = await lifecycle.createCycle(store, { workspaceId: WS, agentId: agent.id, sessionId: agent.sessionId,
    bindingId: binding.id, tmuxPaneId: binding.tmuxPaneId, family: agent.family, action: 'compact', mode: issuedMode, threshold: 90, pct: 93,
    baselineUsage: buildUsageBaseline(usage, agent.model) })
  const sends: Array<{ allowBusyPaneDelivery: boolean; allowUserInputOverride: boolean }> = []
  const receiver = { getAdapter: () => db!.getAdapter(), listTerminalBindings: async () => [binding],
    getLatestAgentCheckpoint: async () => ({ updatedAt: new Date().toISOString() }),
    getWorkspaceByIdAsync: async () => workspace, getAgentInstanceByIdAsync: async () => agent,
    // This receiver isolates policy/ACK composition; real freshness is exercised by service fixtures.
    authorizeContextResetAsync: async () => ({ ok: true, agent, binding, taskVisibilityComplete: true }),
    sendWakeToBindingAsync: async (input: { allowBusyPaneDelivery: boolean; allowUserInputOverride: boolean }) => {
      sends.push(input); return { ok: false, reason: 'user_input_present' }
    } }
  const ack = (runtimeSessionId = agent.sessionId) => MemoryService.prototype.acknowledgeContextLifecycleCycleAsync.call(receiver as unknown as MemoryService,
    { cycleId: issued.id, workspaceId: WS, agentId: agent.id, runtimeSessionId, action: 'compact' })
  const execute = (MemoryService.prototype as unknown as { executeContextLifecycleCyclesAsync(workspace: unknown, bindings: unknown[], agents: unknown[], cycles: lifecycle.ContextLifecycleCycle[]): Promise<void> }).executeContextLifecycleCyclesAsync
  const read = async () => (await lifecycle.getCycle(store, issued.id))!
  const run = async () => execute.call(receiver, workspace, [binding], [agent], [await read()])
  return { issued, sends, ack, run, read }
}

for (const [issuedMode, currentMode, driver] of [
  ['advisory', 'automatic', 'operator'], ['automatic', 'advisory', 'operator'], ['automatic', 'automatic', 'runtime']
] as const) {
  test(`stored ${issuedMode}/${currentMode} public ACK and actual executor agree on ${driver}`, async ctx => {
    const f = await storeFixture(ctx, issuedMode, currentMode)
    const ack = await f.ack()
    if (!ack.ok) throw new Error(ack.reason)
    assert.equal(ack.driver, driver)
    assert.equal(ack.cycle.mode, issuedMode)
    await f.run()
    await f.run()
    const after = await f.read()
    assert.equal(after.id, f.issued.id)
    assert.equal(after.mode, issuedMode)
    assert.equal(after.threshold, 90)
    if (driver === 'operator') {
      assert.equal(after.status, 'awaiting_operator')
      assert.deepEqual(f.sends, [])
      assert.equal(after.lastOutcome, issuedMode === 'advisory' ? 'awaiting_operator:issued_manual_mode' : 'awaiting_operator:advisory_mode')
    } else {
      assert.equal(after.status, 'ready')
      assert.equal(after.lastOutcome, 'deferred:user_input_present')
      assert.equal(f.sends.length, 2)
      for (const send of f.sends) {
        assert.equal(send.allowBusyPaneDelivery, false)
        assert.equal(send.allowUserInputOverride, false)
      }
    }
  })
}

test('public ACK rejects a foreign session before changing the pending issuance', async ctx => {
  const f = await storeFixture(ctx, 'advisory', 'automatic')
  const before = await f.read()
  assert.deepEqual(await f.ack('foreign-session'), { ok: false, reason: 'no_current_binding_for_session' })
  assert.deepEqual(await f.read(), before)
  assert.deepEqual(f.sends, [])
})
