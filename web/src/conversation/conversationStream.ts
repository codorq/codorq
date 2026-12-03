import type { ConversationAttachmentView } from '../../../src/core/conversation-attachments.js'
// The reader's half of the operator/lead conversation contract
// (docs/plans/OPERATOR_LEAD_CONVERSATION_CONTRACT.md, task 6e225dc6).
//
// Two rules from that contract drive every type here. A conversation that lost history must never
// render as continuous prose, so a hole is a first-class stream entry rather than an absence. And
// an empty page has four different meanings — never configured, configured but not yet run,
// everything purged, and genuinely nothing said — which the reader must be able to tell apart,
// because for a privacy question that is the difference between "no data" and "data we cannot
// show you".
//
// The backend sends its own shape (ConversationPage in src/core/conversation-store.ts), which
// toConversationPageView translates into these types. Everything the reader needs stays optional:
// an older API that sends neither holes nor capture health still renders, and its absence is
// reported as unknown rather than as a reassuring negative.
//
// Kept free of React so the classification is testable without a DOM.

import { isRuntimeInjectedPrompt } from '../../../src/core/conversation-log.js'
import type { ConversationPage } from '../../../src/core/conversation-store.js'

export type LeadAttribution = 'lead' | 'not-lead' | 'unresolvable'

export interface ConversationMessageView {
  attachments?: ConversationAttachmentView[]
  id: number
  agentId: string
  displayName?: string
  role: 'operator' | 'agent'
  content: string
  occurredAt: string
  /**
   * G5: resolved per message from the lead transition series at read time, never stamped at write
   * time. `unresolvable` means the series does not cover that instant, which is not an error and
   * must not be shown as `not-lead`.
   */
  leadAttribution?: LeadAttribution
}

export type HistoryBreakCause = 'retention' | 'truncation' | 'capture-gap' | 'withheld-legacy'

export interface HistoryBreakView {
  /** Stable across refetches so React does not remount a marker on every poll. */
  id: string
  cause: HistoryBreakCause
  occurredAt: string
  /** Present only when the backend can count the affected rows; a hole of unknown size is normal. */
  latestOccurredAt?: string
  withheldCount?: number
}

export interface CaptureStatusView {
  configured: boolean
  /** Absent means capture is configured but has never run. */
  lastCaptureAt?: string
  /** True when the oldest retained message is a retention boundary, not the true start. */
  oldestIsRetentionBoundary: boolean
  /** Capture restarted on a different source at some point, so the history is not continuous. */
  hasCaptureGap?: boolean
  /**
   * Set when the operator's global capture setting stops capture: `disabled` when it is turned off,
   * `setting_invalid` when the setting file cannot be read. Either one outranks every stored field,
   * which still describe the history captured before.
   */
  paused?: 'disabled' | 'setting_invalid'
}

export interface ConversationPageView {
  ok: boolean
  messages: ConversationMessageView[]
  olderCursor?: string
  hasOlder: boolean
  breaks?: HistoryBreakView[]
  captureStatus?: CaptureStatusView
}

/** `/api/conversation` as the server sends it: the store page plus the response envelope. */
export type ConversationApiPage = ConversationPage & { ok: boolean }

/**
 * Translates the backend page into the reader's model. Typed against the store's own page type so
 * a renamed or dropped backend field fails the build here instead of silently rendering an empty
 * state.
 *
 * A truncation marker carries a source byte position rather than a time, so it takes the time of
 * the next message from its own source; the backend only returns a marker whose neighbours on both
 * sides are on the page. The withheld interval spans the whole matching history, not one page, so
 * it keeps one id for every page it arrives on.
 */
