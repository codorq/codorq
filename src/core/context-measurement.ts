import { z } from 'zod'

export const ContextUsageSourceSchema = z.enum([
  'claude-transcript',
  'codex-rollout',
  'antigravity-transcript',
  'status-line'
])
export type ContextUsageSource = z.infer<typeof ContextUsageSourceSchema>

// usedTokens/windowTokens are optional because the universal status-line fallback
// only yields a percentage — pct is the actionable signal every source produces.
export const ContextUsageSchema = z.object({
  usedTokens: z.number().int().nonnegative().optional(),
  windowTokens: z.number().int().positive().optional(),
  pct: z.number().nonnegative(),
  // Set when usedTokens exceeds the resolved windowTokens: pct is clamped to 100 so
  // it never silently reads >100 (which would misfire Slice 5 thresholds), and this
  // flag keeps the miscalibration visible instead of hidden.
  overWindow: z.boolean().optional(),
  // False when pct did not come from used/window against a window this runtime resolved,
  // but from the client's own status line — which reports against the EFFECTIVE
  // auto-compact window, not the true one. Such a percentage cannot be compared with the
  // policy thresholds, so it is marked rather than silently trusted. Absent means
  // calibrated (every transcript/rollout sample, and every row written before a06ab34e).
  calibrated: z.boolean().optional(),
  source: ContextUsageSourceSchema,
  measuredAt: z.string().min(1),
  // Timestamp of the actual client usage event, not the time a historical file was reread.
  sourceEventAt: z.string().datetime().optional()
}).strict()
export type ContextUsage = z.infer<typeof ContextUsageSchema>

// Stored binding rows only; client heartbeats are still validated against ContextUsageSchema, so
// they cannot supply either field (task 5ca7025c). sourceSize is the proven rollout size the sample
// was read through; quiescentVerifiedAt is when the runtime last re-proved that the same process
// still holds that exact rollout, unchanged in size, with this event still its newest usage record.
// It never relabels sourceEventAt or measuredAt.
export const StoredContextUsageSchema = ContextUsageSchema.extend({
  sourceSize: z.number().int().nonnegative().optional(),
  quiescentVerifiedAt: z.string().datetime().optional()
}).strict()
export type StoredContextUsage = z.infer<typeof StoredContextUsageSchema>

export interface ContextMeasurementDeps {
  readFileText(path: string): string | null
  capturePaneText?(paneTarget: string): string | null
  now(): number
}

const CLAUDE_DEFAULT_WINDOW_TOKENS = 200_000
const CLAUDE_1M_WINDOW_TOKENS = 1_000_000

// A [1m] marker on the model string (e.g. "claude-fable-5[1m]") is a per-SESSION signal:
// the client reports it when the 1M-context beta is active for that session, and it can
// appear on any model. It is not a statement about the model identity — that is what the
// allowlist below is for. The post-response hook often passes the BARE model, so callers
// that can resolve the runtime's tagged model (e.g. the agent record) prefer it here.
export function modelHasLargeWindowMarker(model?: string | null): boolean {
  return !!model && /(\[1m\]|\b1m\b|-1m\b)/i.test(model)
}

