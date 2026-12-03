import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  ContextUsageSchema,
  resolveClaudeWindowTokens,
  modelHasLargeWindowMarker,
  modelHasKnownLargeWindow,
  parseClaudeTranscriptUsage,
  parseCodexRolloutUsage,
  parseStatusLineUsedPct,
  sampleClaudeContextUsage,
  sampleCodexContextUsage,
  sampleStatusLineContextUsage,
  measureContextUsage,
  type ContextMeasurementDeps
} from '../src/core/context-measurement.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixtureDir = join(__dirname, 'fixtures', 'context-measurement')
const claudeTranscript = readFileSync(join(fixtureDir, 'claude-transcript.jsonl'), 'utf8')
const claudeTranscriptHighUsage = readFileSync(join(fixtureDir, 'claude-transcript-high-usage.jsonl'), 'utf8')
const codexRollout = readFileSync(join(fixtureDir, 'codex-rollout.jsonl'), 'utf8')
const claudeTranscriptBare1m158k = readFileSync(join(fixtureDir, 'claude-transcript-bare-1m-158k.jsonl'), 'utf8')

const FIXED_NOW = Date.parse('2026-07-24T12:00:00.000Z')
function depsWith(overrides: Partial<ContextMeasurementDeps> = {}): ContextMeasurementDeps {
  return {
    readFileText: () => null,
    now: () => FIXED_NOW,
    ...overrides
  }
}

test('parseClaudeTranscriptUsage sums input + cache_read + cache_creation of the LAST assistant entry', () => {
  const parsed = parseClaudeTranscriptUsage(claudeTranscript)
  assert.equal(parsed?.usedTokens, 1200 + 45000 + 800)
})

test('parseClaudeTranscriptUsage returns null when no usage present', () => {
  assert.equal(parseClaudeTranscriptUsage('{"type":"user","message":{"content":"hi"}}'), null)
  assert.equal(parseClaudeTranscriptUsage(''), null)
})

test('resolveClaudeWindowTokens picks 1M for [1m] models and known 1M identities, else 200k', () => {
  assert.equal(resolveClaudeWindowTokens('claude-fable-5[1m]'), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('claude-opus-4-8'), 1_000_000)
  assert.equal(resolveClaudeWindowTokens('claude-sonnet-4-6'), 200_000)
  assert.equal(resolveClaudeWindowTokens(undefined), 200_000)
})

test('sampleClaudeContextUsage computes pct against the resolved window', () => {
  const deps = depsWith({ readFileText: () => claudeTranscript })
  const usage = sampleClaudeContextUsage(deps, { transcriptPath: '/x/transcript.jsonl' })
  assert.deepEqual(usage, {
    usedTokens: 47000,
    windowTokens: 200_000,
    pct: 23.5,
    // No model means no window knowledge: the 200k divisor is a fallback, and since 1b840e28
    // a fallback is reported as such rather than passed off as a measurement.
    calibrated: false,
    source: 'claude-transcript',
    measuredAt: '2026-07-24T12:00:00.000Z'
  })
  const usage1m = sampleClaudeContextUsage(deps, { transcriptPath: '/x/t.jsonl', model: 'claude-fable-5[1m]' })
  assert.equal(usage1m?.windowTokens, 1_000_000)
  assert.equal(usage1m?.pct, 4.7)
})

test('sampleClaudeContextUsage returns null when file missing or unparseable', () => {
  assert.equal(sampleClaudeContextUsage(depsWith({ readFileText: () => null }), { transcriptPath: '/nope' }), null)
})

test('parseCodexRolloutUsage reads the LAST token_count event with window', () => {
  const parsed = parseCodexRolloutUsage(codexRollout)
  assert.deepEqual(parsed, { usedTokens: 88000, windowTokens: 272000 })
})

test('sampleCodexContextUsage computes pct from rollout token_count', () => {
  const deps = depsWith({ readFileText: () => codexRollout })
  const usage = sampleCodexContextUsage(deps, { rolloutPath: '/x/rollout.jsonl' })
  assert.equal(usage?.usedTokens, 88000)
  assert.equal(usage?.windowTokens, 272000)
  assert.equal(usage?.pct, 32.35)
  assert.equal(usage?.source, 'codex-rollout')
})

test('parseStatusLineUsedPct converts remaining% to used% for Claude and Codex', () => {
  assert.equal(parseStatusLineUsedPct('Context left until auto-compact: 23%'), 77)
  assert.equal(parseStatusLineUsedPct('  18% context left  '), 82)
  assert.equal(parseStatusLineUsedPct('no status here'), null)
})

test('sampleStatusLineContextUsage yields pct-only usage via captured pane text', () => {
  const deps = depsWith({ capturePaneText: () => '12% until auto-compact' })
  const usage = sampleStatusLineContextUsage(deps, { paneTarget: 'tns-codorq:0.1' })
  assert.deepEqual(usage, { pct: 88, calibrated: false, source: 'status-line', measuredAt: '2026-07-24T12:00:00.000Z' })
  // no capturePaneText dep -> null
  assert.equal(sampleStatusLineContextUsage(depsWith(), { paneTarget: 'x' }), null)
})

