import { conversationContentParts } from './conversation-image-references.js'
import { LEAD_AUTOMATED_WAKE_PROMPT } from './lead-continuity.js'

// Short-lived operational history of what an operator and an agent actually said to each other.
//
// The terminal pane is not a usable record: in a representative live session 675 assistant entries
// produced 17 blocks of visible prose, and everything else was tool calls, tool results, injected
// skill bodies and hidden reasoning. This module extracts only the two things a reader wants - what
// the operator typed and what the agent said back - and nothing else reaches storage.
//
// This is not memory. Rows are bounded by age and count and are purged, never promoted.

export type ConversationRole = 'operator' | 'agent'

export interface ConversationMessage {
  /** Stable across re-reads, resume and restart: the transcript entry's own id. */
  sourceId: string
  /** Device/inode identity of the append-only transcript that supplied this entry. */
  sourceStream?: string
  /** Byte offset in the append-only source. It is stable across replay and anchors synthetic holes. */
  sourcePosition?: number
  role: ConversationRole
  content: string
  occurredAt: string
  sessionId?: string
  /** Structured transcript image blocks only; prose XML paths never authorize a filesystem read. */
  imageReferences?: TranscriptImageReference[]
}

export interface TranscriptImageReference {
  ordinal: number
  sourcePath?: string
  dataUrl?: string
}

/**
 * Prompts the runtime injects into a pane. They arrive marked `origin.kind: "human"` and
 * `promptSource: "typed"` - indistinguishable from a real operator turn by provenance alone,
 * because they are typed into the pane by the scheduler - so the `codorq-<verb>:` marker is the
 * only reliable discriminator. The same convention is documented in
 * docs/agents/AGENT_GUIDELINES.md and matched by CONTINUATION_WAKE_PATTERN in
 * src/core/context-stall-recovery.ts; this pattern is deliberately wider because a transcript must
 * also drop compact and clear directives, not just wakes.
 */
const RUNTIME_INJECTED_PROMPT = /^\s*(?:codorq-(?:wake|compact|clear)\s*:|wake:auto\b)/iu

const STANDALONE_NO_CHANGE_REPLIES = new Set([
  'nothing new',
  'nothing new to report',
  'nothing new for lead',
  'nothing new for the lead',
  'no new work',
  'no new tasks',
  'no new updates',
  'no updates',
  'no change',
  'no changes',
  'no actionable changes',
  'nothing actionable',
  'all quiet',
  'brez novih opravil',
  'brez novih opravil za leada',
  'brez sprememb',
  'ni sprememb',
  'nič novega',
  'nic novega',
  'nič novega za leada',
  'nic novega za leada',
  'ni novih opravil',
  'ni novih opravil za leada',
  'brez novih sporočil',
  'brez novih sporocil'
])

export function isRuntimeInjectedPrompt(text: string): boolean {
  return RUNTIME_INJECTED_PROMPT.test(text)
}

/**
 * Matches only the exact automatic generic lead wake (`LEAD_AUTOMATED_WAKE_PROMPT`), preserving
 * ordinary check-ins, directed prompts, approval wakes, compaction/clear recovery, and manual turns.
 */
export function isGenericAutomaticWakePrompt(text: string): boolean {
  return text.trim().toLowerCase() === LEAD_AUTOMATED_WAKE_PROMPT
}

/**
 * Matches standalone short no-change replies (case/whitespace/trailing-punctuation normalized).
 */
export function isStandaloneNoChangeReply(text: string): boolean {
  const normalized = text.trim().replace(/\s+/g, ' ').replace(/[.!]+$/u, '').trim().toLowerCase()
  return normalized.length > 0 && STANDALONE_NO_CHANGE_REPLIES.has(normalized)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Visible assistant prose. `thinking` blocks are hidden reasoning and `tool_use` blocks are calls,
 * so only `text` survives; an assistant turn that made only tool calls contributes nothing.
 */
function assistantText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() || undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text') continue
    const text = readString(block.text)
    if (text) parts.push(text.trim())
  }
  const joined = parts.join('\n\n').trim()
  return joined || undefined
}