// Model identities this runtime runs on a 1M window. The marker and the >200k inference
// below both fail for the common production case — a bare model string under 200k used
// tokens — so the window has to be known from the identity itself. This is an explicit
// allowlist, never a "claude-* implies 1M" heuristic: mapping a genuinely 200k model to
// 1M would under-report usage by 5x and let a session run into the wall un-compacted.
// Admission rule: an identity belongs here only once the operator (or a task acceptance
// criterion, as with claude-opus-4-8 in a06ab34e) confirms that EVERY session on that
// model runs on 1M in this deployment — a [1m] marker sighting is not sufficient, since
// the marker is per-session.
// The rule stands; the cost asymmetry it USED to be justified by does not. That
// justification read "a missing 1M identity only costs an early compact directive", and
// 1b840e28 is the counter-example: a missing entry inflates pct by 5x, which fires the
// boundary CLEAR path (threshold 45) at ~9% real usage and the lead's soft compact at ~14%.
// Two healthy Opus 5 panes were cleared at 13-14% real usage, and one of them obeyed —
// costing not just context but IDENTITY: agent 563 expired with reason `exit` and returned
// as 569 with its roles reduced to [dev] until the lead restored them. So weigh the real
// risks when extending this list: a missing 1M identity destroys live sessions and their
// identity/role state, while a wrongly listed 200k identity lets a session reach the wall
// un-compacted. Both are severe, which is why the list is neither long nor a heuristic —
// and why an identity that satisfies neither list must read as uncalibrated (below) rather
// than borrow the small window.
// claude-opus-5 and claude-opus-4-7 both rest on operator confirmation dated 2026-08-17
// (task 1b840e28): every Claude Opus session in this deployment runs the 1M window. That is
// the admission evidence, not the inference from the live sample — though the sample agrees,
// two Opus 5 panes were cleared at a computed 65% while reading 13-14% against 139K/1M, and
// 130K/200_000 = 65% identifies the divisor exactly.
// claude-sonnet-5 rests on operator confirmation dated 2026-08-18 (task 9aec6f4e): Sonnet 5
// runs the 1M window in this deployment. Corroborated mechanically: a Sonnet pane was observed
// holding 239K, which exceeds the 200k default window independently of assertion.
// The entries stay concrete identities rather than a `claude-opus` family prefix: a prefix
// would hand an unreleased Opus a confident 1M assumption, and the whole point of the
// calibration split below is that an unrecognised model must read as unknown.
const CLAUDE_1M_MODEL_PREFIXES = ['claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5'] as const

// Model identities confirmed to run on the standard 200k window. This list exists only so
// that a recognised small-window model stays CALIBRATED — the window number it produces is
// the same one an unrecognised model would get. Everything not on either list is a model
// this runtime has no window knowledge about, and it now says so (see resolveClaudeWindow)
// instead of quietly assuming the small window.
// claude-fable-5 is deliberately on neither list: it is tier 6 in the fleet seed and has
// been observed carrying [1m], but its bare-identity window is unconfirmed — that is an
// open question, and an open question must read as uncalibrated, not as 200k.
const CLAUDE_200K_MODEL_PREFIXES = [
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
  'claude-haiku-4-6'
] as const

// Model strings arrive in several shapes: bare ("claude-opus-4-8"), dated
// ("claude-opus-4-8-20260501"), tagged ("claude-opus-4-8[1m]"), or provider-qualified
// ("anthropic/claude-opus-4-8"). Normalize to the bare id before matching.
function normalizeModelId(model: string): string {
  const withoutProvider = model.trim().toLowerCase().split('/').pop() ?? ''
  return withoutProvider.replace(/\[[^\]]*\]/g, '').trim()
}

function matchesPrefixList(id: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => id === prefix || id.startsWith(`${prefix}-`))
}

export function modelHasKnownLargeWindow(model?: string | null): boolean {
  if (!model) return false
  return matchesPrefixList(normalizeModelId(model), CLAUDE_1M_MODEL_PREFIXES)
}

export function modelHasKnownStandardWindow(model?: string | null): boolean {
  if (!model) return false
  return matchesPrefixList(normalizeModelId(model), CLAUDE_200K_MODEL_PREFIXES)
}

// Which model string a measurement should actually be taken against. Nothing strips the [1m]
// marker on the way in — in the common case NO model reaches the measurement at all: Claude
// Code's post-response hook payload carries no `model` field and CODORQ_MODEL is set nowhere,
// so context-measurement-heartbeat.mjs omits --model and the agent record is the only place the
// identity exists. The `measure-context` command used to consult that record only when it
// already carried the marker, which threw away a perfectly good bare identity and handed the
// resolver undefined — the 200k default and a 5x-inflated pct (defect 1b840e28).
// A marked record wins over an unmarked argument (the marker is session truth the hook loses);
// otherwise the record fills in whenever the caller supplied nothing.
export function resolveMeasurementModel(
  callerModel?: string | null,
  recordedModel?: string | null
): string | undefined {
  const caller = callerModel?.trim() || undefined
  const recorded = recordedModel?.trim() || undefined
  if (modelHasLargeWindowMarker(caller)) return caller
  if (recorded && (modelHasLargeWindowMarker(recorded) || !caller)) return recorded
  return caller
}