test('ContextUsageSchema validates a full sample and a pct-only sample, rejects missing pct / bad source', () => {
  assert.doesNotThrow(() => ContextUsageSchema.parse({ usedTokens: 1, windowTokens: 2, pct: 50, source: 'claude-transcript', measuredAt: 'now' }))
  assert.doesNotThrow(() => ContextUsageSchema.parse({ pct: 77, source: 'status-line', measuredAt: 'now' }))
  assert.throws(() => ContextUsageSchema.parse({ source: 'status-line', measuredAt: 'now' }))
  assert.throws(() => ContextUsageSchema.parse({ pct: 10, source: 'bogus', measuredAt: 'now' }))
})

test('measureContextUsage dispatches by family and falls back to the status line', () => {
  const claudeDeps = depsWith({ readFileText: () => claudeTranscript })
  assert.equal(measureContextUsage(claudeDeps, { family: 'claude', transcriptPath: '/t' })?.source, 'claude-transcript')

  const codexDeps = depsWith({ readFileText: () => codexRollout })
  assert.equal(measureContextUsage(codexDeps, { family: 'codex', rolloutPath: '/r' })?.source, 'codex-rollout')

  const gemDeps = depsWith({ readFileText: () => claudeTranscript })
  assert.equal(measureContextUsage(gemDeps, { family: 'gemini', transcriptPath: '/t' })?.source, 'antigravity-transcript')

  const fallbackDeps = depsWith({ readFileText: () => null, capturePaneText: () => '5% context left' })
  assert.equal(measureContextUsage(fallbackDeps, { family: 'codex', rolloutPath: '/missing', paneTarget: 'p' })?.source, 'status-line')

  assert.equal(measureContextUsage(depsWith(), { family: 'claude' }), null)
})

test('a status-line reading never displaces an available transcript measurement (a06ab34e)', () => {
  // Both sources available: the calibrated transcript wins, and the status line's
  // effective-window percentage is not what reaches the policy.
  const deps = depsWith({
    readFileText: () => claudeTranscriptBare1m158k,
    capturePaneText: () => '4% until auto-compact'
  })
  const usage = measureContextUsage(deps, {
    family: 'claude',
    transcriptPath: '/t',
    model: 'claude-opus-4-8',
    paneTarget: 'tns-codorq:0.1'
  })
  assert.equal(usage?.source, 'claude-transcript')
  assert.equal(usage?.pct, 15.8)
  assert.equal(usage?.calibrated, undefined, 'transcript samples are calibrated by construction')

  // Only when the transcript yields nothing does the status line answer, and then the
  // sample is explicitly marked uncalibrated so the policy can refuse to act on it.
  const fallback = measureContextUsage(depsWith({ readFileText: () => null, capturePaneText: () => '4% until auto-compact' }), {
    family: 'claude',
    transcriptPath: '/missing',
    paneTarget: 'tns-codorq:0.1'
  })
  assert.equal(fallback?.source, 'status-line')
  assert.equal(fallback?.pct, 96)
  assert.equal(fallback?.calibrated, false)
})

test('resolveClaudeWindowTokens infers the 1M window from usage when the model lacks the [1m] marker (6a596d46)', () => {
  // Bare model (as the post-response hook passes) + >200k used must NOT resolve to 200k.
  assert.equal(resolveClaudeWindowTokens('claude-opus-4-8', 569575), 1_000_000)
  assert.equal(resolveClaudeWindowTokens(undefined, 300_000), 1_000_000)
  // Under the standard window, on a model that is NOT a known 1M identity: stays 200k.
  assert.equal(resolveClaudeWindowTokens('claude-sonnet-4-6', 47_000), 200_000)
  // Marker still wins regardless of usage.
  assert.equal(resolveClaudeWindowTokens('claude-fable-5[1m]', 10), 1_000_000)
})

test('a bare 1M model at 158k used reads 15.8%, not 79% (a06ab34e)', () => {
  // The production defect: no [1m] marker, and 158k is UNDER the 200k standard window, so
  // neither the marker path nor the >200k inference fires. Before the model registry this
  // resolved to 200k and reported 79%, which is past the default 55% soft threshold.
  const deps = depsWith({ readFileText: () => claudeTranscriptBare1m158k })
  const usage = sampleClaudeContextUsage(deps, { transcriptPath: '/x/t.jsonl', model: 'claude-opus-4-8' })
  assert.equal(usage?.usedTokens, 158_000)
  assert.equal(usage?.windowTokens, 1_000_000)
  assert.equal(usage?.pct, 15.8)
  assert.equal(usage?.overWindow, undefined)

  // Same transcript on a standard-window model still reads against 200k.
  const standard = sampleClaudeContextUsage(deps, { transcriptPath: '/x/t.jsonl', model: 'claude-sonnet-4-6' })
  assert.equal(standard?.windowTokens, 200_000)
  assert.equal(standard?.pct, 79)
})

