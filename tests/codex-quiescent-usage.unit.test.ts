import test from 'node:test'
import assert from 'node:assert/strict'
import { codexUsageEvidenceAtMs, verifyQuiescentCodexUsage } from '../src/core/context-current-usage.js'
import { contextResetUsageIsFresh } from '../src/core/context-policy.js'
import { usageModelHash } from '../src/core/context-usage-relief.js'
import { ContextUsageSchema, StoredContextUsageSchema, type StoredContextUsage } from '../src/core/context-measurement.js'
import type { CodexResetSourceProof } from '../src/core/context-reset-source.js'

// Task 5ca7025c: an idle Codex pane appends nothing, so its newest usage event ages while it is still
// the true current state. Only a byte-level re-proof of that same event may stand in for event age.
const epoch = 1_900_000_000_000
const iso = (ms: number) => new Date(ms).toISOString()
const event = (at: number, tokens = 92_000) => JSON.stringify({ type: 'event_msg', timestamp: iso(at),
  payload: { type: 'token_count', info: { last_token_usage: { total_tokens: tokens }, model_context_window: 100_000 } } })
const proof: CodexResetSourceProof = { path: '/sessions/rollout-primary.jsonl', device: 7, inode: 42, size: 4096,
  nativeSessionId: 'native-current', generation: 'provider-generation' }
const stored: StoredContextUsage = { usedTokens: 92_000, windowTokens: 100_000, pct: 92, source: 'codex-rollout',
  sourceEventAt: iso(epoch), measuredAt: iso(epoch + 5_000), sourceSize: 4096 }
const verify = (overrides: { previous?: StoredContextUsage; tail?: string; renew?: CodexResetSourceProof | null; size?: number; nowMs?: number } = {}) =>
  verifyQuiescentCodexUsage({ proof: { ...proof, size: overrides.size ?? proof.size }, nowMs: overrides.nowMs ?? epoch + 600_000,
    previous: 'previous' in overrides ? overrides.previous : stored },
  { renew: () => 'renew' in overrides ? overrides.renew! : { ...proof, size: overrides.size ?? proof.size },
    readTail: () => overrides.tail ?? `${event(epoch)}\n` })

test('an unchanged rollout re-proves the same event current under a separate timestamp', () => {
  const verified = verify()!
  assert.equal(verified.quiescentVerifiedAt, iso(epoch + 600_000))
  assert.equal(verified.sourceEventAt, stored.sourceEventAt, 'the event time is never relabelled')
  assert.equal(verified.measuredAt, stored.measuredAt, 'the collection time is never relabelled')
  assert.equal(verified.pct, 92)
  assert.equal(codexUsageEvidenceAtMs(verified), epoch + 600_000)
  assert.equal(codexUsageEvidenceAtMs(stored), epoch, 'without a proof the event time decides')
})

test('any change, ambiguity or later compaction refuses the quiescence proof', () => {
  assert.equal(verify({ size: 4097 }), null, 'appended bytes')
  assert.equal(verify({ previous: undefined }), null)
  assert.equal(verify({ previous: { ...stored, source: 'claude-transcript' } }), null, 'Codex rollout samples only')
  assert.equal(verify({ previous: { ...stored, calibrated: false } }), null)
  assert.equal(verify({ tail: `${event(epoch + 1)}\n` }), null, 'a different newest event')
  assert.equal(verify({ tail: `${event(epoch, 91_000)}\n` }), null, 'different usage for the same stamp')
  assert.equal(verify({ tail: 'no usage\n' }), null)
  assert.equal(verify({ renew: null }), null, 'custody lost')
  assert.equal(verify({ renew: { ...proof, size: 4097 } }), null, 'bytes appended between the proof and its renewal')
  for (const changed of [{ generation: 'replacement' }, { inode: 43 }, { nativeSessionId: 'foreign' }, { path: '/sessions/other.jsonl' }]) {
    assert.equal(verify({ renew: { ...proof, ...changed } }), null, JSON.stringify(changed))
  }
  const compacted = (at: unknown) => JSON.stringify({ type: 'compacted', timestamp: at, payload: { message: 'summary' } })
  assert.equal(verify({ tail: `${event(epoch)}\n${compacted(iso(epoch + 1_000))}\n` }), null, 'native compaction after the sample')
  assert.equal(verify({ tail: `${event(epoch)}\n${compacted('not-a-time')}\n` }), null, 'an unplaceable boundary counts as later')
  assert.ok(verify({ tail: `${compacted(iso(epoch - 60_000))}\n${event(epoch)}\n` }), 'an earlier compaction is already reflected')
  assert.equal(verify({ nowMs: epoch - 1 }), null, 'a future event is never current')
})