export interface ResolvedClaudeWindow {
  windowTokens: number
  // False when the window is a fallback assumption rather than something this runtime knows
  // about the session: no [1m] marker, no listed identity, and no used count that proves the
  // larger window. Such a sample still carries a pct so the number stays visible, but the
  // policy's existing uncalibrated guard refuses to act on it.
  calibrated: boolean
}

// The allowlist has now failed three times the same way — a06ab34e (Opus 4.8 at 158k read
// 79%), 6a596d46 (bare hook model, pct >100), and 1b840e28 (Opus 5 at 139k read 65%) — and
// each fix only extended it, which leaves the next unreleased model to be discovered by the
// runtime destroying a pane's context. The allowlist cannot be the only defence, because it
// is guaranteed to be stale for exactly as long as a new model is new.
//
// So the resolver now separates two questions that were previously conflated: which window
// to divide by, and whether that window is KNOWN. An unrecognised model still gets 200k for
// the pct arithmetic (a number is more useful than none for display), but it comes back
// calibrated:false, and evaluateContextPolicyDecision already refuses to act on an
// uncalibrated sample. Failing closed on an unknown model therefore means "do nothing",
// which costs at worst a late compact, instead of "assume the small window", which cost a
// 5x-inflated pct and a clear directive fired at a fifth of real usage.
export function resolveClaudeWindow(model?: string | null, usedTokens?: number | null): ResolvedClaudeWindow {
  if (modelHasLargeWindowMarker(model)) return { windowTokens: CLAUDE_1M_WINDOW_TOKENS, calibrated: true }
  // The runtime's own model tag is frequently absent by the time a sample is taken, so a
  // known 1M model identity is authoritative on its own. Without this, a bare Opus 4.8
  // session at 158k used resolved to the 200k window and read 79% instead of 15.8%,
  // firing a compact directive at roughly a sixth of the real window (defect a06ab34e).
  if (modelHasKnownLargeWindow(model)) return { windowTokens: CLAUDE_1M_WINDOW_TOKENS, calibrated: true }
  // The post-response hook can pass the BARE model (no [1m] marker) even for a live
  // 1M session, which mis-resolved to 200k and produced pct >100 (defect 6a596d46).
  // A used count above the standard window proves the larger window is in play. This stays
  // ahead of the 200k list so a listed model running an unexpected 1M session is still
  // rescued by its own usage rather than pinned to the wrong window.
  if (typeof usedTokens === 'number' && usedTokens > CLAUDE_DEFAULT_WINDOW_TOKENS) {
    return { windowTokens: CLAUDE_1M_WINDOW_TOKENS, calibrated: true }
  }
  if (modelHasKnownStandardWindow(model)) return { windowTokens: CLAUDE_DEFAULT_WINDOW_TOKENS, calibrated: true }
  return { windowTokens: CLAUDE_DEFAULT_WINDOW_TOKENS, calibrated: false }
}

export function resolveClaudeWindowTokens(model?: string | null, usedTokens?: number | null): number {
  return resolveClaudeWindow(model, usedTokens).windowTokens
}

function roundPct(value: number): number {
  return Math.round(value * 100) / 100
}

// pct = used/window, but clamp to 100 and flag when used exceeds the window so a
// miscalibration surfaces as overWindow rather than a silently >100 percentage.
function computeUsagePct(usedTokens: number, windowTokens: number | undefined): { pct: number; overWindow?: boolean } {
  if (!windowTokens || windowTokens <= 0) return { pct: 0 }
  const raw = (usedTokens / windowTokens) * 100
  if (raw > 100) return { pct: 100, overWindow: true }
  return { pct: roundPct(raw) }
}

function parseJsonlLinesReversed(content: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  const lines = content.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line)
      if (obj && typeof obj === 'object') out.push(obj as Record<string, unknown>)
    } catch {
      // Skip malformed / partially-written lines (transcripts are appended live).
    }
  }
  return out
}

// Claude Code transcript (JSONL): the last assistant entry's usage is the current
// context size = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
// (output_tokens are NOT part of the prompt context that carries into the next turn).
export function parseClaudeTranscriptUsage(content: string): { usedTokens: number } | null {
  const parsed = parseClaudeTranscriptUsageRecord(content)
  return parsed ? { usedTokens: parsed.usedTokens } : null
}