/** Native structured image blocks establish attachment provenance; path-shaped prose does not. */
function structuredConversationContent(content: unknown, text: string | undefined): { text?: string; imageReferences?: TranscriptImageReference[] } {
  if (!Array.isArray(content)) return { text }
  const images = content.filter(block => isRecord(block) && (block.type === 'input_image' || block.type === 'image')) as Record<string, unknown>[]
  if (!images.length) return { text }
  const references: TranscriptImageReference[] = []
  let visible = text || ''
  const marked = conversationContentParts(visible).filter(part => part.kind === 'image').length
  for (let ordinal = 0; ordinal < Math.min(images.length, 8); ordinal++) {
    const image = images[ordinal]
    const source = isRecord(image.source) ? image.source : undefined
    const url = readString(image.image_url) || (isRecord(image.image_url) ? readString(image.image_url.url) : undefined)
    const ref: TranscriptImageReference = { ordinal }
    if (url?.startsWith('data:')) ref.dataUrl = url
    else if (source?.type === 'base64' && typeof source.data === 'string' && typeof source.media_type === 'string') {
      ref.dataUrl = `data:${source.media_type};base64,${source.data}`
    } else {
      let path = readString(image.path) || readString(source?.path)
      if (url?.startsWith('file://')) {
        try { const parsed = new URL(url); if (!parsed.hostname || parsed.hostname === 'localhost') path = decodeURIComponent(parsed.pathname) } catch { /* unavailable */ }
      }
      ref.sourcePath = path
    }
    references.push(ref)
    if (ordinal >= marked) visible += '\n\n<image name="attachment"/>'
  }
  if (marked === 0) {
    // Structured image-only turns and interleaved images preserve their source block order.
    visible = content.flatMap(block => {
      if (!isRecord(block)) return []
      if (block.type === 'input_image' || block.type === 'image') return ['<image name="attachment"/>']
      if (['input_text', 'output_text', 'text'].includes(String(block.type))) return readString(block.text)?.trim() || []
      return []
    }).join('\n\n')
  }
  // Literal code consumes raw source positions but never establishes an image marker.
  const visibleImages = conversationContentParts(visible).filter(part => part.kind === 'image')
  const imageReferences = references.flatMap((reference, index) => visibleImages[index]
    ? [{ ...reference, ordinal: visibleImages[index].sourceOrdinal }] : [])
  return { text: visible.trim() || undefined, imageReferences }
}

/**
 * Plain-string operator prose. Structured image turns are handled separately and must contain
 * only text/image blocks; tool results and runtime-injected prompts remain excluded.
 */
function operatorText(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined
  const text = content.trim()
  if (!text) return undefined
  if (isRuntimeInjectedPrompt(text)) return undefined
  return text
}

/**
 * Consumes transcript lines one at a time. Streaming is not an optimisation here: a long-lived
 * rollout reached 3 GB in the field and reading it whole threw
 * `Cannot create a string longer than 0x1fffffe8 characters`, so the primary Operator <-> lead
 * surface captured nothing at all (finding 0a47fab5).
 *
 * `position` is the byte offset of the line within its file. It is only used to build a fallback id
 * for an entry that carries none, and a byte offset is stable no matter where a resumed read
 * started, which an array index is not.
 */
export interface WakeReaderState {
  pendingGenericWake?: boolean
  pendingGenericWakeSessionId?: string
}

export interface ConversationLineReader {
  push(line: string, position: number): ConversationMessage | undefined
  readonly pendingGenericWake?: boolean
  readonly pendingGenericWakeSessionId?: string
  resetWakeState?(): void
}