test('a notify-written row without a proven size is anchored first, with no freshness claim', () => {
  const { sourceSize: _omitted, ...notify } = stored
  const anchor = verify({ previous: { ...notify, quiescentVerifiedAt: '2026-01-01T00:00:00.000Z' } })!
  assert.equal(anchor.sourceSize, proof.size, 'anchored to the size it was re-read through')
  assert.equal(anchor.quiescentVerifiedAt, undefined, 'an anchor never carries a proof')
  assert.equal(anchor.sourceEventAt, stored.sourceEventAt)
  assert.equal(anchor.measuredAt, stored.measuredAt)
  assert.equal(codexUsageEvidenceAtMs(anchor), epoch, 'so its age is still the event age')
  assert.equal(verify({ previous: notify, tail: `${event(epoch + 1)}\n` }), null, 'a different newest event is never anchored')
  assert.equal(verify({ previous: notify, tail: `${event(epoch)}\n${JSON.stringify({ type: 'compacted', timestamp: iso(epoch + 1) })}\n` }), null,
    'nor one followed by a native compaction')
  assert.equal(verify({ previous: notify, renew: null }), null, 'nor without renewed custody')
  assert.equal(verify({ previous: notify, renew: { ...proof, size: 4097 } }), null, 'nor across an append during the re-read')
  // The next unchanged pass proves quiescence against the anchor.
  assert.equal(verify({ previous: anchor })?.quiescentVerifiedAt, iso(epoch + 600_000))
})

test('reset authority ages a quiescent sample by its proof; fence and checkpoint still use the event', () => {
  const now = epoch + 600_000
  assert.equal(contextResetUsageIsFresh({ sample: stored, nowMs: now }), false, 'the 10 minute old event alone is stale')
  const quiescent = { ...stored, quiescentVerifiedAt: iso(now - 10_000) }
  assert.equal(contextResetUsageIsFresh({ sample: quiescent, nowMs: now }), true)
  assert.equal(contextResetUsageIsFresh({ sample: { ...quiescent, quiescentVerifiedAt: iso(now - 300_001) }, nowMs: now }), false, 'an old proof expires')
  assert.equal(contextResetUsageIsFresh({ sample: { ...quiescent, sourceSize: undefined }, nowMs: now }), false, 'no size, no proof')
  assert.equal(contextResetUsageIsFresh({ sample: { ...quiescent, quiescentVerifiedAt: iso(epoch - 1) }, nowMs: now }), false, 'a proof older than its event is ignored')
  assert.equal(contextResetUsageIsFresh({ sample: quiescent, nowMs: now, fenceAtMs: epoch }), false, 'a reset fence after the event still wins')
  const baseline = { v: 1 as const, source: 'codex-rollout' as const, windowTokens: 100_000, usedTokens: 80_000, pct: 80,
    calibrated: true as const, sourceEventAt: iso(epoch - 120_000), modelHash: usageModelHash('gpt-6.1-sol')! }
  assert.equal(contextResetUsageIsFresh({ sample: quiescent, nowMs: now, baseline, model: 'gpt-6.1-sol', checkpointAt: iso(epoch - 1_000) }), true,
    'a post-checkpoint event proven quiescent qualifies')
  assert.equal(contextResetUsageIsFresh({ sample: quiescent, nowMs: now, baseline, model: 'gpt-6.1-sol', checkpointAt: iso(epoch + 1_000) }), false,
    'the event must still follow the checkpoint')
})

test('client heartbeats cannot supply the runtime-only proof fields', () => {
  const client = { pct: 92, source: 'codex-rollout', measuredAt: iso(epoch), sourceEventAt: iso(epoch) }
  assert.equal(ContextUsageSchema.safeParse({ ...client, quiescentVerifiedAt: iso(epoch) }).success, false)
  assert.equal(ContextUsageSchema.safeParse({ ...client, sourceSize: 1 }).success, false)
  assert.equal(StoredContextUsageSchema.safeParse({ ...client, sourceSize: 1, quiescentVerifiedAt: iso(epoch) }).success, true)
})