test('modelHasKnownLargeWindow matches only allowlisted identities, across model-string shapes', () => {
  assert.equal(modelHasKnownLargeWindow('claude-opus-4-8'), true)
  assert.equal(modelHasKnownLargeWindow('claude-opus-4-8-20260501'), true)
  assert.equal(modelHasKnownLargeWindow('anthropic/claude-opus-4-8'), true)
  assert.equal(modelHasKnownLargeWindow('CLAUDE-OPUS-4-8'), true)
  // Operator confirmation 2026-08-17 (task 1b840e28) and 2026-09-23 (task 62c5a151):
  // every Claude Opus session in this deployment runs the 1M window, so the Opus identities are listed by name.
  assert.equal(modelHasKnownLargeWindow('claude-opus-5'), true)
  assert.equal(modelHasKnownLargeWindow('claude-opus-5-5'), true)
  assert.equal(modelHasKnownLargeWindow('claude-opus-5-5-20260901'), true)
  assert.equal(modelHasKnownLargeWindow('anthropic/claude-opus-5-5'), true)
  assert.equal(modelHasKnownLargeWindow('CLAUDE-OPUS-5-5'), true)
  assert.equal(resolveClaudeWindowTokens('claude-opus-5-5', 158_000), 1_000_000)
  assert.equal(modelHasKnownLargeWindow('claude-opus-4-7'), true)
  // Operator confirmation 2026-08-18 (task 9aec6f4e): claude-sonnet-5 runs 1M window.
  assert.equal(modelHasKnownLargeWindow('claude-sonnet-5'), true)
  assert.equal(resolveClaudeWindowTokens('claude-sonnet-5', 50_000), 1_000_000)
  // Still no blanket claude-* upgrade, and no `claude-opus` family prefix either: an
  // unreleased Opus must read as unknown, not as a confident 1M.
  assert.equal(modelHasKnownLargeWindow('claude-opus-6'), false)
  assert.equal(modelHasKnownLargeWindow('claude-sonnet-4-6'), false)
  assert.equal(modelHasKnownLargeWindow('claude-opus-4-80'), false)
  assert.equal(modelHasKnownLargeWindow('some-other-model'), false)
  assert.equal(modelHasKnownLargeWindow(undefined), false)

  // claude-fable-5 is deliberately not allowlisted: it has been seen carrying [1m], but a
  // marker is per-session and its bare-identity window is unconfirmed. Pinned so the
  // decision is visible rather than looking like an oversight — a tagged fable-5 session
  // still resolves to 1M through the marker, which is the only evidence there actually is.
  assert.equal(modelHasKnownLargeWindow('claude-fable-5'), false)
  assert.equal(resolveClaudeWindowTokens('claude-fable-5', 158_000), 200_000)
  assert.equal(resolveClaudeWindowTokens('claude-fable-5[1m]', 158_000), 1_000_000)
})

test('modelHasLargeWindowMarker detects the [1m]/1m tag', () => {
  assert.equal(modelHasLargeWindowMarker('claude-fable-5[1m]'), true)
  assert.equal(modelHasLargeWindowMarker('claude-opus-4-8'), false)
  assert.equal(modelHasLargeWindowMarker(undefined), false)
})

test('sampleClaudeContextUsage on a live 1M session (bare hook model) yields pct<100, not >100 (6a596d46)', () => {
  const deps = depsWith({ readFileText: () => claudeTranscriptHighUsage })
  const usage = sampleClaudeContextUsage(deps, { transcriptPath: '/x/t.jsonl', model: 'claude-opus-4-8' })
  assert.equal(usage?.usedTokens, 569575)
  assert.equal(usage?.windowTokens, 1_000_000)
  assert.equal(usage?.pct, 56.96)
  assert.equal(usage?.overWindow, undefined)
})

test('pct is clamped to 100 with an overWindow flag when used exceeds the window', () => {
  const overflowTranscript = '{"type":"assistant","message":{"usage":{"input_tokens":1500000,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}'
  const usage = sampleClaudeContextUsage(depsWith({ readFileText: () => overflowTranscript }), { transcriptPath: '/x', model: 'claude-opus-4-8' })
  assert.equal(usage?.pct, 100)
  assert.equal(usage?.overWindow, true)

  const overflowRollout = '{"type":"token_count","info":{"total_token_usage":{"total_tokens":300000},"model_context_window":272000}}'
  const codexUsage = sampleCodexContextUsage(depsWith({ readFileText: () => overflowRollout }), { rolloutPath: '/r' })
  assert.equal(codexUsage?.pct, 100)
  assert.equal(codexUsage?.overWindow, true)
})