/** Malformed lines are skipped: transcripts are appended live and the last line is half-written. */
function parseLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function createTranscriptReader(initialWake?: WakeReaderState): ConversationLineReader {
  const initialWakeSessionId = readString(initialWake?.pendingGenericWakeSessionId)
  let pendingGenericWake = Boolean(initialWake?.pendingGenericWake && initialWakeSessionId)
  let pendingGenericWakeSessionId = pendingGenericWake ? initialWakeSessionId : undefined
  let resumedWithWake = pendingGenericWake
  let lastSessionId: string | undefined = pendingGenericWakeSessionId

  const clearWake = () => {
    pendingGenericWake = false
    pendingGenericWakeSessionId = undefined
    resumedWithWake = false
  }

  return {
    get pendingGenericWake() {
      return pendingGenericWake
    },
    get pendingGenericWakeSessionId() {
      return pendingGenericWakeSessionId
    },
    resetWakeState: clearWake,
    push(line, position) {
      const entry = parseLine(line)
      if (!entry) return undefined

      const type = readString(entry.type)
      if (type === 'system') {
        clearWake()
        return undefined
      }
      if (type !== 'user' && type !== 'assistant') return undefined
      // Subagent turns are a different conversation; the operator never sees them in the pane.
      if (entry.isSidechain === true) return undefined
      if (type === 'user' && entry.isMeta === true) return undefined

      const sessionId = readString(entry.sessionId)
      if (sessionId) {
        if (lastSessionId !== undefined && sessionId !== lastSessionId) {
          clearWake()
        }
        lastSessionId = sessionId
      } else if (resumedWithWake) {
        clearWake()
      }

      const message = isRecord(entry.message) ? entry.message : undefined
      const blocks = message?.content
      // Arrays without images remain injected/tool turns. Mixed tool-result arrays never qualify.
      const userImages = Array.isArray(blocks) && blocks.some(block => isRecord(block) && block.type === 'image') &&
        blocks.every(block => isRecord(block) && (block.type === 'text' || block.type === 'image'))
      if (type === 'user' && typeof blocks === 'string' && isRuntimeInjectedPrompt(blocks)) {
        const isGeneric = isGenericAutomaticWakePrompt(blocks)
        pendingGenericWake = isGeneric
        pendingGenericWakeSessionId = isGeneric ? sessionId : undefined
        resumedWithWake = false
        return undefined
      }
      const rawText = type === 'user' ? (userImages ? assistantText(blocks) : operatorText(blocks)) : assistantText(blocks)
      if (type === 'user' && rawText && isRuntimeInjectedPrompt(rawText)) {
        const isGeneric = isGenericAutomaticWakePrompt(rawText)
        pendingGenericWake = isGeneric
        pendingGenericWakeSessionId = isGeneric ? sessionId : undefined
        resumedWithWake = false
        return undefined
      }
      const { text, imageReferences } = structuredConversationContent(blocks, rawText)
      if (!text || (type === 'user' && Array.isArray(blocks) && !userImages)) return undefined

      if (type === 'user') {
        clearWake()
      } else {
        const sessionMatches = pendingGenericWakeSessionId !== undefined
          ? sessionId === pendingGenericWakeSessionId
          : (!resumedWithWake && sessionId === undefined)
        const suppress = pendingGenericWake && sessionMatches && !imageReferences?.length && isStandaloneNoChangeReply(text)
        clearWake()
        if (suppress) return undefined
      }

      return {
        sourceId: readString(entry.uuid) ?? `${sessionId ?? 'session'}:${position}`,
        sourcePosition: position,
        role: type === 'user' ? 'operator' : 'agent',
        content: text,
        occurredAt: readString(entry.timestamp) ?? new Date().toISOString(),
        sessionId,
        ...(imageReferences?.length ? { imageReferences } : {})
      }
    }
  }
}

/**
 * Feeds every line of an in-memory document through `reader`, numbering lines by byte offset so a
 * whole-string read and a resumed streaming read of the same file agree on fallback ids.
 */
function drainDocument(content: string, reader: ConversationLineReader): ConversationMessage[] {
  const messages: ConversationMessage[] = []
  let position = 0
  for (const line of content.split('\n')) {
    const message = reader.push(line, position)
    if (message) messages.push(message)
    position += Buffer.byteLength(line, 'utf8') + 1
  }
  return messages
}

/** Extracts the conversation from one Claude-shaped JSONL transcript held in memory. */
export function extractConversationFromTranscript(content: string): ConversationMessage[] {
  return drainDocument(content, createTranscriptReader())
}

/**
 * Harness-injected wrappers Codex puts inside the first user message of a rollout. They arrive with
 * role `user`, exactly like a typed turn, so the tag is the only discriminator - the same problem
 * the `codorq-<verb>:` marker solves for injected pane prompts.
 */
const CODEX_INJECTED_USER_BLOCK = /<\/?(?:environment_context|user_instructions|instructions)>/iu

/** Visible text parts of a Responses-API message item. Refusals and images carry no prose. */
function codexItemText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() || undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type !== 'input_text' && block.type !== 'output_text' && block.type !== 'text') continue
    const text = readString(block.text)
    if (text) parts.push(text.trim())
  }
  const joined = parts.join('\n\n').trim()
  return joined || undefined
}

/**
 * Consumes Codex rollout lines one at a time.
 *
 * Codex does not write Claude-shaped transcripts: a rollout is a stream of envelopes whose
 * `response_item` payloads are Responses-API items. Only `message` items carry prose - reasoning,
 * `function_call`, `function_call_output` and the shell/tool call items are separate item types and
 * are therefore skipped by construction rather than by a denylist that a new tool type could
 * outgrow. The envelope shape is the one this repository already reads in
 * `src/core/context-measurement.ts` and fixtures in `tests/fixtures/context-measurement/`.
 *
 * The reader is stateful because `session_meta` appears once at the head of the rollout and every
 * later message inherits its id. A resumed read starts past that line and simply has no session id
 * for the new messages, which is provenance detail rather than something ordering or dedupe rests
 * on.
 */
