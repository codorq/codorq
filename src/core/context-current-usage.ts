import { resolveCodexProfile } from '../../scripts/lib/codex-model.mjs'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { sampleCodexContextUsage, type StoredContextUsage } from './context-measurement.js'
import { sameCodexResetSource, type CodexResetSourceProof } from './context-reset-source.js'

export const CODEX_USAGE_SAMPLE_INTERVAL_MS = 15_000
export const CODEX_USAGE_EVENT_TTL_MS = 60_000
export const MAX_CODEX_USAGE_TAIL_BYTES = 512 * 1024
export const MAX_CODEX_USAGE_SAMPLES_PER_WORKSPACE_TICK = 2

/** Read only the already-proven file generation, never a path chosen from a title or old ID. */
export function readProvenCodexUsageTail(proof: CodexResetSourceProof): string | null {
  let fd: number | undefined
  try {
    fd = openSync(proof.path, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.dev !== proof.device || stat.ino !== proof.inode || stat.size < proof.size) return null
    // Read through the proven size, not a moving append boundary. New bytes wait for the next pass.
    const length = Math.min(proof.size, MAX_CODEX_USAGE_TAIL_BYTES)
    const tail = Buffer.alloc(length)
    const bytes = readSync(fd, tail, 0, length, proof.size - length)
    if (bytes !== length) return null
    return tail.toString('utf8')
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

/** Collection time is never evidence of event freshness; unchanged records do not get rewritten. */
export function sampleProvenCurrentCodexUsage(input: {
  proof: CodexResetSourceProof
  nowMs: number
  processStartedAt: string
  previous?: StoredContextUsage
}, deps: {
  renew: () => CodexResetSourceProof | null
  readTail?: (proof: CodexResetSourceProof) => string | null
}): StoredContextUsage | null {
  const tail = (deps.readTail ?? readProvenCodexUsageTail)(input.proof)
  if (!tail || !sameCodexResetSource(input.proof, deps.renew())) return null
  const usage = sampleCodexContextUsage({ readFileText: () => tail, now: () => input.nowMs }, { rolloutPath: input.proof.path })
  const eventAt = Date.parse(usage?.sourceEventAt ?? '')
  const startedAt = Date.parse(input.processStartedAt)
  const previousAt = Date.parse(input.previous?.sourceEventAt ?? '')
  if (!usage || !Number.isFinite(input.nowMs) || !Number.isFinite(eventAt) || !Number.isFinite(startedAt) ||
    eventAt < startedAt || eventAt > input.nowMs || input.nowMs - eventAt > CODEX_USAGE_EVENT_TTL_MS ||
    Number.isFinite(previousAt) && eventAt <= previousAt) return null
  return { ...usage, sourceSize: input.proof.size }
}

/**
 * An idle Codex pane appends nothing, so its newest usage event ages while staying the true current
 * state. Re-prove that: same proven rollout generation, byte size unchanged since the stored sample,
 * the same newest token_count, and no native compaction record after it. Only then stamp a separate
 * quiescentVerifiedAt; sourceEventAt and measuredAt keep their meaning (task 5ca7025c).
 */
export function verifyQuiescentCodexUsage(input: {
  proof: CodexResetSourceProof
  nowMs: number
  previous?: StoredContextUsage
}, deps: {
  renew: () => CodexResetSourceProof | null
  readTail?: (proof: CodexResetSourceProof) => string | null
}): StoredContextUsage | null {
  const previous = input.previous
  const previousAt = Date.parse(previous?.sourceEventAt ?? '')
  // A row written by the turn-end notify carries the same event but no proven size. It is first
  // anchored to the size it is re-read through, with no freshness claim; a later unchanged pass
  // can then prove quiescence against that anchor.
  const anchored = Number.isInteger(previous?.sourceSize)
  if (!previous || previous.source !== 'codex-rollout' || previous.calibrated === false ||
    anchored && previous.sourceSize !== input.proof.size ||
    !Number.isFinite(previousAt) || !Number.isFinite(input.nowMs) || previousAt > input.nowMs) return null
  const tail = (deps.readTail ?? readProvenCodexUsageTail)(input.proof)
  // Custody renewal alone tolerates growth; quiescence is the claim that nothing was appended.
  const renewed = deps.renew()
  if (!tail || !sameCodexResetSource(input.proof, renewed) || renewed?.size !== input.proof.size) return null
  const usage = sampleCodexContextUsage({ readFileText: () => tail, now: () => input.nowMs }, { rolloutPath: input.proof.path })
  if (!usage || usage.sourceEventAt !== previous.sourceEventAt || usage.usedTokens !== previous.usedTokens ||
    usage.windowTokens !== previous.windowTokens || usage.pct !== previous.pct) return null
  if (hasCodexCompactionAtOrAfter(tail, previousAt)) return null
  if (!anchored) {
    const anchor: StoredContextUsage = { ...previous, sourceSize: input.proof.size }
    delete anchor.quiescentVerifiedAt
    return anchor
  }
  return { ...previous, quiescentVerifiedAt: new Date(input.nowMs).toISOString() }
}

/**
 * Neither path above can adopt a newest event first read after its TTL, nor the same event once bytes
 * follow its anchored size, so the stored row froze and a ready compact never found current evidence
 * (task fd97ff0b). Anchor that newest proven event to the exact current size with no freshness claim;
 * only an unchanged later pass proves it quiescent. Older, re-stamped and pre-process events, a later
 * native compaction and an append during the read still refuse.
 */
export function anchorProvenCodexUsage(input: {
  proof: CodexResetSourceProof
  nowMs: number
  processStartedAt: string
  previous?: StoredContextUsage
}, deps: {
  renew: () => CodexResetSourceProof | null
  readTail?: (proof: CodexResetSourceProof) => string | null
}): StoredContextUsage | null {
  const previous = input.previous
  const previousAt = Date.parse(previous?.sourceEventAt ?? '')
  if (!previous || previous.source !== 'codex-rollout' || previous.calibrated === false || !Number.isFinite(previousAt)) return null
  const tail = (deps.readTail ?? readProvenCodexUsageTail)(input.proof)
  const renewed = deps.renew()
  if (!tail || !sameCodexResetSource(input.proof, renewed) || renewed?.size !== input.proof.size) return null
  const usage = sampleCodexContextUsage({ readFileText: () => tail, now: () => input.nowMs }, { rolloutPath: input.proof.path })
  const eventAt = Date.parse(usage?.sourceEventAt ?? '')
  const startedAt = Date.parse(input.processStartedAt)
  if (!usage || !Number.isFinite(eventAt) || !Number.isFinite(startedAt) || !Number.isFinite(input.nowMs) ||
    eventAt < startedAt || eventAt > input.nowMs || eventAt < previousAt) return null
  if (eventAt === previousAt && (usage.sourceEventAt !== previous.sourceEventAt || usage.usedTokens !== previous.usedTokens ||
    usage.windowTokens !== previous.windowTokens || usage.pct !== previous.pct || previous.sourceSize === input.proof.size)) return null
  if (hasCodexCompactionAtOrAfter(tail, eventAt)) return null
  const anchor: StoredContextUsage = eventAt === previousAt ? { ...previous, sourceSize: input.proof.size } : { ...usage, sourceSize: input.proof.size }
  delete anchor.quiescentVerifiedAt
  return anchor
}

function hasCodexCompactionAtOrAfter(tail: string, eventAtMs: number): boolean {
  for (const line of tail.split('\n')) {
    let entry: { type?: unknown; timestamp?: unknown }
    try { entry = JSON.parse(line) } catch { continue }
    if (entry.type !== 'compacted') continue
    const at = Date.parse(String(entry.timestamp ?? ''))
    // An unreadable boundary time cannot be placed before the sample, so it counts as after it.
    if (!Number.isFinite(at) || at >= eventAtMs) return true
  }
  return false
}

/** Event time, or a later quiescence proof of that same event, whichever proves currency. */
export function codexUsageEvidenceAtMs(usage: StoredContextUsage | undefined | null): number {
  const eventAt = Date.parse(usage?.sourceEventAt ?? '')
  if (!Number.isFinite(eventAt)) return NaN
  const quiescentAt = Date.parse(usage?.quiescentVerifiedAt ?? '')
  return Number.isFinite(quiescentAt) && quiescentAt >= eventAt && Number.isInteger(usage?.sourceSize) ? quiescentAt : eventAt
}

// Codex's native mid-turn compaction runs inside an open provider turn even when
// the TUI displays an empty composer. Only an explicit end of the current turn
// in the process-owned rollout establishes an idle boundary for terminal input.
export function codexCompactWriteRefusal(proof: CodexResetSourceProof, renew: () => CodexResetSourceProof | null,
  issuedAt: string, processStartedAt: string, now: number): 'native_turn_active' | 'native_turn_unverified' | 'native_compact_observed' | null {
  const tail = readProvenCodexUsageTail(proof)
  if (!tail?.endsWith('\n')) return 'native_turn_unverified'
  const lines = tail.trimEnd().split('\n')
  let coversIssue = proof.size <= MAX_CODEX_USAGE_TAIL_BYTES
  if (!coversIssue) lines.shift()
  let turnId: string | undefined
  let idle = false
  let lastAt = -Infinity
  const born = Date.parse(processStartedAt)
  const issued = Date.parse(issuedAt)
  if (!Number.isFinite(born) || !Number.isFinite(issued)) return 'native_turn_unverified'
  try {
    for (const line of lines) {
      const row = JSON.parse(line)
      // A discarded leading fragment could be a large compacted row. Require
      // coverage back to issuance before treating the retained suffix as idle.
      if (!coversIssue && Date.parse(row.timestamp) <= issued) coversIssue = true
      const event = row.type === 'event_msg' ? row.payload?.type : undefined
      if (row.type !== 'compacted' && event !== 'task_started' && event !== 'task_complete' && event !== 'turn_aborted') continue
      const at = Date.parse(row.timestamp)
      if (!Number.isFinite(at) || at > now || at < lastAt) return 'native_turn_unverified'
      lastAt = at
      if (at < born) continue
      if (row.type === 'compacted') {
        if (at > issued) return 'native_compact_observed'
        continue
      }
      const id = row.payload.turn_id
      if (typeof id !== 'string' || !id.trim()) return 'native_turn_unverified'
      if (event === 'task_started') {
        if (turnId && !idle && turnId !== id) return 'native_turn_unverified'
        turnId = id
        idle = false
      } else {
        if (turnId && turnId !== id) return 'native_turn_unverified'
        turnId = id
        idle = true
      }
    }
  } catch { return 'native_turn_unverified' }
  if (!turnId) return 'native_turn_unverified'
  if (!idle) return 'native_turn_active'
  if (!coversIssue) return 'native_turn_unverified'
  const current = renew()
  return sameCodexResetSource(proof, current) && current?.size === proof.size ? null : 'native_turn_unverified'
}

/** Read the latest complete provider profile from the already-proven file generation. */
export function readProvenCodexProfile(proof: CodexResetSourceProof, startedAt: string, now: number):
  { model: string; effortLevel: string | null; observedAt: string } | null {
  const birth = Date.parse(startedAt)
  const tail = readProvenCodexUsageTail(proof)
  if (!Number.isFinite(birth) || !tail?.endsWith('\n')) return null
  const lines = tail.trimEnd().split('\n')
  if (proof.size > MAX_CODEX_USAGE_TAIL_BYTES) lines.shift()
  for (const line of lines.reverse()) {
    try {
      const row = JSON.parse(line)
      if (row.type !== 'turn_context') continue
      const at = Date.parse(row.timestamp)
      if (!(at >= birth && at <= now)) return null
      const profile = resolveCodexProfile({
        payloadModel: row.payload?.model,
        payloadEffort: row.payload?.effortLevel ?? row.payload?.effort ?? row.payload?.reasoning_effort
      })
      return profile.model ? { ...profile, model: profile.model, observedAt: new Date(at).toISOString() } : null
    } catch { return null }
  }
  return null
}
