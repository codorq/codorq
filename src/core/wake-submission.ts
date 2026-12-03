/**
 * Wake submission state and the Enter-only redrive decision.
 *
 * Insertion is not submission. `TmuxDeliveryVerification` reports `status: 'delivered'` once
 * send-keys or a paste-buffer write succeeded, which says the characters reached the pane and
 * nothing about whether the agent's turn started. A wake that lands in a composer and is never
 * submitted looks delivered, never produces a claim, and the scheduler keeps selecting the same
 * pane (task 1d517aed).
 *
 * This module is deliberately pure. Every pane fact arrives as data, already classified by the
 * existing probes in `src/terminal/tmux-orchestrator.ts`, because that classifier carries carve-outs
 * with real incidents behind them -- dim-vs-bright SGR discrimination separating a ghost suggestion
 * from typed operator text, and the refusal to widen the input-box shape that once delivered over
 * typing beginning "Try "/"take " (task b811c304, finding f5cc261b). Re-deriving any of it here
 * would fork the safety rules. So the split is: the orchestrator decides what the pane IS, and this
 * module decides what may be done about it.
 *
 * That split is also why the refusal set is an enum rather than a boolean. Pressing Enter in a
 * human's live composer is the most destructive thing this runtime does, so every refusal has to be
 * nameable in an audit record, and a new refusal has to be added deliberately rather than falling
 * out of an `else`.
 */

import { randomUUID } from 'node:crypto'

/** How the runtime currently understands a wake it has already inserted. */
export type WakeSubmissionState =
  /** Characters reached the pane. Nothing is known about the turn. */
  | 'inserted'
  /** The turn demonstrably started, or downstream action/claim evidence arrived. */
  | 'verified'
  /** Inserted into a pane that turned out to be busy; it must never auto-submit later (AC4). */
  | 'stale'
  /** One Enter-only redrive has been sent. There is no second one. */
  | 'redriven'
  /** Verified or redriven, still no claim by the deadline; the assignment is released (AC6). */
  | 'abandoned'

/**
 * Why a redrive was refused. Recorded verbatim in the wake audit row, so these are contract, not
 * debug strings.
 */
export type WakeRedriveRefusal =
  /** The composer no longer holds the prompt we inserted -- someone edited or cleared it. */
  | 'composer_changed'
  /** Real typed content is present. Never press Enter on a human's half-written message. */
  | 'user_input_present'
  /** The pane could not be read. Fail closed for Enter specifically. */
  | 'probe_failed'
  /** A command or agent turn is running, or a spinner/tool call is in flight. */
  | 'busy_turn'
  /** The CLI already queued the prompt; it submits at the next tool boundary (AC4). */
  | 'queued_prompt_stale'
  /** A permission or confirmation modal owns the pane. */
  | 'permission_modal'
  /** The binding moved: different pane, session or coordinates than we inserted into. */
  | 'binding_changed'
  /** The pane is bound to a different agent than the one we woke. */
  | 'identity_changed'
  /** Nothing of ours is in the composer at all. */
  | 'prompt_absent'
  /** One redrive already happened. The prompt is never pasted or submitted twice (AC2). */
  | 'already_redriven'
  /** The acknowledgement window has not elapsed yet; the agent may still submit on its own. */
  | 'ack_window_open'
  /** The turn already started. Nothing to redrive. */
  | 'submission_verified'
  /** The wake was marked stale or abandoned earlier and is no longer eligible. */
  | 'not_eligible'

export type WakeRedriveDecision =
  | { action: 'redrive'; keys: 'enter_only' }
  | { action: 'refuse'; reason: WakeRedriveRefusal }

/**
 * What the composer holds relative to the prompt we inserted.
 *
 * `queued` is separate from `exact_prompt` on purpose and is the trap this slice exists to avoid.
 * `hasPendingAutomatedWakePromptInPane` answers true for both a prompt sitting in the composer and
 * one the CLI has already queued contiguously above the input box, but they need opposite handling:
 * a queued prompt will be submitted at the next tool boundary, so pressing Enter double-drives the
 * agent and reintroduces the duplicate-wake defect that function's own docstring records as already
 * fixed once.
 */
export type ComposerContent =
  /** The composer contains exactly the injected prompt and nothing else. */
  | 'exact_prompt'
  /** The CLI has queued our prompt; it is no longer in the composer awaiting Enter. */
  | 'queued'
  /** The composer holds something other than our prompt. */
  | 'other_content'
  /** The composer is empty. */
  | 'empty'
  /** The pane could not be read. */
  | 'unreadable'