/**
 * A resumed pass starts after the rollout's session_meta line, so the caller seeds the session id it
 * read from the header. Without it, rows lost their session and id-less items changed their fallback
 * source id between passes, which defeated replay dedupe (task fa1eebf3, finding 9d49ba13).
 */
export function createCodexRolloutReader(initialSessionId?: string, initialWake?: WakeReaderState): ConversationLineReader {
  let sessionId: string | undefined = initialSessionId
  const initialWakeSessionId = readString(initialWake?.pendingGenericWakeSessionId)
  let pendingGenericWake = Boolean(
    initialWake?.pendingGenericWake &&
    initialWakeSessionId &&
    (!sessionId || sessionId === initialWakeSessionId)
  )
  let pendingGenericWakeSessionId = pendingGenericWake ? initialWakeSessionId : undefined
  let resumedWithWake = pendingGenericWake

  const clearWake = () => {
    pendingGenericWake = false
    pendingGenericWakeSessionId = undefined
    resumedWithWake = false
  }

  return {
    get pendingGenericWake() {
      return pendingGenericWake
    },
    get pendingGenericWakeSessionId() {
      return pendingGenericWakeSessionId
    },
    resetWakeState: clearWake,
    push(line, position) {
      const entry = parseLine(line)
      if (!entry) return undefined

      const entryType = readString(entry.type)
      const payload = isRecord(entry.payload) ? entry.payload : undefined
      if (entryType === 'session_meta') {
        const nextSessionId = readString(payload?.id)
        if (nextSessionId && sessionId !== undefined && nextSessionId !== sessionId) {
          clearWake()
        }
        sessionId = nextSessionId ?? sessionId
        return undefined
      }
      // The item may arrive wrapped in a response_item envelope or, in older rollouts, bare.
      const item = payload ?? entry
      const itemType = readString(item.type)
      if (entryType === 'compaction' || entryType === 'turn_aborted' || itemType === 'compaction') {
        clearWake()
        return undefined
      }
      if (itemType !== 'message') return undefined

      const role = readString(item.role)
      if (role !== 'user' && role !== 'assistant') return undefined
      const rawText = codexItemText(item.content)
      if (role === 'user' && rawText) {
        if (CODEX_INJECTED_USER_BLOCK.test(rawText)) return undefined
        if (isRuntimeInjectedPrompt(rawText)) {
          const isGeneric = isGenericAutomaticWakePrompt(rawText)
          pendingGenericWake = isGeneric
          pendingGenericWakeSessionId = isGeneric ? sessionId : undefined
          resumedWithWake = false
          return undefined
        }
      }
      const { text, imageReferences } = structuredConversationContent(item.content, rawText)
      if (!text) return undefined

      if (role === 'user') {
        clearWake()
      } else if (readString(item.phase)?.trim().toLowerCase() !== 'commentary') {
        const sessionMatches = pendingGenericWakeSessionId !== undefined
          ? sessionId === pendingGenericWakeSessionId
          : (!resumedWithWake && sessionId === undefined)
        const suppress = pendingGenericWake && sessionMatches && !imageReferences?.length && isStandaloneNoChangeReply(text)
        clearWake()
        if (suppress) return undefined
      }

      return {
        sourceId: readString(item.id) ?? `${sessionId ?? 'rollout'}:${position}`,
        sourcePosition: position,
        role: role === 'user' ? 'operator' : 'agent',
        content: text,
        occurredAt: readString(entry.timestamp) ?? readString(item.timestamp) ?? new Date().toISOString(),
        sessionId,
        ...(imageReferences?.length ? { imageReferences } : {})
      }
    }
  }
}

/** Extracts the conversation from one Codex rollout JSONL held in memory. */
export function extractConversationFromCodexRollout(content: string): ConversationMessage[] {
  return drainDocument(content, createCodexRolloutReader())
}

const ANTIGRAVITY_USER_REQUEST = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u
const ANTIGRAVITY_CONVERSATION_ID = /^[A-Za-z0-9-]+$/