export function toConversationPageView(api: ConversationApiPage): ConversationPageView {
  const breaks: HistoryBreakView[] = []
  for (const marker of api.truncationMarkers ?? []) {
    const next = api.messages.find((message) => message.sourceStream === marker.sourceStream &&
      typeof message.sourcePosition === 'number' && message.sourcePosition > marker.sourcePosition)
    if (next) breaks.push({ id: `truncation-${marker.id}`, cause: 'truncation', occurredAt: next.occurredAt })
  }
  if (api.withheld) {
    breaks.push({
      id: 'withheld-legacy',
      cause: 'withheld-legacy',
      occurredAt: api.withheld.earliestOccurredAt,
      withheldCount: api.withheld.count,
      latestOccurredAt: api.withheld.latestOccurredAt
    })
  }
  const health = api.captureHealth
  if (health && !health.oldestRetainedIsTrueStart && !api.hasOlder && api.messages.length > 0) {
    breaks.push({ id: 'retention-boundary', cause: 'retention', occurredAt: api.messages[0].occurredAt })
  }
  return {
    ok: api.ok,
    messages: api.messages.map((message) => ({
      id: message.id,
      agentId: message.agentId,
      displayName: message.displayName,
      role: message.role,
      content: message.content,
      occurredAt: message.occurredAt,
      leadAttribution: message.leadAttribution,
      ...(message.attachments?.length ? { attachments: message.attachments } : {})
    })),
    olderCursor: api.olderCursor,
    hasOlder: api.hasOlder,
    breaks,
    captureStatus: health
      ? {
          configured: health.configured,
          lastCaptureAt: health.lastSuccessfulCaptureAt,
          oldestIsRetentionBoundary: !health.oldestRetainedIsTrueStart,
          hasCaptureGap: health.hasCaptureGap,
          ...(health.status === 'disabled' || health.status === 'setting_invalid' ? { paused: health.status } : {})
        }
      : undefined
  }
}

export type ConversationStreamEntry =
  | { kind: 'message'; message: ConversationMessageView }
  | { kind: 'break'; historyBreak: HistoryBreakView }

/**
 * Interleaves holes into the message run at the position where they occurred.
 *
 * Messages arrive in display order, which is chronological; a break is placed before the first
 * message at or after its own timestamp, so a hole between two exchanges renders between them
 * rather than being collected at one end where it would read as a footnote instead of a gap.
 */
export function buildConversationStream(page: ConversationPageView): ConversationStreamEntry[] {
  const breaks = [...(page.breaks ?? [])].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
  const entries: ConversationStreamEntry[] = []
  let next = 0
  for (const message of page.messages) {
    while (next < breaks.length && breaks[next].occurredAt <= message.occurredAt) {
      entries.push({ kind: 'break', historyBreak: breaks[next] })
      next++
    }
    entries.push({ kind: 'message', message })
  }
  for (; next < breaks.length; next++) entries.push({ kind: 'break', historyBreak: breaks[next] })
  return entries
}

/**
 * What the operator/lead view shows by default: the operator's turns and the agent's replies in
 * whichever pane held lead at the time. Both are attributed by the lineage that captured them, so
 * an operator turn typed into a worker pane stays out.
 *
 * `unresolvable` attribution stays in. Excluding it would hide every exchange older than the lead
 * transition series — which is most existing history — and the contract is explicit that
 * unresolvable is not an error state. It is shown without a lead badge instead, so absence of a
 * badge means "we cannot say", never "not the lead".
 *
 * Runtime-injected prompts are dropped at extraction and should never reach a stored row, so this
 * reuses the extraction predicate rather than restating it as a second denylist that could drift.
 * It still runs here because rows captured before that rule existed are already in the database.
 */
export function selectOperatorLeadMessages(messages: ConversationMessageView[]): ConversationMessageView[] {
  return messages.filter((message) => {
    if (isRuntimeInjectedPrompt(message.content)) return false
    return message.leadAttribution !== 'not-lead'
  })
}

export const HISTORY_BREAK_COPY: Record<HistoryBreakCause, { label: string; detail: string }> = {
  retention: {
    label: 'Older history has been purged',
    detail: 'Retention deleted everything before this point. It cannot be recovered.'
  },
  truncation: {
    label: 'A record was too large to capture',
    detail: 'Part of the transcript was dropped here, so this conversation is not continuous.'
  },
  'capture-gap': {
    label: 'Capture gap',
    detail: 'The agent was running but capture did not, so messages from this interval were never stored.'
  },
  'withheld-legacy': {
    label: 'Older messages withheld',
    detail: 'Safe redaction cannot be verified for these older messages. Acknowledging this notice keeps them withheld and leaves the history gap visible.'
  }
}

