import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildUsageBaseline,
  evaluateUsageRelief,
  parseUsageBaseline,
  parseUsageReliefState,
  serializeUsageReliefState,
  usageModelHash,
  RELEASED_USAGE_RELIEF_PREFIX,
  RELIEF_SAMPLE_SPACING_MS,
  USAGE_RELIEF_OUTCOME,
  type ContextUsageBaseline,
  type ContextUsageReliefState
} from '../src/core/context-usage-relief.js'
import {
  DEFAULT_CONTEXT_POLICY,
  evaluateAndInjectContextPolicyAsync,
  type ContextLifecycleCycleView,
  type ContextPolicyDeps
} from '../src/core/context-policy.js'
import type { ContextUsage } from '../src/core/context-measurement.js'
import type { TerminalBindingRecord } from '../src/core/service.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'
import { outcomeLabel } from '../web/src/shared/outcomeLabels.js'
import { buildContextResetReceipt } from '../scripts/lib/context-reset-receipt.mjs'
import { writeCaptureLog } from '../scripts/lib/capture-hook.mjs'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'x')

const NOW = Date.parse('2026-10-20T12:00:00.000Z')
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()
const MODEL = 'claude-opus-5-5'
const CLEAR_FLOOR = DEFAULT_CONTEXT_POLICY.boundaryClearPct

function sample(pct: number, usedTokens: number, at: string | undefined, extra: Partial<ContextUsage> = {}): ContextUsage {
  return { usedTokens, windowTokens: 200_000, pct, source: 'claude-transcript', measuredAt: iso(0), ...(at ? { sourceEventAt: at } : {}), ...extra }
}

const issuing = sample(88, 176_000, iso(-30 * 60_000))
const baseline = buildUsageBaseline(issuing, MODEL)!
const first = (at: string, pct = 20): ContextUsageReliefState => ({ v: 1, state: 'first', firstSourceEventAt: at, firstPct: pct })
const cleared = (at: string): ContextUsageReliefState => ({ v: 1, state: 'cleared', clearedSourceEventAt: at })
const clearAt = (at: string) => ({ kind: 'clear', state: cleared(at) })

function step(input: { sample?: ContextUsage | null; relief?: ContextUsageReliefState; baseline?: ContextUsageBaseline; model?: string; fenceAtMs?: number }) {
  return evaluateUsageRelief({
    baseline: 'baseline' in input ? input.baseline : baseline,
    relief: input.relief,
    sample: input.sample,
    model: input.model ?? MODEL,
    boundaryClearPct: CLEAR_FLOOR,
    fenceAtMs: input.fenceAtMs ?? -Infinity,
    nowMs: NOW
  })
}

test('baseline: a calibrated issuing sample is stored exactly; anything not comparable stores nothing', () => {
  assert.deepEqual(baseline, {
    v: 1, source: 'claude-transcript', windowTokens: 200_000, usedTokens: 176_000, pct: 88, calibrated: true,
    sourceEventAt: issuing.sourceEventAt, modelHash: usageModelHash(MODEL)
  })
  assert.match(baseline.modelHash, /^[0-9a-f]{8}$/)
  assert.equal(buildUsageBaseline({ pct: 88, calibrated: false, source: 'status-line', measuredAt: iso(0) }, MODEL), null, 'status line')
  assert.equal(buildUsageBaseline({ ...issuing, calibrated: false }, MODEL), null, 'explicitly uncalibrated')
  assert.equal(buildUsageBaseline({ ...issuing, overWindow: true }, MODEL), null, 'over window')
  assert.equal(buildUsageBaseline({ ...issuing, usedTokens: undefined }, MODEL), null, 'no tokens')
  assert.equal(buildUsageBaseline({ ...issuing, windowTokens: undefined }, MODEL), null, 'no window')
  assert.equal(buildUsageBaseline({ ...issuing, sourceEventAt: undefined }, MODEL), null, 'measuredAt only')
  assert.equal(buildUsageBaseline(issuing, undefined), null, 'no model, no fingerprint')
  assert.equal(buildUsageBaseline(issuing, '  '), null, 'blank model')
  assert.equal(buildUsageBaseline(undefined, MODEL), null)
})

