import { createHash } from 'node:crypto'
import type { AgentInstanceRecord } from './agents-service.js'
import type { WorkspaceRecord } from './workspaces.js'

export type ProviderCapacityScope = 'agent' | 'family'
export type ProviderCapacityKind = 'individual_quota' | 'organization_spend_limit'

// Where a detection's evidence came from. Only a line the provider itself emitted may suppress; the
// classification is stored instead of the transcript so Cockpit can show provenance without the
// runtime keeping conversational payloads.
export type ProviderCapacitySourceClass = 'provider_error_line'

// Who supplied the text a detection is drawn from. This is the actual provenance boundary, and it
// is deliberately a property of the CALL PATH rather than of the text: only the runtime observing a
// pane it owns can witness a provider refusal.
//
// An agent is never a trustworthy witness about its own capacity. It has no privileged access to
// the provider error, it is self-interested (a suppression stops it being woken), and the Claude
// scope is family-wide, so one caller could pause every sibling. Text-shape heuristics cannot fix
// that, because the caller controls the text. So a self-report may never create durable state.
export type ProviderCapacityReportSource = 'bound_pane_capture' | 'agent_self_report'

export interface ProviderCapacitySuppression {
  active: true
  provider: 'antigravity' | 'claude'
  kind: ProviderCapacityKind
  scope: ProviderCapacityScope
  family: string
  agentId?: string
  reason: string
  sourceClass: ProviderCapacitySourceClass
  evidenceHash: string
  detectedAt: string
  nextRetryAt?: string
  clearRequired: boolean
  fingerprint: string
}

export interface ProviderCapacityDetection {
  provider: 'antigravity' | 'claude'
  kind: ProviderCapacityKind
  scope: ProviderCapacityScope
  reason: string
  sourceClass: ProviderCapacitySourceClass
  evidenceHash: string
  retryAfterMs?: number
  retryAt?: string
  fingerprint: string
}

// These are the provider messages observed in the live panes. Keep the fixtures here so the
// parser tests exercise the same wording that motivated the gate, rather than a generic 429.
export const PROVIDER_CAPACITY_FIXTURES = {
  antigravityIndividualQuota:
    'You have reached your individual quota limit. Please try again later. Your quota resets in 2 hours.',
  antigravityIndividualQuotaReached:
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 162h23m21s.',
  claudeOrganizationSpendLimit:
    "You've reached your organization's monthly spend limit. Please try again later.",
} as const

const MAX_RETRY_MS = 30 * 24 * 60 * 60 * 1000

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function parseCompoundDuration(text: string): number | undefined {
  const match = text.match(
    /(?:reset(?:s)?|retry|try again|available)\s+(?:in|after)\s+((?:\d+\s*d\s*)?(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?(?:\d+\s*s)?)(?=[.\s,;]|$)/i
  )
  if (!match || !match[1]) return undefined
  const raw = match[1].trim()
  if (!raw) return undefined
  if (!/[dhms]/i.test(raw)) return undefined
  if (/[a-ce-gijkln-rt-z]/i.test(raw)) return undefined

  const parts = raw.match(/^(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/i)
  if (!parts) return undefined
  const [, d, h, m, s] = parts
  if (!d && !h && !m && !s) return undefined

  let ms = 0
  if (d) ms += Number(d) * 24 * 60 * 60 * 1000
  if (h) ms += Number(h) * 60 * 60 * 1000
  if (m) ms += Number(m) * 60 * 1000
  if (s) ms += Number(s) * 1000
  return ms > 0 ? ms : undefined
}

function retryAfterMsFromText(text: string): number | undefined {
  const compound = parseCompoundDuration(text)
  if (compound !== undefined) {
    return Math.min(compound, MAX_RETRY_MS)
  }

  const match = text.match(
    /(?:reset(?:s)?|retry|try again|available)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)/i
  )
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = match[2].toLowerCase()
  const multiplier = unit.startsWith('day')
    ? 24 * 60 * 60 * 1000
    : unit.startsWith('hour') || unit.startsWith('hr')
      ? 60 * 60 * 1000
      : unit.startsWith('sec')
        ? 1000
        : 60 * 1000
  return Math.min(Math.ceil(value * multiplier), MAX_RETRY_MS)
}

function retryAtFromText(text: string): string | undefined {
  const match = text.match(/(?:reset(?:s)?|retry|available)\s+(?:at|on)\s+((?:20|21)\d{2}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?))/i)
  if (!match) return undefined
  const timestamp = Date.parse(match[1])
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined
}

