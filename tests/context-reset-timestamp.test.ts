import test from 'node:test'
import assert from 'node:assert/strict'
import { sampleClaudeContextUsage, sampleCodexContextUsage } from '../src/core/context-measurement.js'
import { evaluateAndInjectContextPolicyAsync } from '../src/core/context-policy.js'

const NOW = Date.parse('2026-10-03T19:30:00.000Z')
const OLD = '2026-10-03T19:00:00.000Z'
const RESET = '2026-10-03T19:08:00.000Z'
const FRESH = '2026-10-03T19:29:59.000Z'
const jsonl = (...records: unknown[]) => records.map(record => JSON.stringify(record)).join('\n')

for (const family of ['codex', 'claude'] as const) {
  const record = (timestamp: string, tokens: unknown) => family === 'codex'
    ? { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { last_token_usage: tokens === undefined ? {} : { total_tokens: tokens }, model_context_window: 200000 } } }
    : { type: 'assistant', timestamp, message: { usage: tokens === undefined ? {} : { input_tokens: tokens } } }
  const boundary = family === 'codex'
    ? { type: 'compacted', timestamp: RESET, payload: {} }
    : { type: 'system', subtype: 'compact_boundary', timestamp: RESET, sessionId: 'session' }
  const sample = (content: string) => family === 'codex'
    ? sampleCodexContextUsage({ readFileText: () => content, now: () => NOW }, { rolloutPath: 'fixture' })!
    : sampleClaudeContextUsage({ readFileText: () => content, now: () => NOW }, { transcriptPath: 'fixture', model: 'claude-sonnet-4-6' })!

  test(`${family}: invalid newer usage cannot relabel old numeric tokens with a post-reset timestamp`, () => {
    for (const invalid of [undefined, 'invalid', null]) {
      const usage = sample(jsonl(record(OLD, 180000), boundary, record(FRESH, invalid)))
      assert.equal(usage.usedTokens, 180000)
      assert.equal(usage.sourceEventAt, OLD)
      assert.equal(usage.measuredAt, new Date(NOW).toISOString())
    }
    const missingTimestamp = sample(jsonl(record(OLD, 180000), boundary, record('', 180000)))
    assert.equal(missingTimestamp.sourceEventAt, undefined, 'a selected numeric record must not borrow an older timestamp either')
  })

  test(`${family}: policy fences invalid-newer/old-token evidence after cooldown but accepts a real fresh numeric record`, async () => {
    const source = jsonl(record(OLD, 180000), boundary, record(FRESH, undefined))
    const usage = sample(source)
    assert.notEqual(usage.calibrated, false)
    const reset = { id: 'reset', agentId: 'agent', bindingId: 'binding', sessionId: 'session', family, action: 'compact' as const, status: 'completed', pct: 90, issuedAt: OLD, completedAt: RESET, lastOutcome: 'completed:observed_native_boundary' }
    const delivered: string[] = []
    const deps = {
      now: () => NOW, getLastDirective: () => undefined, setLastDirective: () => {}, recordCompactDirectiveEventAsync: async () => {},
      injectCompactDirectiveAsync: async ({ prompt }: { prompt: string }) => { delivered.push(prompt); return { ok: true } },
      lifecycle: { openCycles: [reset], createCycleAsync: async (input: object) => ({ ...reset, ...input, id: 'new', status: 'pending', issuedAt: FRESH }), markDeliveredAsync: async () => {}, supersedeAsync: async () => {}, recordOutcomeAsync: async () => {} }
    }
    const evaluate = (contextUsage: typeof usage) => evaluateAndInjectContextPolicyAsync(deps as never, {
      workspace: { id: 'ws', metadata: { contextPolicy: { mode: 'advisory', cooldownMinutes: 20 } } },
      agents: [{ id: 'agent', family, status: 'active' }],
      bindings: [{ id: 'binding', agentId: 'agent', sessionId: 'session', status: 'live', contextUsage }]
    } as never)
    await evaluate(usage)
    assert.equal(delivered.length, 0, 'pre-reset numeric tokens must stay fenced even after cooldown')
    const fresh = sample(source + '\n' + jsonl(record(FRESH, 180000)))
    assert.equal(fresh.sourceEventAt, FRESH)
    await evaluate(fresh)
    assert.equal(delivered.length, 1, 'the real fresh numeric record crosses the threshold')
    assert.match(delivered[0], /^codorq-compact:/)
  })
}