test('baseline: an unknown (legacy NULL) baseline never relieves, whatever the samples say', () => {
  assert.deepEqual(step({ baseline: undefined, sample: sample(5, 10_000, iso(-1000)) }), { kind: 'none' })
  assert.deepEqual(step({ baseline: undefined, relief: first(iso(-200_000)), sample: sample(5, 10_000, iso(-1000)) }), { kind: 'none' })
})

test('sequence: two qualifying samples three minutes apart release with the second as watermark', () => {
  const firstAt = iso(-RELIEF_SAMPLE_SPACING_MS - 1000)
  assert.deepEqual(step({ sample: sample(20, 40_000, iso(-1000)) }), { kind: 'record_first', state: first(iso(-1000)) })
  const released = step({ relief: first(firstAt), sample: sample(18, 36_000, iso(-1000)) })
  assert.deepEqual(released, {
    kind: 'release',
    state: { v: 1, state: 'released', firstSourceEventAt: firstAt, firstPct: 20, secondSourceEventAt: iso(-1000), secondPct: 18, watermarkAt: iso(-1000) }
  })
})

test('spacing: a second sample under three minutes later, or with the same source time, changes nothing', () => {
  assert.deepEqual(step({ relief: first(iso(-RELIEF_SAMPLE_SPACING_MS + 2000)), sample: sample(18, 36_000, iso(-1000)) }), { kind: 'none' })
  assert.deepEqual(step({ relief: first(iso(-1000)), sample: sample(18, 36_000, iso(-1000)) }), { kind: 'none' }, 'duplicate')
  assert.deepEqual(step({ relief: first(iso(-500)), sample: sample(18, 36_000, iso(-1000)) }), { kind: 'none' }, 'out of order')
})

test('freshness: stale, future and measuredAt-only samples change nothing, even after a first sample', () => {
  for (const relief of [undefined, first(iso(-10 * 60_000))]) {
    assert.deepEqual(step({ relief, sample: sample(10, 20_000, iso(-61_000)) }), { kind: 'none' }, 'stale')
    assert.deepEqual(step({ relief, sample: sample(10, 20_000, iso(5000)) }), { kind: 'none' }, 'future')
    assert.deepEqual(step({ relief, sample: sample(10, 20_000, undefined) }), { kind: 'none' }, 'no source time')
    assert.deepEqual(step({ relief, sample: null }), { kind: 'none' }, 'no sample')
  }
})

test('ordering: a sample at or before the checkpoint, acknowledgement or reset fence does not count', () => {
  assert.deepEqual(step({ sample: sample(10, 20_000, iso(-5000)), fenceAtMs: NOW - 5000 }), { kind: 'none' })
  assert.deepEqual(step({ sample: sample(10, 20_000, iso(-5000)), fenceAtMs: NOW - 1000 }), { kind: 'none' })
  assert.equal(step({ sample: sample(10, 20_000, iso(-5000)), fenceAtMs: NOW - 6000 }).kind, 'record_first')
})

test('comparability: a source, window, model or calibration change clears the sequence and never releases', () => {
  const relief = first(iso(-10 * 60_000))
  const low = (extra: Partial<ContextUsage>, model?: string) => step({ relief, model, sample: sample(10, 20_000, iso(-1000), extra) })
  assert.deepEqual(low({ source: 'status-line', usedTokens: undefined, windowTokens: undefined, calibrated: false }), clearAt(iso(-1000)), 'source')
  assert.deepEqual(low({ source: 'antigravity-transcript' }), clearAt(iso(-1000)), 'other transcript source')
  assert.deepEqual(low({ windowTokens: 1_000_000, pct: 2 }), clearAt(iso(-1000)), 'window grew: lower pct, same tokens')
  assert.deepEqual(low({}, 'claude-sonnet-5-5'), clearAt(iso(-1000)), 'model')
  assert.deepEqual(low({ calibrated: false }), clearAt(iso(-1000)), 'explicitly uncalibrated')
  assert.deepEqual(low({ overWindow: true }), clearAt(iso(-1000)), 'over window')
  assert.deepEqual(step({ sample: sample(10, 20_000, iso(-1000), { calibrated: false }) }), clearAt(iso(-1000)), 'never starts a sequence, only fences')
})

