// Attribution of a session's fixed startup context to the artifacts that cause it.
//
// This is deliberately separate from `context-measurement.ts`: that module samples how much
// context an agent has used in total, which is what the watchdog needs. This module answers the
// different question of *what* the baseline is made of, which is what a budget decision needs.
//
// The distinction that matters here is owned versus unowned. A session's baseline includes the
// host's own system prompt and the manifests of every other configured MCP server; none of that
// is reachable from this repository. Reporting a single "startup cost" number invites the mistake
// of claiming credit for reducing something we never controlled, so the profile keeps the owned
// components itemized and the remainder explicitly unattributed.

export type StartupComponentOwner = 'codorq' | 'operator' | 'host'

export interface StartupComponentInput {
  key: string
  bytes: number
  owner: StartupComponentOwner
  detail?: string
  // Cost paid once per session but *after* the baseline is established — the opening check-in's tool
  // responses, for instance. Folding it into the fixed baseline would overstate what every later
  // turn carries, so it is attributed and reported separately rather than summed in.
  incremental?: boolean
}

export interface StartupComponent extends StartupComponentInput {
  approxTokens: number
}

export interface StartupContextProfileInput {
  components: StartupComponentInput[]
  // Total input tokens of the first request of a session (cache creation + cache read), which is
  // the only figure the transcript states directly. Optional: without it the profile still reports
  // component attribution, it just cannot compute a remainder.
  observedBaselineTokens?: number
}

export interface StartupContextProfile {
  components: StartupComponent[]
  attributedTokens: number
  ownedTokens: number
  // Once-per-session cost that lands after the baseline. Kept out of `attributedTokens` and
  // `ownedTokens` so a target measured against the fixed baseline is not quietly compared against a
  // number that includes it.
  incrementalTokens: number
  incrementalOwnedTokens: number
  observedBaselineTokens?: number
  // Baseline minus everything attributed. Negative values are reported as 0 with `overAttributed`
  // set, which is the honest signal that the byte-to-token approximation drifted rather than a
  // reason to silently clamp and move on.
  unattributedTokens?: number
  overAttributed: boolean
}

// Four bytes per token is the standard English-prose approximation. It is not exact, and every
// figure derived from it is reported as `approx`. The alternative — shipping a tokenizer purely to
// size markdown files — is not worth the dependency for a budgeting decision.
export const BYTES_PER_TOKEN = 4

export function approxTokensFromBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0
  return Math.round(bytes / BYTES_PER_TOKEN)
}

export function buildStartupContextProfile(input: StartupContextProfileInput): StartupContextProfile {
  const components = input.components.map((component) => ({
    ...component,
    approxTokens: approxTokensFromBytes(component.bytes)
  }))
  const sumTokens = (predicate: (component: StartupComponent) => boolean): number =>
    components.filter(predicate).reduce((sum, component) => sum + component.approxTokens, 0)

  const attributedTokens = sumTokens((component) => !component.incremental)
  const ownedTokens = sumTokens((component) => !component.incremental && component.owner === 'codorq')
  const incrementalTokens = sumTokens((component) => component.incremental === true)
  const incrementalOwnedTokens = sumTokens(
    (component) => component.incremental === true && component.owner === 'codorq'
  )

  const observedBaselineTokens = input.observedBaselineTokens
  if (observedBaselineTokens === undefined) {
    return { components, attributedTokens, ownedTokens, incrementalTokens, incrementalOwnedTokens, overAttributed: false }
  }

  const remainder = observedBaselineTokens - attributedTokens
  return {
    components,
    attributedTokens,
    ownedTokens,
    incrementalTokens,
    incrementalOwnedTokens,
    observedBaselineTokens,
    unattributedTokens: Math.max(0, remainder),
    overAttributed: remainder < 0
  }
}

// The first assistant turn of a session is the only record whose input tokens are entirely
// startup material: system prompt, tool manifests, guidance chain, hook output, and the compact
// summary when the session resumed from one. Later turns add conversation, so they cannot serve
// as a baseline. Cache reads count — cached tokens still occupy the window.
export function parseFirstRequestBaselineTokens(transcriptContent: string): number | null {
  for (const line of transcriptContent.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let record: unknown
    try {
      record = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!record || typeof record !== 'object') continue
    const typed = record as { type?: unknown; message?: { usage?: Record<string, unknown> } }
    if (typed.type !== 'assistant') continue
    const usage = typed.message?.usage
    if (!usage) continue
    const created = numeric(usage.cache_creation_input_tokens)
    const read = numeric(usage.cache_read_input_tokens)
    const plain = numeric(usage.input_tokens)
    const total = created + read + plain
    if (total > 0) return total
  }
  return null
}