/**
 * What each composer state refuses, or `null` for the single state that may proceed to Enter.
 *
 * A `Record` keyed on the union rather than a chain of equality checks, because the chain was a
 * deny-list: a newly added `ComposerContent` member matched none of its branches and fell through
 * to the allow path, which is the opposite of what a new state should default to. The compiler now
 * carries that invariant -- adding a member without deciding its refusal is a type error here, and
 * the test iterates this same map so it cannot silently miss one either (review finding 2d934e8c).
 *
 * Exported for that test. The refusal ORDER still lives in `decideWakeRedrive`, because which
 * reason gets recorded when several conditions hold is a deliberate choice this map cannot express.
 */
export const COMPOSER_REFUSAL: { exact_prompt: null } &
  Record<Exclude<ComposerContent, 'exact_prompt'>, WakeRedriveRefusal> = {
  exact_prompt: null,
  queued: 'queued_prompt_stale',
  other_content: 'composer_changed',
  empty: 'prompt_absent',
  unreadable: 'probe_failed'
}

export interface WakeRedriveInput {
  /** Current understanding of the inserted wake. */
  state: WakeSubmissionState
  composer: ComposerContent
  /** A command or agent turn is running, a spinner is up, or a tool call is in flight. */
  busy: boolean
  /** A permission or confirmation modal owns the pane. */
  modal: boolean
  /**
   * Real typed content is present, as judged by the orchestrator's bright-vs-dim discrimination.
   * A rendered placeholder or ghost suggestion is NOT user input and must not arrive as true.
   */
  userInput: boolean
  /** The binding still resolves to the same pane, session and coordinates we inserted into. */
  bindingUnchanged: boolean
  /** The pane is still bound to the agent we woke. */
  identityUnchanged: boolean
  /** The bounded acknowledgement window has elapsed. */
  ackWindowElapsed: boolean
}

/**
 * Decide whether to send a single Enter to submit a prompt the agent has not submitted itself.
 *
 * Ordered most-destructive-first rather than cheapest-first. Every gate below could be reordered
 * without changing which inputs are refused, but not without changing WHICH REASON is recorded, and
 * the reason is what an operator reads when asking why their typing was or was not touched. So
 * identity and user input are checked before liveness bookkeeping: if a human is typing in a pane
 * that also moved, the audit row should say we saw the typing.
 */
export function decideWakeRedrive(input: WakeRedriveInput): WakeRedriveDecision {
  const refuse = (reason: WakeRedriveRefusal): WakeRedriveDecision => ({ action: 'refuse', reason })

  if (input.state === 'verified') return refuse('submission_verified')
  if (input.state === 'redriven') return refuse('already_redriven')
  if (input.state === 'stale' || input.state === 'abandoned') return refuse('not_eligible')

  // Fail closed on an unreadable pane. Ordinary wake delivery is deliberately fail-OPEN on probe
  // failure so a broken tmux cannot mute the fleet, but that trade does not transfer to a
  // keystroke: delivering a prompt into a pane we cannot see is recoverable, submitting one is not.
  if (input.composer === 'unreadable') return refuse(COMPOSER_REFUSAL.unreadable)

  if (input.userInput) return refuse('user_input_present')
  if (!input.identityUnchanged) return refuse('identity_changed')
  if (!input.bindingUnchanged) return refuse('binding_changed')
  if (input.modal) return refuse('permission_modal')
  if (input.busy) return refuse('busy_turn')
  // Every composer state except `exact_prompt` refuses here, read from the exhaustive map above
  // rather than from a chain that a new member could slip past.
  const composerRefusal = COMPOSER_REFUSAL[input.composer]
  if (composerRefusal) return refuse(composerRefusal)

  // Last, not first: an agent given a moment usually submits on its own, and a redrive that races
  // its own target is how one wake becomes two turns.
  if (!input.ackWindowElapsed) return refuse('ack_window_open')

  return { action: 'redrive', keys: 'enter_only' }
}

/**
 * The state a wake moves to once the pane has been read.
 *
 * Separate from the redrive decision because a busy pane has to be recorded as `stale` even on a
 * tick where no redrive was attempted: AC4 requires a prompt inserted before busy state was
 * recognised to be permanently ineligible, and inferring that from a refusal reason at the call
 * site is how it would get lost.
 */
export function nextWakeSubmissionState(
  state: WakeSubmissionState,
  observed: { verified: boolean; busyWithPromptQueued: boolean }
): WakeSubmissionState {
  if (state === 'verified' || state === 'abandoned') return state
  if (observed.verified) return 'verified'
  // Redundant with the `return state` fallthrough below, and kept only because the latch is the
  // point of this function and reading it should not require noticing that. Do NOT use its removal
  // as a non-vacuity probe: deleting it fails nothing, which is exactly the false proof review
  // finding b5752203 caught in my own evidence. The load-bearing line is the next one.
  if (state === 'stale') return 'stale'
  if (observed.busyWithPromptQueued) return 'stale'
  return state
}