export function describeHistoryBreak(historyBreak: HistoryBreakView): string {
  const copy = HISTORY_BREAK_COPY[historyBreak.cause]
  if (historyBreak.withheldCount === undefined) return copy.detail
  const plural = historyBreak.withheldCount === 1 ? 'message' : 'messages'
  return `${copy.detail} (${historyBreak.withheldCount} ${plural})`
}

/**
 * What to show instead of a transcript. `null` means render the stream.
 *
 * The order is deliberate: loading and error outrank the empty cases because a page that failed
 * to load knows nothing about capture, and claiming "not recording" on a failed request would
 * report a broken feature as a configuration fact.
 */
export type ConversationPlaceholder =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'older-only' }
  | { kind: 'no-search-match' }
  | { kind: 'not-recording' }
  | { kind: 'capture-off' }
  | { kind: 'capture-setting-invalid' }
  | { kind: 'awaiting-capture' }
  | { kind: 'purged' }
  | { kind: 'empty' }
  | { kind: 'capture-unknown' }

export function selectConversationPlaceholder(input: {
  page?: ConversationPageView
  loading: boolean
  error?: string | null
  query?: string
  /** More history exists above. An empty stretch then says nothing about the whole conversation. */
  hasOlder?: boolean
}): ConversationPlaceholder | null {
  if (input.error) return { kind: 'error', message: input.error }
  if (input.loading && !input.page) return { kind: 'loading' }
  const page = input.page
  if (!page) return { kind: 'loading' }
  if (page.messages.length > 0) return null
  // A page whose only content is a hole still has to show the hole: withheld rows are history that
  // exists, and an empty-state sentence in their place would call a partial record complete.
  if ((page.breaks ?? []).length > 0) return null
  // The shown stretch can be empty while older history exists, e.g. when the newest rows all
  // belong to another audience. An empty-state claim would then hide the history that exists.
  if (input.hasOlder) return { kind: 'older-only' }
  if (input.query) return { kind: 'no-search-match' }
  const status = page.captureStatus
  if (!status) return { kind: 'capture-unknown' }
  if (status.paused === 'disabled') return { kind: 'capture-off' }
  if (status.paused === 'setting_invalid') return { kind: 'capture-setting-invalid' }
  if (!status.configured) return { kind: 'not-recording' }
  if (!status.lastCaptureAt) return { kind: 'awaiting-capture' }
  if (status.oldestIsRetentionBoundary) return { kind: 'purged' }
  return { kind: 'empty' }
}

export const PLACEHOLDER_COPY: Record<ConversationPlaceholder['kind'], string> = {
  loading: 'Loading conversation...',
  error: 'Conversation unavailable.',
  'older-only': 'Nothing to show in the most recent messages. Load older messages to keep reading.',
  'no-search-match': 'No messages match this search.',
  'not-recording': 'Not recording. No verified capture has reached this workspace. Check the lead’s post-response hook and session attribution, then complete a normal lead turn.',
  'capture-off': 'Conversation capture is turned off for all agents in all workspaces, so nothing new is stored. Turn it on in Admin › Runtime Config.',
  'capture-setting-invalid': 'The conversation capture setting cannot be read, so capture is paused. Save the setting again in Admin › Runtime Config to repair it.',
  'awaiting-capture': 'Capture is configured but has not run yet, so there is nothing stored to show.',
  purged: 'Older history has been purged by retention and there is nothing left inside the retention window.',
  empty: 'No conversation yet. Nothing has been said in this workspace.',
  'capture-unknown': 'No messages returned. This build does not report capture status, so whether capture is running cannot be shown.'
}

/** G4 header line: what the reader needs to trust or distrust what they are looking at. */
export function describeCaptureStatus(status: CaptureStatusView | undefined): string {
  if (!status) return 'Capture status unknown'
  if (status.paused === 'disabled') return 'Capture off (all agents, all workspaces)'
  if (status.paused === 'setting_invalid') return 'Capture setting unreadable — capture paused'
  if (!status.configured) return 'Not recording'
  if (!status.lastCaptureAt) return 'Configured, never captured'
  if (status.hasCaptureGap) return 'Recording, with a capture gap'
  return 'Recording'
}