// A long-lived session re-establishes its baseline after every compaction, and that is the figure
// the operator observed: the reinjected summary plus all the startup material, without the
// conversation it replaced. It is strictly larger than a fresh session's baseline by the size of
// the summary, so the two must never be compared against each other. Returns one entry per
// compaction, in order.
export function parseCompactResumeBaselineTokens(transcriptContent: string): number[] {
  const baselines: number[] = []
  let awaitingFirstRequest = false
  for (const line of transcriptContent.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let record: Record<string, unknown>
    try {
      record = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    if (record.isCompactSummary === true) {
      awaitingFirstRequest = true
      continue
    }
    if (!awaitingFirstRequest || record.type !== 'assistant') continue
    const usage = (record.message as { usage?: Record<string, unknown> } | undefined)?.usage
    if (!usage) continue
    const total =
      numeric(usage.cache_creation_input_tokens) + numeric(usage.cache_read_input_tokens) + numeric(usage.input_tokens)
    if (total <= 0) continue
    baselines.push(total)
    awaitingFirstRequest = false
  }
  return baselines
}

function numeric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function parseRecords(transcriptContent: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = []
  for (const line of transcriptContent.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object') records.push(parsed as Record<string, unknown>)
    } catch {
      continue
    }
  }
  return records
}

function attachmentOf(record: Record<string, unknown>): Record<string, unknown> | null {
  if (record.type !== 'attachment') return null
  const attachment = record.attachment
  return attachment && typeof attachment === 'object' ? (attachment as Record<string, unknown>) : null
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

// Startup material the host injects as attachments rather than as anything measurable on disk: the
// SessionStart hook's output (which on a `source=compact` resume also carries the continuation
// kernel), the skill listing, and the compact summary. Without these, four components of a session's
// baseline are invisible and the Codorq-owned share of it reads lower than it is.
export function parseInjectedStartupComponents(transcriptContent: string): StartupComponentInput[] {
  const records = parseRecords(transcriptContent)
  const components: StartupComponentInput[] = []
  let hookBytes = 0
  let hookEvents = 0

  for (const record of records) {
    if (record.type === 'assistant') break
    const attachment = attachmentOf(record)
    if (!attachment) continue
    if (attachment.type === 'hook_success' && attachment.hookEvent === 'SessionStart') {
      hookBytes += textOf(attachment.stdout).length || textOf(attachment.content).length
      hookEvents += 1
      continue
    }
    if (attachment.type === 'skill_listing') {
      const content = textOf(attachment.content)
      const lines = content.split('\n')
      const codorqBytes = lines
        .filter((line) => /^-\s+codorq/.test(line))
        .reduce((sum, line) => sum + line.length + 1, 0)
      components.push({
        key: 'codorq_skill_listing_entries',
        bytes: codorqBytes,
        owner: 'codorq',
        detail: `${lines.filter((line) => /^-\s+codorq/.test(line)).length} codorq entries in the skill listing`
      })
      components.push({
        key: 'other_skill_listing_entries',
        bytes: Math.max(0, content.length - codorqBytes),
        owner: 'host',
        detail: 'skills this repository does not ship'
      })
    }
  }

  if (hookEvents > 0) {
    components.push({
      key: 'codorq_session_start_hook',
      bytes: hookBytes,
      owner: 'codorq',
      detail:
        hookEvents === 1
          ? 'SessionStart hook output (durable workspace context; continuation kernel on a compact resume)'
          : `${hookEvents} SessionStart hook injections`
    })
  }

  const compactSummary = records.find((record) => record.isCompactSummary === true)
  if (compactSummary) {
    const message = compactSummary.message as { content?: unknown } | undefined
    const content = message?.content
    const bytes = typeof content === 'string' ? content.length : JSON.stringify(content ?? '').length
    components.push({
      key: 'compact_summary',
      bytes,
      owner: 'host',
      detail: 'conversation summary reinjected when this session resumed from a compaction'
    })
  }

  return components
}

// What the session actually loaded, rather than what the post-dedupe design says it should load: a
// report must not assume the one-skill shape while running on a machine whose installed skills are
// still the pre-dedupe ones. The host records every invoked skill by name, and a skill invoked
// after the first request is once-per-session cost that persists from then on rather than part of
// the fixed baseline — so each one is classified by when it first appeared.
//
// Sizes come from the installed files, not from the transcript: the recorded body is clipped once
// it gets large, which would silently under-report the biggest skills.
export function parseLoadedSkillComponents(
  transcriptContent: string,
  installedBytes: (skillName: string) => number
): StartupComponentInput[] {
  const firstSeen = new Map<string, boolean>()
  let baselineEstablished = false
  for (const record of parseRecords(transcriptContent)) {
    if (record.type === 'assistant') baselineEstablished = true
    const attachment = attachmentOf(record)
    if (attachment?.type !== 'invoked_skills' || !Array.isArray(attachment.skills)) continue
    for (const skill of attachment.skills as { name?: unknown }[]) {
      if (typeof skill.name !== 'string' || firstSeen.has(skill.name)) continue
      firstSeen.set(skill.name, baselineEstablished)
    }
  }

  return [...firstSeen.entries()].map(([name, afterBaseline]) => ({
    key: `skill:${name}`,
    bytes: installedBytes(name),
    owner: /^codorq/.test(name) ? ('codorq' as const) : ('host' as const),
    detail: afterBaseline ? 'invoked during the session, persists once loaded' : 'loaded before the first request',
    ...(afterBaseline ? { incremental: true } : {})
  }))
}

// The opening check-in's Codorq tool responses. This is real, once-per-session context, but it lands
// after the baseline rather than in it, so it is reported as incremental. "Opening check-in" ends at
// the second operator-typed message.
export function parseOpeningCheckInToolCost(transcriptContent: string): StartupComponentInput | null {
  const records = parseRecords(transcriptContent)
  const codorqToolUseIds = new Set<string>()
  let bytes = 0
  let responses = 0
  let userTurns = 0

  for (const record of records) {
    if (record.type === 'user' && !record.isMeta && !record.isCompactSummary) {
      const message = record.message as { content?: unknown } | undefined
      const content = message?.content
      const isToolResultTurn =
        Array.isArray(content) &&
        content.some((block) => (block as { type?: unknown })?.type === 'tool_result')
      if (!isToolResultTurn) {
        userTurns += 1
        if (userTurns > 1) break
      }
    }
    const message = record.message as { content?: unknown } | undefined
    const blocks = Array.isArray(message?.content) ? (message?.content as Record<string, unknown>[]) : []
    for (const block of blocks) {
      if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.startsWith('mcp__codorq__')) {
        if (typeof block.id === 'string') codorqToolUseIds.add(block.id)
      }
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        if (!codorqToolUseIds.has(block.tool_use_id)) continue
        const content = block.content
        bytes += typeof content === 'string' ? content.length : JSON.stringify(content ?? '').length
        responses += 1
      }
    }
  }

  if (responses === 0) return null
  return {
    key: 'codorq_opening_checkin_responses',
    bytes,
    owner: 'codorq',
    detail: `${responses} MCP tool responses in the opening check-in`,
    incremental: true
  }
}