test('qualification: both the percentage and the tokens must drop, below the clear floor and 15 points under baseline', () => {
  assert.equal(step({ sample: sample(CLEAR_FLOOR, 90_000, iso(-1000)) }).kind, 'record_first')
  assert.deepEqual(step({ sample: sample(CLEAR_FLOOR + 1, 92_000, iso(-1000)) }), clearAt(iso(-1000)), 'above the clear floor')
  const lowBaseline = buildUsageBaseline(sample(50, 100_000, iso(-30 * 60_000)), MODEL)!
  assert.deepEqual(step({ baseline: lowBaseline, sample: sample(40, 80_000, iso(-1000)) }), clearAt(iso(-1000)), 'only 10 points under')
  assert.equal(step({ baseline: lowBaseline, sample: sample(35, 70_000, iso(-1000)) }).kind, 'record_first')
  assert.deepEqual(step({ sample: sample(20, 176_000, iso(-1000)) }), clearAt(iso(-1000)), 'tokens did not fall')
})

test('intervening high: a comparable high sample clears, and only a newer low one starts again', () => {
  assert.deepEqual(step({ relief: first(iso(-10 * 60_000)), sample: sample(70, 140_000, iso(-1000)) }), clearAt(iso(-1000)))
  assert.deepEqual(step({ relief: cleared(iso(-1000)), sample: sample(20, 40_000, iso(-500)) }), { kind: 'record_first', state: first(iso(-500)) })
  assert.deepEqual(step({ relief: cleared(iso(-1000)), sample: sample(20, 40_000, iso(-1000)) }), { kind: 'none' }, 'same time as the clearing high')
  assert.deepEqual(step({ relief: cleared(iso(-1000)), sample: sample(75, 150_000, iso(-500)) }), clearAt(iso(-500)), 'the fence advances')
})

test('reordering: a late older low that arrives after a clearing high can never release across it', () => {
  // Reviewer probe c051b806: low@0, high@+60s, late low@+30s, low@+215s. Times end 15s before now.
  const t = (offsetS: number) => iso((offsetS - 230) * 1000)
  const atNow = (relief: ContextUsageReliefState | undefined, s: ContextUsage, nowOffsetS: number) => evaluateUsageRelief({
    baseline, relief, sample: s, model: MODEL, boundaryClearPct: CLEAR_FLOOR, fenceAtMs: -Infinity, nowMs: NOW + (nowOffsetS - 230) * 1000
  })
  const s0 = atNow(undefined, sample(20, 40_000, t(0)), 1)
  assert.equal(s0.kind, 'record_first')
  const s1 = atNow(s0.kind === 'record_first' ? s0.state : undefined, sample(70, 140_000, t(60)), 61)
  assert.deepEqual(s1, clearAt(t(60)))
  const after = s1.kind === 'clear' ? s1.state : undefined
  assert.deepEqual(atNow(after, sample(20, 40_000, t(30)), 62), { kind: 'none' }, 'late older low is fenced by the clearing high')
  const s3 = atNow(after, sample(18, 36_000, t(215)), 216)
  assert.equal(s3.kind, 'record_first', 'a newer low starts over instead of releasing')

  // Without any pending state the first high still fences, so the same order cannot release either.
  const h0 = atNow(undefined, sample(70, 140_000, t(60)), 61)
  assert.deepEqual(h0, clearAt(t(60)))
  assert.deepEqual(atNow(h0.kind === 'clear' ? h0.state : undefined, sample(20, 40_000, t(30)), 62), { kind: 'none' })
})