// A bounded, non-sensitive description of WHY a suppression exists. The observed text is
// deliberately not part of it: a stored reason of 500 characters cut from an agent's own
// prose can be the reason, and that stored reason did not even match the pattern that supposedly
// produced it, because the matching phrase sat past the cut. Evidence that cannot be checked
// against the rule it claims to satisfy is not evidence.
const CAPACITY_REASONS: Record<ProviderCapacityKind, string> = {
  individual_quota: 'the provider reported an individual quota limit in the agent\'s bound pane',
  organization_spend_limit: 'the provider reported an organization spend limit in the agent\'s bound pane'
}

export function detectProviderCapacityResponse(input: {
  family: string
  text: string
}): ProviderCapacityDetection | null {
  const text = normalizeText(input.text)
  if (!text) return null
  // Defence in depth: callers are expected to pass text already narrowed by
  // selectProviderCapacityObservationText, but reportProviderCapacityAsync is reachable directly.
  if (containsAgentAuthoredOutput(input.text)) return null
  const family = input.family.toLowerCase()
  const evidenceHash = providerCapacityObservationHash(text)

  const build = (
    provider: 'antigravity' | 'claude',
    kind: ProviderCapacityKind,
    scope: ProviderCapacityScope
  ): ProviderCapacityDetection => ({
    provider,
    kind,
    scope,
    reason: CAPACITY_REASONS[kind],
    sourceClass: 'provider_error_line',
    evidenceHash,
    retryAfterMs: retryAfterMsFromText(text),
    retryAt: retryAtFromText(text),
    // Stable per provider outcome rather than per transcript, so repeated genuine output refreshes
    // one attention identity instead of minting a new one on every wording difference.
    fingerprint: `${provider}:${kind}:${scope}`
  })

  if (family === 'antigravity' && /individual\s+(?:quota|usage)\s+(?:limit|reached)/i.test(text)) {
    return build('antigravity', 'individual_quota', 'agent')
  }

  if (family === 'claude' && /(?:organization|organisation|org(?:anization)?)['’]?s?\s+(?:monthly\s+)?spend\s+limit/i.test(text)) {
    return build('claude', 'organization_spend_limit', 'family')
  }

  return null
}

function recordMap(workspace: Pick<WorkspaceRecord, 'metadata'>): Record<string, unknown> {
  const value = workspace.metadata?.capacitySuppressions
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function asSuppression(value: unknown): ProviderCapacitySuppression | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.active !== true || (record.scope !== 'agent' && record.scope !== 'family')) return null
  if (typeof record.provider !== 'string' || typeof record.kind !== 'string' || typeof record.family !== 'string') return null
  if (typeof record.reason !== 'string' || typeof record.detectedAt !== 'string' || typeof record.fingerprint !== 'string') return null
  // A record without a source classification was written by the pre-provenance detector, which
  // could not distinguish a provider refusal from an agent talking about one. Its provenance is
  // unknowable after the fact, so it is not honoured: a genuine limit re-detects on the next wake,
  // whereas a false one - such as a family suppression that survives its own clearance -
  // would otherwise block a whole family indefinitely with no way to tell which it was.
  if (record.sourceClass !== 'provider_error_line') return null
  return record as unknown as ProviderCapacitySuppression
}

export function providerCapacityKey(scope: ProviderCapacityScope, agent: Pick<AgentInstanceRecord, 'id' | 'family'>): string {
  return scope === 'family' ? `family:${agent.family}` : `agent:${agent.id}`
}

export function readProviderCapacitySuppressions(workspace: WorkspaceRecord): ProviderCapacitySuppression[] {
  return Object.values(recordMap(workspace)).map(asSuppression).filter((value): value is ProviderCapacitySuppression => Boolean(value))
}

export function readProviderCapacitySuppression(
  agent: Pick<AgentInstanceRecord, 'id' | 'family'>,
  workspace: Pick<WorkspaceRecord, 'metadata'> | null | undefined,
  nowMs = Date.now()
): ProviderCapacitySuppression | null {
  if (!workspace) return null
  const records = recordMap(workspace)
  const family = asSuppression(records[`family:${agent.family}`])
  const individual = asSuppression(records[`agent:${agent.id}`])
  const suppression = individual || family
  if (!suppression) return null
  if (suppression.nextRetryAt && Date.parse(suppression.nextRetryAt) <= nowMs) return null
  return suppression
}

