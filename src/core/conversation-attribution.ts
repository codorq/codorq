// Who held lead when a conversation message was written.
//
// Contract gap G5 (docs/plans/OPERATOR_LEAD_CONVERSATION_CONTRACT.md): attribution is derived at
// read time from the lead transition series, never stamped on the row at write time. Stamping
// would be wrong twice - the incremental reader routinely captures a message long after it was
// said and would stamp it with whoever holds lead now, and a corrected election could never be
// reflected in history already written.
//
// The value is three-valued and the third value is not an error. `unresolvable` means the
// transition series does not cover that instant, and it must never be reported as `not-lead`: one
// says "we cannot say", the other asserts that someone else held lead.
//
// Kept free of storage so the interval arithmetic is testable without a database.

export type LeadAttribution = 'lead' | 'not-lead' | 'unresolvable'

export interface LeadTransitionPoint {
  /** When lead changed hands. */
  createdAt: string
  /** Who held lead from that instant. `null` records lead being cleared, which is an answer. */
  newLeadAgentId: string | null
}

export interface LeadCoverage {
  /** Ascending by `createdAt`. */
  transitions: LeadTransitionPoint[]
  /**
   * Set when the covering query hit its row cap, so the series is known to be incomplete after
   * this instant. Everything at or after it resolves to `unresolvable` rather than against a
   * holder that a dropped transition may have replaced.
   */
  truncatedAfter?: string
}

/**
 * The lead holder at `instant`, or `undefined` when the series does not reach back that far.
 *
 * Deliberately does not fall back to the earliest transition's `prevLeadAgentId`. That field names
 * who held lead immediately before that transition but says nothing about when they took it, so
 * using it would extend coverage backwards by an unknown amount - and transitions can have been
 * trimmed. An instant before the whole series is genuinely uncovered.
 */
export function resolveLeadHolderAt(coverage: LeadCoverage, instant: string): string | null | undefined {
  if (coverage.truncatedAfter !== undefined && instant >= coverage.truncatedAfter) return undefined
  let holder: string | null | undefined
  for (const transition of coverage.transitions) {
    if (transition.createdAt > instant) break
    holder = transition.newLeadAgentId
  }
  return holder
}

export function resolveLeadAttribution(
  coverage: LeadCoverage,
  message: { agentId: string; occurredAt: string }
): LeadAttribution {
  const holder = resolveLeadHolderAt(coverage, message.occurredAt)
  if (holder === undefined) return 'unresolvable'
  return holder === message.agentId ? 'lead' : 'not-lead'
}

/**
 * Stamps attribution onto every message by the lineage that captured it. An operator turn is
 * stored under the agent whose pane it was typed into, so it belongs to the operator ↔ lead thread
 * only when that agent held lead at the time; a turn typed into a worker pane is `not-lead`
 * (finding 3aba5610).
 */
export function attachLeadAttribution<T extends { role: string; agentId: string; occurredAt: string }>(
  messages: T[],
  coverage: LeadCoverage
): Array<T & { leadAttribution?: LeadAttribution }> {
  return messages.map((message) => ({ ...message, leadAttribution: resolveLeadAttribution(coverage, message) }))
}

/**
 * The instant range a page needs covered. Empty pages need no transitions at all.
 */
export function conversationPageInterval(
  messages: Array<{ occurredAt: string }>
): { from: string; to: string } | undefined {
  if (messages.length === 0) return undefined
  let from = messages[0].occurredAt
  let to = messages[0].occurredAt
  for (const message of messages) {
    if (message.occurredAt < from) from = message.occurredAt
    if (message.occurredAt > to) to = message.occurredAt
  }
  return { from, to }
}
