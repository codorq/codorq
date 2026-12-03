import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SELF_CLEARING_WAKE_DEDUPE_REASONS,
  describeWakeRefusal,
  isSelfClearingWakeDedupeReason
} from '../src/core/wake-refusal.js'
import { SCHEDULER_WAKE_SUPPRESSION_REASONS } from '../src/core/scheduler-wake.js'

test('each wake dedupe gate is a distinguishable reason and all seven are self-clearing', () => {
  // The reported P1 was that one opaque reason covered three structurally different gates, so the
  // lead could not tell a 30s ack window from a permanent veto and retried a call that could
  // never succeed.
  assert.deepEqual(
    [...SELF_CLEARING_WAKE_DEDUPE_REASONS].sort(),
    [
      'assigned_wake_cycle_exhausted',
      'coalesced_equivalent_wake',
      'duplicate_tick_rate_limited',
      'inserted_generic_wake_consumed',
      'missing_binding_fallback_sweep_rate_limited',
      'target_pending_automated_wake_prompt',
      'wake_delivery_in_progress'
    ]
  )
  assert.equal(new Set(SELF_CLEARING_WAKE_DEDUPE_REASONS).size, 7, 'the seven gates must not collapse onto one reason')
  for (const reason of SELF_CLEARING_WAKE_DEDUPE_REASONS) {
    assert.equal(isSelfClearingWakeDedupeReason(reason), true)
    assert.equal(describeWakeRefusal(reason).selfClearing, true, `${reason} clears without operator action`)
  }
})

test('a refusal that cannot clear on its own is not reported as self-clearing', () => {
  for (const reason of [
    'missing_binding',
    'missing_binding_no_candidate_panes',
    'ambiguous_pane_candidates',
    'target_busy_agent_work_visible',
    'user_input_present',
    'target_shell_prompt_no_agent_cli',
    'dead_session',
    'agent_paused',
    'agent_not_found',
    'agent_status_expired',
    ...SCHEDULER_WAKE_SUPPRESSION_REASONS
  ]) {
    assert.equal(describeWakeRefusal(reason).selfClearing, false, `${reason} needs an action, not a retry`)
  }
})

test('the suppression gates a push hits first each name their own next step', () => {
  // These two gates run ahead of every gate the taxonomy already covered, so a lead chasing a
  // stuck agent hits them first. They were absent from the map and fell through to the unknown
  // fallback, which told the lead to read the runtime log when the real next step is to clear the
  // prompt in the pane. Asserting over the exported literals rather than a curated copy means a
  // gate added to SchedulerWakeSuppression cannot reintroduce the gap silently.
  for (const reason of SCHEDULER_WAKE_SUPPRESSION_REASONS) {
    const guidance = describeWakeRefusal(reason)
    assert.doesNotMatch(
      guidance.nextStep,
      /Unrecognised refusal reason/,
      `${reason} is a fixed literal reachable from an explicit push and must carry real guidance`
    )
  }
  assert.match(describeWakeRefusal('agent_waiting_for_human').nextStep, /pane/)
  assert.match(describeWakeRefusal('workspace_paused_or_draining').nextStep, /[Rr]esume the workspace/)
})

test('every refusal carries a next step, including interpolated and free-form reasons', () => {
  const cases = [
    'duplicate_tick_rate_limited',
    'missing_binding_fallback_sweep_rate_limited',
    'target_pending_automated_wake_prompt',
    'target_busy_agent_work_visible',
    'user_input_present',
    'target_shell_prompt_no_agent_cli',
    'dead_session',
    'missing_binding',
    'agent_status_expired',
    'agent_status_quota_blocked',
    'agent_family_paused:gemini',
    'not dispatchable: no_current_channel_state',
    'no-terminal-control (non-terminal agent mode)',
    'prompt_unsubmitted',
    'delivery_failed',
    'pending_context_directive_takes_precedence',
    'pending_context_directive_takes_precedence (cycle cyc-1 pending delivery)',
    'durable_channel_handoff_failed'
  ]
  for (const reason of cases) {
    const guidance = describeWakeRefusal(reason)
    assert.ok(guidance.nextStep.length > 0, `${reason} must name a next step`)
    assert.notEqual(guidance.nextStep, reason, `${reason} must not echo the machine reason back`)
    // A length check alone passes on the unknown fallback, which is exactly the gap that let
    // prompt_unsubmitted and delivery_failed ship without guidance: every reason listed here is one
    // a caller can actually receive, so reaching the fallback is a missing entry, not a next step.
    assert.doesNotMatch(
      guidance.nextStep,
      /Unrecognised refusal reason/,
      `${reason} is reachable from a real refusal path and must have its own entry`
    )
  }
})

test('the tmux delivery-failure reasons distinguish unsent text from a failed write', () => {
  // Both are returned by sendWakeToBindingAsync's TmuxDeliveryFailed catch (service.ts), and the
  // lead's action differs: one needs Enter pressed in the pane, the other needs the pane/binding
  // checked. Neither clears on its own, so neither may be reported as self-clearing.
  const unsubmitted = describeWakeRefusal('prompt_unsubmitted')
  assert.equal(unsubmitted.selfClearing, false)
  assert.match(unsubmitted.nextStep, /input box/)
  assert.match(unsubmitted.nextStep, /Enter/)

  const failed = describeWakeRefusal('delivery_failed')
  assert.equal(failed.selfClearing, false)
  assert.match(failed.nextStep, /binding/)
})

test('the expired-agent next step says re-register rather than retry', () => {
  const guidance = describeWakeRefusal('agent_status_expired')
  assert.match(guidance.nextStep, /agent_register/)
  assert.equal(guidance.selfClearing, false)
})

test('an unrecognised reason is never optimistically reported as self-clearing', () => {
  const guidance = describeWakeRefusal('brand_new_gate_added_later')
  assert.equal(guidance.selfClearing, false)
  assert.match(guidance.nextStep, /Unrecognised refusal reason/)
})