test('all families: a Codex rollout baseline releases under the same rules, with no vendor constant', () => {
  const codexIssuing: ContextUsage = { usedTokens: 230_000, windowTokens: 258_400, pct: 89, source: 'codex-rollout', measuredAt: iso(0), sourceEventAt: iso(-20 * 60_000) }
  const codexBaseline = buildUsageBaseline(codexIssuing, 'gpt-5.5-codex')!
  assert.equal(codexBaseline.source, 'codex-rollout')
  const low = (at: string): ContextUsage => ({ usedTokens: 50_000, windowTokens: 258_400, pct: 19, source: 'codex-rollout', measuredAt: iso(0), sourceEventAt: at })
  const r = evaluateUsageRelief({ baseline: codexBaseline, relief: first(iso(-200_000), 19), sample: low(iso(-1000)), model: 'gpt-5.5-codex', boundaryClearPct: CLEAR_FLOOR, fenceAtMs: -Infinity, nowMs: NOW })
  assert.equal(r.kind, 'release')
})

test('no false clear: the outcome and its label never claim that a reset ran', () => {
  assert.equal(USAGE_RELIEF_OUTCOME, 'superseded:usage_relief_observed')
  assert.doesNotMatch(USAGE_RELIEF_OUTCOME, /clear|compact|complete/)
  assert.equal(outcomeLabel(USAGE_RELIEF_OUTCOME), 'Superseded: usage stayed low, no reset observed')
})

test('persistence: released state serializes with the fixed prefix; malformed state and baselines parse to nothing', () => {
  const released: ContextUsageReliefState = { v: 1, state: 'released', firstSourceEventAt: iso(-200_000), firstPct: 20, secondSourceEventAt: iso(-1000), secondPct: 18, watermarkAt: iso(-1000) }
  const text = serializeUsageReliefState(released)
  assert.ok(text.startsWith(RELEASED_USAGE_RELIEF_PREFIX))
  assert.deepEqual(parseUsageReliefState(text), released)
  assert.ok(!serializeUsageReliefState(first(iso(-1000))).startsWith(RELEASED_USAGE_RELIEF_PREFIX))
  assert.deepEqual(parseUsageReliefState(serializeUsageReliefState(first(iso(-1000)))), first(iso(-1000)))
  assert.ok(!serializeUsageReliefState(cleared(iso(-1000))).startsWith(RELEASED_USAGE_RELIEF_PREFIX))
  assert.deepEqual(parseUsageReliefState(serializeUsageReliefState(cleared(iso(-1000)))), cleared(iso(-1000)))
  assert.equal(parseUsageReliefState(JSON.stringify({ v: 1, state: 'cleared', clearedSourceEventAt: 'soon' })), undefined)
  for (const bad of [null, '', 'not json', '[]', '{"v":2,"state":"first","firstSourceEventAt":"x","firstPct":1}',
    JSON.stringify({ ...released, watermarkAt: iso(-2000) }), JSON.stringify({ ...released, watermarkAt: undefined }),
    JSON.stringify({ ...released, secondPct: 101 })]) {
    assert.equal(parseUsageReliefState(bad), undefined, String(bad))
  }
  assert.deepEqual(parseUsageBaseline(JSON.stringify(baseline)), baseline)
  for (const bad of [{ ...baseline, calibrated: undefined }, { ...baseline, source: 'status-line' }, { ...baseline, windowTokens: 0 },
    { ...baseline, modelHash: 'xyz' }, { ...baseline, sourceEventAt: 'later' }, { ...baseline, usedTokens: 1.5 }]) {
    assert.equal(parseUsageBaseline(JSON.stringify(bad)), undefined, JSON.stringify(bad))
  }
})

// ---- Policy wiring with injected clock, samples and lifecycle deps ----

interface Calls {
  directives: string[]
  created: number
  recorded: Array<ContextUsageReliefState | null>
  released: ContextUsageReliefState[]
  reminders: Array<{ hard: boolean }>
}