/**
 * The conversation a native Antigravity transcript belongs to, read from its fixed location
 * `<appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`. Anything else - a
 * relative or non-normalized path, the untruncated `transcript_full.jsonl`, another layout - has
 * no conversation and is refused rather than attributed.
 */
export function antigravityTranscriptConversationId(path: string): string | undefined {
  if (!path.startsWith('/') || path.split('/').some(segment => segment === '..' || segment === '.')) return undefined
  const parts = path.split('/')
  const [brain, conversationId, systemGenerated, logs, file] = parts.slice(-5)
  if (parts.length < 6 || brain !== 'brain' || systemGenerated !== '.system_generated' || logs !== 'logs' || file !== 'transcript.jsonl') return undefined
  return ANTIGRAVITY_CONVERSATION_ID.test(conversationId) ? conversationId : undefined
}

/**
 * Consumes native Antigravity transcript steps. Antigravity does not write Claude-shaped lines:
 * each line is one step `{type, source, status, step_index, created_at, content}`. The operator's
 * typed text is the `<USER_REQUEST>` block of an explicit `USER_INPUT` step, beside metadata blocks
 * that are never stored; the agent's prose is the `content` of a `PLANNER_RESPONSE`. Tool calls,
 * thinking, tool output (`GENERIC`) and `SYSTEM_MESSAGE` steps carry no conversation. Steps hold no
 * conversation id, so the caller supplies the one bound to the transcript path.
 */
export function createAntigravityStepReader(conversationId?: string, initialWake?: WakeReaderState): ConversationLineReader {
  const initialWakeSessionId = readString(initialWake?.pendingGenericWakeSessionId)
  let pendingGenericWake = Boolean(initialWake?.pendingGenericWake && initialWakeSessionId && initialWakeSessionId === conversationId)
  let pendingGenericWakeSessionId = pendingGenericWake ? initialWakeSessionId : undefined

  const clearWake = () => {
    pendingGenericWake = false
    pendingGenericWakeSessionId = undefined
  }

  return {
    get pendingGenericWake() {
      return pendingGenericWake
    },
    get pendingGenericWakeSessionId() {
      return pendingGenericWakeSessionId
    },
    resetWakeState: clearWake,
    push(line, position) {
      const entry = parseLine(line)
      if (!entry) return undefined
      const type = readString(entry.type)
      let role: ConversationRole
      let text: string | undefined
      if (type === 'USER_INPUT') {
        if (entry.source !== undefined && entry.source !== 'USER_EXPLICIT') return undefined
        text = readString(entry.content)?.match(ANTIGRAVITY_USER_REQUEST)?.[1]?.trim() || undefined
        if (!text) return undefined
        if (isRuntimeInjectedPrompt(text)) {
          const isGeneric = isGenericAutomaticWakePrompt(text) && conversationId !== undefined
          pendingGenericWake = isGeneric
          pendingGenericWakeSessionId = isGeneric ? conversationId : undefined
          return undefined
        }
        role = 'operator'
        clearWake()
      } else if (type === 'PLANNER_RESPONSE') {
        text = readString(entry.content)?.trim()
        if (!text) return undefined
        role = 'agent'
        const suppress = pendingGenericWake && isStandaloneNoChangeReply(text)
        clearWake()
        if (suppress) return undefined
      } else {
        return undefined
      }
      const step = entry.step_index
      return {
        sourceId: Number.isSafeInteger(step) ? `${conversationId ?? 'antigravity'}:${step}` : `${conversationId ?? 'antigravity'}@${position}`,
        sourcePosition: position,
        role,
        content: text,
        occurredAt: readString(entry.created_at) ?? new Date().toISOString(),
        sessionId: conversationId
      }
    }
  }
}

/** Extracts the conversation from one native Antigravity transcript held in memory. */
export function extractConversationFromAntigravityTranscript(content: string, conversationId?: string): ConversationMessage[] {
  return drainDocument(content, createAntigravityStepReader(conversationId))
}

/**
 * Counts only, never content.
 *
 * The Codex extractor's item shapes come from this repository's own fixtures and the documented
 * Responses schema, not from a real rollout: reading another session's transcript is the operator's
 * and other agents' conversation content, and this environment's guard blocked it (finding
 * 0a47fab5). The residual risk is a field-name mismatch - most plausibly where the timestamp lives
 * or which key holds the item id - which no local fixture would reveal.
 *
 * This makes that risk checkable by the only people entitled to look. The Codex lead can run the
 * capture against their own rollout in stats mode and report these numbers; every field here is a
 * count or a boolean, so nothing anybody said travels with the answer. A zero `messages` against a
 * non-zero `messageItems`, or `withoutTimestamp` equal to `messages`, localises the mismatch
 * without anyone reading a transcript aloud.
 */