export function buildProviderCapacitySuppression(input: {
  agent: Pick<AgentInstanceRecord, 'id' | 'family'>
  detection: ProviderCapacityDetection
  detectedAtMs: number
}): ProviderCapacitySuppression {
  const absoluteRetryAtMs = input.detection.retryAt ? Date.parse(input.detection.retryAt) : Number.NaN
  const retryAfterMs = Number.isFinite(absoluteRetryAtMs)
    ? Math.min(Math.max(0, absoluteRetryAtMs - input.detectedAtMs), MAX_RETRY_MS)
    : input.detection.retryAfterMs
  const nextRetryAt = retryAfterMs && retryAfterMs > 0
    ? new Date(input.detectedAtMs + Math.min(retryAfterMs, MAX_RETRY_MS)).toISOString()
    : undefined
  return {
    active: true,
    provider: input.detection.provider,
    kind: input.detection.kind,
    scope: input.detection.scope,
    family: input.agent.family,
    ...(input.detection.scope === 'agent' ? { agentId: input.agent.id } : {}),
    reason: input.detection.reason,
    sourceClass: input.detection.sourceClass,
    evidenceHash: input.detection.evidenceHash,
    detectedAt: new Date(input.detectedAtMs).toISOString(),
    ...(nextRetryAt ? { nextRetryAt } : {}),
    clearRequired: !nextRetryAt,
    fingerprint: input.detection.fingerprint
  }
}

export function formatProviderCapacityStatus(suppression: ProviderCapacitySuppression): string {
  const target = suppression.scope === 'family' ? `${suppression.family} family` : suppression.agentId || suppression.family
  const retry = suppression.nextRetryAt ? `; retry after ${suppression.nextRetryAt}` : '; operator clearance required'
  return `${target} suppressed by ${suppression.kind.replaceAll('_', ' ')}${retry}`
}

// The runtime's own injected prompt. Output that a provider produced in response to an automated
// wake sits below the most recent marker; everything above it was already on screen before that
// wake and has either been observed or predates the suppression the caller is deciding about.
const WAKE_MARKER_PATTERN = /\b(?:codorq-wake:|wake:auto\b)/i

export function countProviderWakeMarkers(captured: string): number {
  // Count transcript markers, not a pasted composer or a displayed code/quote copy.
  return captured.split('\n').filter(line => /^\s*(?:codorq-wake:|wake:auto\b)/i.test(line)).length
}
const OBSERVATION_TAIL_LINES = 40

// A line that DISPLAYS the provider message rather than receives it: quoted or fenced text, a diff
// hunk, a grep/sed listing with a path or line-number prefix, a comment, or an identifier from the
// fixture table. A reviewer reading this file in a Claude pane must not pause the Claude family.
const DISPLAY_CONTEXT_PATTERNS: readonly RegExp[] = [
  /^\s*(?:[+-]{1,3}\s|@@\s)/,
  /^\s*(?:\d+[:\t|]|\S+\.(?:ts|js|md|json|txt):\d+)/,
  /^\s*(?:\/\/|#|\*|>|`)/,
  /['"`“”‘’][^'"`“”‘’]*(?:(?:quota|usage)\s+(?:limit|reached)|spend\s+limit)[^'"`“”‘’]*['"`“”‘’]/i,
  /(?:Fixtures|Fixture|IndividualQuota|SpendLimit|fixture)\b/
]

export function isProviderCapacityDisplayContextLine(line: string): boolean {
  return DISPLAY_CONTEXT_PATTERNS.some((pattern) => pattern.test(line))
}

// Markers that prove the AGENT produced this output rather than the provider refusing the turn.
// This is the provenance boundary the per-line display filter above cannot supply: an agent's
// explanation is ordinary prose, so no per-line shape distinguishes it, and the sentence that
// matters may sit on an unmarked continuation line - so a paragraph saying the limit had been
// cleared could otherwise re-suppress the whole Claude family.
//
// A capacity refusal and an agent turn are mutually exclusive: if the provider refused, the agent
// never spoke. So one marker anywhere in the window disqualifies the WHOLE window, not just its
// own line.
const AGENT_OUTPUT_MARKER_PATTERNS: readonly RegExp[] = [
  /[⏺●]/,
  /\bCalled \S+ \d+ times?\b/i,
  /^\s*(?:⎿|└|│)/m
]

export function containsAgentAuthoredOutput(text: string): boolean {
  return AGENT_OUTPUT_MARKER_PATTERNS.some((pattern) => pattern.test(text))
}

// The part of a pane capture a capacity detector may look at: the tail of the output that appeared
// after the last automated wake marker, minus lines that merely display the message.
export function selectProviderCapacityObservationText(captured: string): string {
  const lines = captured.split('\n')
  let start = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (WAKE_MARKER_PATTERN.test(lines[index])) {
      start = index + 1
      break
    }
  }
  const window = lines.slice(start).slice(-OBSERVATION_TAIL_LINES)
  // The agent spoke in this window, so the provider did not refuse the turn. Yield nothing rather
  // than filtering line by line: the phrase can sit on an unmarked continuation of agent prose.
  if (containsAgentAuthoredOutput(window.join('\n'))) return ''
  return window
    .filter((line) => line.trim().length > 0 && !isProviderCapacityDisplayContextLine(line))
    .join('\n')
}

export function providerCapacityObservationHash(text: string): string {
  return createHash('sha1').update(text.replace(/\s+/g, ' ').trim()).digest('hex')
}