function deps(openCycles: ContextLifecycleCycleView[], calls: Calls, releaseResult = true): ContextPolicyDeps {
  return {
    now: () => NOW,
    getLastDirective: () => undefined,
    setLastDirective: () => {},
    lifecycle: {
      openCycles,
      createCycleAsync: async ({ action, pct }) => {
        calls.created += 1
        return { id: `new-${calls.created}`, agentId: 'a1', bindingId: 'b1', sessionId: 's1', family: 'claude', action, status: 'pending', pct, issuedAt: iso(0) }
      },
      markDeliveredAsync: async () => {},
      supersedeAsync: async () => {},
      recordOutcomeAsync: async () => {},
      remindOperatorAsync: async ({ hard }) => { calls.reminders.push({ hard }) },
      recordUsageReliefAsync: async (_id, state) => { calls.recorded.push(state) },
      releaseForUsageReliefAsync: async (_id, state) => { calls.released.push(state); return releaseResult }
    },
    injectCompactDirectiveAsync: async ({ action }) => { calls.directives.push(action); return { ok: true } },
    recordCompactDirectiveEventAsync: async () => {}
  }
}

const calls = (): Calls => ({ directives: [], created: 0, recorded: [], released: [], reminders: [] })
const binding = (usage: ContextUsage | undefined, pane = '%7') => ({
  id: 'b1', workspaceId: 'ws', agentId: 'a1', sessionId: 's1', tmuxPaneId: pane, status: 'live', contextUsage: usage, createdAt: iso(0), updatedAt: iso(0)
}) as unknown as TerminalBindingRecord
const agent = { id: 'a1', family: 'claude', status: 'active', sessionId: 's1', model: MODEL, roles: ['dev'] } as unknown as AgentInstanceRecord
const workspace = { metadata: undefined, leadAgentId: undefined } as any
const awaiting = (extra: Partial<ContextLifecycleCycleView> = {}): ContextLifecycleCycleView => ({
  id: 'c1', agentId: 'a1', bindingId: 'b1', sessionId: 's1', tmuxPaneId: '%7', family: 'claude', action: 'clear',
  status: 'awaiting_operator', pct: 88, issuedAt: iso(-40 * 60_000), acknowledgedAt: iso(-30 * 60_000), checkpointAt: iso(-30 * 60_000),
  operatorRemindedAt: iso(-60_000), baselineUsage: baseline, lastOutcome: 'awaiting_operator:advisory_mode', ...extra
})
const reliefRow = (watermarkAt: string, extra: Partial<ContextLifecycleCycleView> = {}): ContextLifecycleCycleView => ({
  id: 'r1', agentId: 'a1', bindingId: 'b1', sessionId: 's1', tmuxPaneId: '%7', family: 'claude', action: 'clear',
  status: 'superseded', pct: 88, issuedAt: iso(-60 * 60_000), lastOutcome: USAGE_RELIEF_OUTCOME, baselineUsage: baseline,
  usageRelief: { v: 1, state: 'released', firstSourceEventAt: iso(-10 * 60_000), firstPct: 20, secondSourceEventAt: watermarkAt, secondPct: 18, watermarkAt },
  ...extra
})
const run = (openCycles: ContextLifecycleCycleView[], usage: ContextUsage | undefined, c: Calls, pane?: string, releaseResult?: boolean, ws = workspace) =>
  evaluateAndInjectContextPolicyAsync(deps(openCycles, c, releaseResult), { workspace: ws, bindings: [binding(usage, pane)], agents: [agent] })

test('policy: an awaiting cycle records the first low sample, then releases on the spaced second, without a reminder', async () => {
  const c1 = calls()
  await run([awaiting()], sample(20, 40_000, iso(-1000)), c1)
  assert.deepEqual(c1.recorded, [first(iso(-1000))])
  assert.equal(c1.released.length, 0)

  const c2 = calls()
  await run([awaiting({ usageRelief: first(iso(-RELIEF_SAMPLE_SPACING_MS - 2000)), operatorRemindedAt: iso(-60 * 60_000) })], sample(18, 36_000, iso(-1000)), c2)
  assert.equal(c2.released.length, 1)
  assert.equal(c2.released[0].state === 'released' && c2.released[0].watermarkAt, iso(-1000))
  assert.deepEqual(c2.reminders, [], 'a released cycle is not reminded about')
  assert.deepEqual(c2.directives, [], 'release requests no new checkpoint')
})