export function formatStartupContextProfile(profile: StartupContextProfile): string {
  const lines: string[] = []
  const width = Math.max(...profile.components.map((component) => component.key.length), 12)
  const row = (component: StartupComponent): string =>
    component.key.padEnd(width) +
    '   ' +
    component.owner.padEnd(9) +
    String(component.bytes).padStart(8) +
    String(component.approxTokens).padStart(10)
  const bySize = (a: StartupComponent, b: StartupComponent): number => b.bytes - a.bytes

  lines.push('component'.padEnd(width) + '   owner       bytes   ~tokens')
  for (const component of profile.components.filter((c) => !c.incremental).sort(bySize)) {
    lines.push(row(component))
  }
  lines.push('')
  lines.push(`attributed        ~${profile.attributedTokens} tokens`)
  lines.push(`of which codorq   ~${profile.ownedTokens} tokens`)
  if (profile.observedBaselineTokens !== undefined) {
    lines.push(`observed baseline  ${profile.observedBaselineTokens} tokens (first request of the session)`)
    lines.push(
      `unattributed      ~${profile.unattributedTokens} tokens (not itemized above: host system prompt, other MCP server manifests, and any startup material this profile does not yet measure)`
    )
    if (profile.overAttributed) {
      lines.push('WARNING: attributed exceeds the observed baseline — the 4 bytes/token approximation drifted.')
    }
  }
  const incremental = profile.components.filter((component) => component.incremental).sort(bySize)
  if (incremental.length > 0) {
    lines.push('')
    lines.push('once-per-session, after the baseline (not counted above):')
    for (const component of incremental) lines.push(row(component))
    lines.push(`incremental       ~${profile.incrementalTokens} tokens, of which codorq ~${profile.incrementalOwnedTokens}`)
  }
  return lines.join('\n')
}