function parseClaudeTranscriptUsageRecord(content: string): { usedTokens: number; sourceEventAt?: string } | null {
  for (const obj of parseJsonlLinesReversed(content)) {
    const message = (obj.message ?? obj) as Record<string, unknown> | undefined
    const usage = (message?.usage ?? (obj.usage as unknown)) as Record<string, unknown> | undefined
    if (!usage || typeof usage !== 'object') continue
    const input = numberOr(usage.input_tokens, null)
    const cacheRead = numberOr(usage.cache_read_input_tokens, null)
    const cacheCreation = numberOr(usage.cache_creation_input_tokens, null)
    if (input === null && cacheRead === null && cacheCreation === null) continue
    return { usedTokens: (input ?? 0) + (cacheRead ?? 0) + (cacheCreation ?? 0), sourceEventAt: usageRecordTimestamp(obj) }
  }
  return null
}

// Codex rollout (JSONL under ~/.codex/sessions/): the last token_count event carries
// current-turn usage and the model context window (legacy flat events used total
// usage). Modern event_msg records must not use cumulative session totals. The shape has drifted across Codex
// versions, so probe the known field paths defensively.
export function parseCodexRolloutUsage(content: string): { usedTokens: number; windowTokens?: number } | null {
  const parsed = parseCodexRolloutUsageRecord(content)
  return parsed ? { usedTokens: parsed.usedTokens, windowTokens: parsed.windowTokens } : null
}

function parseCodexRolloutUsageRecord(content: string): { usedTokens: number; windowTokens?: number; sourceEventAt?: string } | null {
  for (const obj of parseJsonlLinesReversed(content)) {
    const type = obj.type === 'event_msg'
      ? readString((obj.payload as Record<string, unknown> | undefined)?.type)
      : readString(obj.type)
    if (type !== 'token_count') continue
    const info = (obj.info ?? (obj.payload as Record<string, unknown> | undefined)?.info ?? obj.payload ?? obj) as Record<string, unknown>
    if (obj.type === 'event_msg' && !info.last_token_usage) return null
    const totalUsage = (info.last_token_usage ?? info.total_token_usage ?? info.total_usage ?? info) as Record<string, unknown>
    const used = numberOr(totalUsage.total_tokens, null) ?? numberOr(totalUsage.tokens, null) ?? numberOr(info.total_tokens, null)
    if (used === null) continue
    const window = numberOr(info.model_context_window, null) ?? numberOr(info.context_window, null) ?? undefined
    return { usedTokens: used, windowTokens: window ?? undefined, sourceEventAt: usageRecordTimestamp(obj) }
  }
  return null
}

// Universal fallback: scrape the client's status line. Claude Code prints some
// variant of "NN% until auto-compact" / "until auto-compact: NN%" and Codex prints
// "NN% context left" / "context left: NN%" — both report the REMAINING percentage,
// so used% = 100 - remaining. The exact wording/ordering drifts across client
// versions, so match the percentage on either side of each keyword phrase.
export function parseStatusLineUsedPct(paneText: string): number | null {
  const claudeRemaining = matchPctAroundKeyword(paneText, /auto-?compact/i)
  if (claudeRemaining !== null) return clampPct(100 - claudeRemaining)
  const codexRemaining = matchPctAroundKeyword(paneText, /context\s+left/i)
  if (codexRemaining !== null) return clampPct(100 - codexRemaining)
  return null
}