test('policy: a lost release race falls back to the ordinary reminder path', async () => {
  const c = calls()
  await run([awaiting({ usageRelief: first(iso(-RELIEF_SAMPLE_SPACING_MS - 2000)), operatorRemindedAt: iso(-60 * 60_000) })], sample(18, 36_000, iso(-1000)), c, '%7', false)
  assert.equal(c.released.length, 1)
  assert.equal(c.reminders.length, 1)
})

test('policy: no baseline, another pane, or a checkpoint-fenced sample leaves the reminder behaviour unchanged', async () => {
  for (const [cycle, pane, usage] of [
    [awaiting({ baselineUsage: undefined }), '%7', sample(20, 40_000, iso(-1000))],
    [awaiting(), '%8', sample(20, 40_000, iso(-1000))],
    [awaiting({ checkpointAt: iso(-500), acknowledgedAt: iso(-500) }), '%7', sample(20, 40_000, iso(-1000))]
  ] as const) {
    const c = calls()
    await run([cycle], usage, c, pane)
    assert.deepEqual([c.recorded, c.released], [[], []])
  }
})

test('policy: a fresh intervening high clears the pending first sample', async () => {
  const c = calls()
  await run([awaiting({ usageRelief: first(iso(-120_000)) })], sample(70, 140_000, iso(-1000)), c)
  assert.deepEqual(c.recorded, [cleared(iso(-1000))])
})

test('policy: a late older low behind a recorded clearing high records nothing', async () => {
  const c = calls()
  await run([awaiting({ usageRelief: cleared(iso(-10_000)) })], sample(20, 40_000, iso(-20_000)), c)
  assert.deepEqual([c.recorded, c.released], [[], []])
})

test('watermark: a late older or equal high sample issues no directive after relief', async () => {
  for (const at of [iso(-5000), iso(-2000)]) {
    const c = calls()
    await run([reliefRow(iso(-2000))], sample(95, 190_000, at), c)
    assert.deepEqual(c.directives, [], at)
    assert.equal(c.created, 0)
  }
})

test('watermark: genuine later pressure issues exactly one new cycle and directive', async () => {
  const c = calls()
  await run([reliefRow(iso(-10_000))], sample(70, 140_000, iso(-1000)), c)
  assert.equal(c.created, 1)
  assert.equal(c.directives.length, 1)
})

test('watermark: the dedicated relief state is authoritative, so a later last_outcome write cannot erase the fence', async () => {
  const c = calls()
  await run([reliefRow(iso(-2000), { lastOutcome: 'deferred:target_busy_agent_work_visible' })], sample(95, 190_000, iso(-5000)), c)
  assert.deepEqual(c.directives, [])
})

test('watermark: a relief row is not a reset, and the newer of reset and watermark fences in either order', async () => {
  const reset = (completedAt: string): ContextLifecycleCycleView => ({
    id: 'x1', agentId: 'a1', bindingId: 'b1', sessionId: 's1', family: 'claude', action: 'compact', status: 'completed',
    pct: 88, issuedAt: iso(-90 * 60_000), completedAt, lastOutcome: 'completed:observed_native_boundary'
  })
  // A verified reset restarts the directive cooldown; switch it off so only the fences decide.
  const noCooldown = { metadata: { contextPolicy: { cooldownMinutes: 0 } }, leadAgentId: undefined } as any
  for (const [cycles, fencedAt, freeAt] of [
    [[reset(iso(-20_000)), reliefRow(iso(-8000))], iso(-10_000), iso(-4000)],
    [[reset(iso(-8000)), reliefRow(iso(-20_000))], iso(-10_000), iso(-4000)]
  ] as const) {
    const fenced = calls()
    await run([...cycles], sample(70, 140_000, fencedAt), fenced, '%7', true, noCooldown)
    assert.equal(fenced.created, 0, 'between the two fences')
    const free = calls()
    await run([...cycles], sample(70, 140_000, freeAt), free, '%7', true, noCooldown)
    assert.equal(free.created, 1, 'after both fences')
  }
})