/**
 * Whether the turn demonstrably started (AC1).
 *
 * Insertion success is not an input here, which is the entire point. Any one positive signal is
 * enough -- a started turn in the pane, a task-linked action, or a claim -- because they are
 * different observers of the same fact and a wake that produced a claim is submitted whatever the
 * pane looks like by the time we look.
 */
export function isWakeSubmissionVerified(evidence: {
  paneTurnStarted: boolean
  downstreamActionRecorded: boolean
  claimObserved: boolean
}): boolean {
  return evidence.paneTurnStarted || evidence.downstreamActionRecorded || evidence.claimObserved
}

/**
 * Coalescing key for concurrent ticks and retry paths (AC5).
 *
 * Keyed on the binding AND the prompt so a genuinely different wake to the same pane is a different
 * attempt, while two ticks carrying the same prompt collapse. The prompt is length-prefixed rather
 * than embedded raw so that a prompt containing the separator cannot forge another prompt's key.
 */
export function wakeSubmissionFingerprint(bindingId: string, prompt: string): string {
  // BOTH parts are length-prefixed, not just the prompt. Prefixing only the prompt made this
  // injective across bindings purely because binding ids are currently randomUUIDs with no
  // separator in them; the moment the wiring slice keys on a composite binding id, two different
  // (binding, prompt) pairs could produce one fingerprint and silently suppress a real wake
  // (review finding 0a6885a9).
  return `${bindingId.length}:${bindingId}::${prompt.length}:${prompt}`
}

export type UnclaimedRecoveryAction =
  /** Keep waiting; the deadline has not passed. */
  | { action: 'wait' }
  /** Release the assignment and let another eligible agent be selected, alerting the lead once. */
  | { action: 'release'; alertLead: boolean }

/**
 * A verified submission that produced no claim by the deadline (AC6).
 *
 * The lead alert is emitted only on the transition into release, not on every subsequent tick,
 * because the point of this path is to stop hammering one pane -- replacing a wake storm with an
 * alert storm would miss it. Callers coalesce the alert itself by cause upstream; this only decides
 * whether this tick is the one that raises it.
 */
export function decideUnclaimedRecovery(input: {
  state: WakeSubmissionState
  claimObserved: boolean
  claimDeadlineElapsed: boolean
}): UnclaimedRecoveryAction {
  if (input.claimObserved) return { action: 'wait' }
  if (input.state === 'abandoned') return { action: 'wait' }
  if (!input.claimDeadlineElapsed) return { action: 'wait' }
  if (input.state !== 'verified' && input.state !== 'redriven') return { action: 'wait' }
  return { action: 'release', alertLead: true }
}

/**
 * The durable shape stored at `metadata.wakeSubmission`.
 *
 * Deliberately a task-metadata stamp rather than a process-local map, and modelled on
 * `assignedClaim` which solves the same problem for the claim watchdog. A map would be lost on
 * restart and the runtime would go on re-selecting the same pane, which is the defect finding
 * 26aae3c4 fixed in work conservation by moving its grace windows to durable evidence.
 *
 * `fingerprint` is what identifies the attempt across ticks, so a later observation can tell
 * "the wake I inserted" from "a different wake to the same pane" without comparing prose.
 */
export interface WakeSubmissionRecord {
  state: WakeSubmissionState
  /** Unique durable correlation for this insertion, even when the prompt and pane repeat. */
  submissionAttemptId: string
  fingerprint: string
  agentId: string
  /**
   * The binding the prompt was inserted into, kept beside the fingerprint rather than only inside
   * it. A later tick has to answer "is this still the same pane?" without holding the prompt, and
   * a hash cannot be un-hashed to answer it.
   */
  bindingId: string
  /**
   * The prompt text, because the redrive decision is not "is something in the composer" but "is
   * exactly OUR text in the composer, alone". That comparison needs the original, and a tick that
   * runs minutes later in another process has no other way to obtain it.
   */
  prompt: string
  target?: string
  insertedAt: string
  verifiedAt?: string
  taskStatus?: string
  retiredAt?: string
}

/**
 * How long an inserted wake is left alone before a redrive is considered.
 *
 * Shorter than the 120s default idle-wake sweep on purpose, so the very next sweep after an
 * unsubmitted insertion is able to act rather than waiting a further full cycle. Long enough that
 * an agent which simply had not reached its own prompt yet submits on its own and is never
 * double-driven.
 */