export interface CodexRolloutStats {
  lines: number
  unparseableLines: number
  responseItems: number
  messageItems: number
  itemTypes: Record<string, number>
  operatorMessages: number
  agentMessages: number
  skippedInjectedContext: number
  skippedRuntimePrompts: number
  skippedEmptyContent: number
  withoutTimestamp: number
  withoutItemId: number
  sessionIdFound: boolean
}

export interface CodexRolloutSummarizer {
  push(line: string): void
  readonly stats: CodexRolloutStats
}

/**
 * The counting counterpart of `createCodexRolloutReader`, line by line so it can run over a
 * multi-gigabyte rollout that no longer fits in one string.
 */
export function createCodexRolloutSummarizer(): CodexRolloutSummarizer {
  const stats: CodexRolloutStats = {
    lines: 0,
    unparseableLines: 0,
    responseItems: 0,
    messageItems: 0,
    itemTypes: {},
    operatorMessages: 0,
    agentMessages: 0,
    skippedInjectedContext: 0,
    skippedRuntimePrompts: 0,
    skippedEmptyContent: 0,
    withoutTimestamp: 0,
    withoutItemId: 0,
    sessionIdFound: false
  }

  return {
    stats,
    push(raw) {
      const line = raw.trim()
      if (!line) return
      stats.lines += 1
      const entry = parseLine(line)
      if (!entry) {
        stats.unparseableLines += 1
        return
      }

      const payload = isRecord(entry.payload) ? entry.payload : undefined
      if (readString(entry.type) === 'session_meta') {
        if (readString(payload?.id)) stats.sessionIdFound = true
        return
      }
      if (readString(entry.type) === 'response_item') stats.responseItems += 1

      const item = payload ?? entry
      const itemType = readString(item.type) ?? 'unknown'
      stats.itemTypes[itemType] = (stats.itemTypes[itemType] ?? 0) + 1
      if (itemType !== 'message') return
      stats.messageItems += 1

      const role = readString(item.role)
      if (role !== 'user' && role !== 'assistant') return
      const text = codexItemText(item.content)
      if (!text) {
        stats.skippedEmptyContent += 1
        return
      }
      if (role === 'user' && CODEX_INJECTED_USER_BLOCK.test(text)) {
        stats.skippedInjectedContext += 1
        return
      }
      if (role === 'user' && isRuntimeInjectedPrompt(text)) {
        stats.skippedRuntimePrompts += 1
        return
      }
      if (role === 'user') stats.operatorMessages += 1
      else stats.agentMessages += 1
      if (!readString(entry.timestamp) && !readString(item.timestamp)) stats.withoutTimestamp += 1
      if (!readString(item.id)) stats.withoutItemId += 1
    }
  }
}

export function summarizeCodexRollout(content: string): CodexRolloutStats {
  const summarizer = createCodexRolloutSummarizer()
  for (const line of content.split('\n')) summarizer.push(line)
  return summarizer.stats
}


export interface ConversationRetentionPolicy {
  maxAgeDays: number
  maxPerAgent: number
}

export const DEFAULT_CONVERSATION_RETENTION: ConversationRetentionPolicy = {
  maxAgeDays: 14,
  maxPerAgent: 500
}

export interface RetainedConversationMessage extends ConversationMessage {
  agentId: string
}

/**
 * Applies both retention limits to one logical agent's messages, newest first. Whichever limit is
 * reached first wins, so a busy day is capped by count and a quiet month by age.
 */
export function applyConversationRetention<T extends { occurredAt: string }>(
  messages: T[],
  policy: ConversationRetentionPolicy = DEFAULT_CONVERSATION_RETENTION,
  now: Date = new Date()
): { retained: T[]; purged: T[] } {
  const cutoff = now.getTime() - policy.maxAgeDays * 24 * 60 * 60 * 1000
  const ordered = [...messages].sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : 0))
  const retained: T[] = []
  const purged: T[] = []
  for (const message of ordered) {
    const at = Date.parse(message.occurredAt)
    const tooOld = Number.isFinite(at) && at < cutoff
    if (tooOld || retained.length >= policy.maxPerAgent) purged.push(message)
    else retained.push(message)
  }
  return { retained: retained.reverse(), purged }
}