test('watermark: in the awaiting branch a pre-watermark high sample never raises hard escalation', async () => {
  const c = calls()
  await run([reliefRow(iso(-10_000)), awaiting({ id: 'c2', baselineUsage: undefined })], sample(95, 190_000, iso(-20_000)), c)
  assert.deepEqual(c.reminders, [])
  const later = calls()
  await run([reliefRow(iso(-10_000)), awaiting({ id: 'c2', baselineUsage: undefined })], sample(95, 190_000, iso(-1000)), later)
  assert.deepEqual(later.reminders, [{ hard: true }])
})

test('watermark: a relief row without a valid released state is ignored and is never a reset', async () => {
  const legacy = reliefRow(iso(-2000), { usageRelief: undefined })
  const c = calls()
  await run([legacy], sample(70, 140_000, iso(-5000)), c)
  assert.equal(c.created, 1, 'falls back to native-only fences')
})

// ---- SessionStart reset receipt ----

test('receipt: exactly the whitelisted keys, enum reasons, and no paths, payloads or output', () => {
  const receipt = buildContextResetReceipt({
    family: 'claude', action: 'compact', agentId: 'claude-codorq-runtime-1', sessionId: 'sess-1', tmuxPane: '%900024',
    result: { ok: false, reason: 'missing_explicit_compact_boundary', completedCycleIds: [] }
  })
  assert.deepEqual(Object.keys(receipt), ['trigger', 'family', 'action', 'status', 'reason', 'completedCount', 'agentId', 'sessionId', 'tmuxPane'])
  assert.deepEqual(receipt, {
    trigger: 'session_start_reset', family: 'claude', action: 'compact', status: 'refused', reason: 'missing_explicit_compact_boundary',
    completedCount: 0, agentId: 'claude-codorq-runtime-1', sessionId: 'sess-1', tmuxPane: '%900024'
  })
  const odd = buildContextResetReceipt({
    family: 'claude', action: 'rm -rf', agentId: 'a b', sessionId: `${macHome}/.claude/projects/t.jsonl`, tmuxPane: '%900024',
    result: { ok: false, reason: `ENOENT: ${macHome}/secret/transcript.jsonl`, completedCycleIds: ['x'] }
  })
  assert.equal(odd.reason, 'unrecognized')
  assert.equal(odd.action, null)
  assert.equal(odd.agentId, null)
  assert.equal(odd.sessionId, null)
  assert.doesNotMatch(JSON.stringify(odd), /Users|secret|jsonl|rm -rf/)
  assert.deepEqual(buildContextResetReceipt({ family: 'codex', action: 'clear', result: { ok: true, completedCycleIds: ['c1', 'c2'] } }),
    { trigger: 'session_start_reset', family: 'codex', action: 'clear', status: 'observed', reason: null, completedCount: 2, agentId: null, sessionId: null, tmuxPane: null })
  assert.equal(buildContextResetReceipt({ family: 'claude', action: 'clear', failure: 'evidence_unavailable', result: null }).status, 'unavailable')
})

test('receipt: the line lands as one JSON object, and an unwritable log directory never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-relief-receipt-'))
  try {
    const receipt = buildContextResetReceipt({ family: 'claude', action: 'compact', result: { ok: true, completedCycleIds: ['c1'] } })
    writeCaptureLog(receipt, join(dir, 'logs'))
    const [file] = readdirSync(join(dir, 'logs'))
    const lines = readFileSync(join(dir, 'logs', file), 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    const { at, ...rest } = JSON.parse(lines[0])
    assert.ok(Number.isFinite(Date.parse(at)))
    assert.deepEqual(rest, receipt)
    writeFileSync(join(dir, 'blocked'), '')
    assert.doesNotThrow(() => writeCaptureLog(receipt, join(dir, 'blocked', 'logs')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