export const WAKE_ACK_WINDOW_MS = 45_000

/**
 * The stamp to persist after a wake has been inserted into a pane.
 *
 * Called at the point delivery currently records a `sent` audit row. That row is NOT redefined:
 * `sent` truthfully means the characters reached the pane, and other machinery distinguishes it
 * from `skipped` -- the phase-1 occupation gate's AC4 relies on exactly that. Submission becomes
 * its own recorded fact instead of a second meaning for an existing one.
 */
export function wakeInsertedRecord(input: {
  bindingId: string
  prompt: string
  agentId: string
  target?: string
  at: string
  taskStatus?: string
}): WakeSubmissionRecord {
  return {
    state: 'inserted',
    submissionAttemptId: randomUUID(),
    fingerprint: wakeSubmissionFingerprint(input.bindingId, input.prompt),
    agentId: input.agentId,
    bindingId: input.bindingId,
    prompt: input.prompt,
    target: input.target,
    insertedAt: input.at,
    taskStatus: input.taskStatus
  }
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Recovery may consume only the assignment generation that received this wake. */
export function wakeMatchesAssignment(metadata: Record<string, unknown> | undefined, status: string, wake: WakeSubmissionRecord, allowClaim = false): boolean {
  const data = metadata || {}
  const routing = objectRecord(data.routing)
  const owner = data.assignedAgentId || routing.assignedAgentId
  if (wake.retiredAt || owner !== wake.agentId) return false
  const claimedStage = allowClaim && (
    (['ready', 'changes_required', 'qa_failed'].includes(wake.taskStatus || '') && status === 'in_progress') ||
    (wake.taskStatus === 'ready_for_review' && status === 'review_in_progress') ||
    (wake.taskStatus === 'ready_for_qa' && status === 'qa_in_progress')
  )
  if (wake.taskStatus && wake.taskStatus !== status && !claimedStage) return false
  const claim = objectRecord(data.assignedClaim)
  if (claim.agentId && claim.agentId !== wake.agentId) return false
  if (claim.status && claim.status !== status && !(claimedStage && claim.status === wake.taskStatus)) return false
  const insertedAt = Date.parse(wake.insertedAt)
  if (typeof routing.assignedAt === 'string' && Date.parse(routing.assignedAt) > insertedAt) return false
  const transition = objectRecord(objectRecord(data.execution).lastTransition)
  // Legacy records have no stage stamp: a later stage transition is not this claim timer.
  if (typeof transition.at === 'string' && Date.parse(transition.at) >= insertedAt &&
      typeof transition.from === 'string' && transition.from !== status &&
      !(claimedStage && transition.from === wake.taskStatus && transition.to === status)) return false
  return true
}

/**
 * Fold an observation into an existing stamp, or decline to touch it.
 *
 * Returns null when nothing should be written, which is the common case: most ticks observe a
 * record that is already terminal, or belongs to a different attempt. Returning null rather than
 * an unchanged record keeps the caller from writing a no-op row every sweep -- the churn defect
 * that task cd613b18 had to fix elsewhere in this runtime.
 */
export function applyWakeSubmissionObservation(
  record: WakeSubmissionRecord | undefined,
  observation: {
    fingerprint: string
    at: string
    verified: boolean
    busyWithPromptQueued: boolean
  }
): WakeSubmissionRecord | null {
  if (!record) return null
  // A different attempt to the same pane: not ours to advance.
  if (record.fingerprint !== observation.fingerprint) return null

  const next = nextWakeSubmissionState(record.state, {
    verified: observation.verified,
    busyWithPromptQueued: observation.busyWithPromptQueued
  })
  if (next === record.state) return null

  return {
    ...record,
    state: next,
    verifiedAt: next === 'verified' ? observation.at : record.verifiedAt
  }
}


function assignedOwner(metadata: Record<string, unknown>): unknown {
  return metadata.assignedAgentId || objectRecord(metadata.routing).assignedAgentId
}

/** Consume the old assignment's timers atomically with its claim, stage or owner change. */
export function retireWakeTracking(
  previous: Record<string, unknown> | undefined,
  metadata: Record<string, unknown>,
  previousStatus: string,
  nextStatus: string,
  at: string
): Record<string, unknown> {
  if (previousStatus === nextStatus && assignedOwner(previous || {}) === assignedOwner(metadata)) return metadata
  const next = { ...metadata }
  delete next.assignedClaim
  const wake = objectRecord(next.wakeSubmission)
  if (wake.insertedAt && !wake.retiredAt) {
    next.wakeSubmission = { ...wake, retiredAt: at }
  }
  return next
}