function matchPctAroundKeyword(text: string, keyword: RegExp): number | null {
  const before = text.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*%[^\\n]{0,40}?${keyword.source}`, keyword.flags))
  if (before) return Number(before[1])
  const after = text.match(new RegExp(`${keyword.source}[^\\n]{0,40}?(\\d+(?:\\.\\d+)?)\\s*%`, keyword.flags))
  if (after) return Number(after[1])
  return null
}

// Timestamp and token values belong to the same accepted record. An independent shape-only
// scan can lend a newer invalid row's timestamp to stale pre-reset usage (finding 23e1eb06).
function usageRecordTimestamp(record: Record<string, unknown>): string | undefined {
  const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined
}

export function sampleClaudeContextUsage(
  deps: ContextMeasurementDeps,
  opts: { transcriptPath: string; model?: string | null }
): ContextUsage | null {
  const content = deps.readFileText(opts.transcriptPath)
  if (!content) return null
  const parsed = parseClaudeTranscriptUsageRecord(content)
  if (!parsed) return null
  const { windowTokens, calibrated } = resolveClaudeWindow(opts.model, parsed.usedTokens)
  const { pct, overWindow } = computeUsagePct(parsed.usedTokens, windowTokens)
  const sourceEventAt = parsed.sourceEventAt
  return {
    usedTokens: parsed.usedTokens,
    windowTokens,
    pct,
    ...(overWindow ? { overWindow: true } : {}),
    ...(calibrated ? {} : { calibrated: false }),
    source: 'claude-transcript',
    ...(sourceEventAt ? { sourceEventAt } : {}),
    measuredAt: new Date(deps.now()).toISOString()
  }
}

export function sampleCodexContextUsage(
  deps: ContextMeasurementDeps,
  opts: { rolloutPath: string }
): ContextUsage | null {
  const content = deps.readFileText(opts.rolloutPath)
  if (!content) return null
  const parsed = parseCodexRolloutUsageRecord(content)
  if (!parsed) return null
  const windowTokens = parsed.windowTokens
  if (!windowTokens || windowTokens <= 0 || parsed.usedTokens < 0) return null
  const { pct, overWindow } = computeUsagePct(parsed.usedTokens, windowTokens)
  const sourceEventAt = parsed.sourceEventAt
  return {
    usedTokens: parsed.usedTokens,
    windowTokens,
    pct,
    ...(overWindow ? { overWindow: true } : {}),
    source: 'codex-rollout',
    ...(sourceEventAt ? { sourceEventAt } : {}),
    measuredAt: new Date(deps.now()).toISOString()
  }
}

export function sampleStatusLineContextUsage(
  deps: ContextMeasurementDeps,
  opts: { paneTarget: string }
): ContextUsage | null {
  if (!deps.capturePaneText) return null
  const paneText = deps.capturePaneText(opts.paneTarget)
  if (!paneText) return null
  const usedPct = parseStatusLineUsedPct(paneText)
  if (usedPct === null) return null
  return {
    pct: usedPct,
    calibrated: false,
    source: 'status-line',
    measuredAt: new Date(deps.now()).toISOString()
  }
}

// Family dispatch with status-line fallback. Returns null when nothing could be
// measured (the caller then simply omits contextUsage from the heartbeat).
export function measureContextUsage(
  deps: ContextMeasurementDeps,
  input: {
    family?: string | null
    transcriptPath?: string | null
    rolloutPath?: string | null
    model?: string | null
    paneTarget?: string | null
  }
): ContextUsage | null {
  const family = (input.family ?? '').toLowerCase()
  let primary: ContextUsage | null = null
  if (family === 'claude' && input.transcriptPath) {
    primary = sampleClaudeContextUsage(deps, { transcriptPath: input.transcriptPath, model: input.model })
  } else if (family === 'codex' && input.rolloutPath) {
    primary = sampleCodexContextUsage(deps, { rolloutPath: input.rolloutPath })
  } else if (input.transcriptPath) {
    // Antigravity/Gemini transcripts are Claude-shaped JSONL where available. Their model ids
    // are on neither Claude window list, so these samples now come back calibrated:false —
    // deliberate, and the same honesty as for an unknown Claude id: this runtime has never had
    // window knowledge for them, it was only assuming 200k silently.
    primary = sampleClaudeContextUsage(deps, { transcriptPath: input.transcriptPath, model: input.model })
    if (primary) primary = { ...primary, source: 'antigravity-transcript' }
  }
  if (primary) return primary
  if (input.paneTarget) return sampleStatusLineContextUsage(deps, { paneTarget: input.paneTarget })
  return null
}

function numberOr(value: unknown, fallback: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function clampPct(value: number): number {
  if (value < 0) return 0
  if (value > 100) return 100
  return roundPct(value)
}
