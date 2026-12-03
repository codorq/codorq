// The wake-refusal taxonomy is a contract between two very different consumers: the autonomous
// scheduler, which decides whether to redeliver or escalate, and the lead/operator push surface,
// which needs to know whether waiting can ever help. Keeping both facts in one leaf module stops
// them from drifting apart, and lets each be unit-tested without constructing a service.

// Self-clearing reasons resolve without operator intervention — an ack timeout elapses, a dedupe
// window closes, or the agent submits/consumes the pending wake. Scheduler-tick callers that
// redeliver or escalate on any other refusal treat all of these the way they treat the ack dedupe.
export const SELF_CLEARING_WAKE_DEDUPE_REASONS = new Set([
  'wake_delivery_in_progress',
  'duplicate_tick_rate_limited',
  'target_pending_automated_wake_prompt',
  'missing_binding_fallback_sweep_rate_limited',
  'assigned_wake_cycle_exhausted',
  'coalesced_equivalent_wake',
  'inserted_generic_wake_consumed'
])

export function isSelfClearingWakeDedupeReason(reason: string): boolean {
  return SELF_CLEARING_WAKE_DEDUPE_REASONS.has(reason)
}

// A refusal reason alone made the lead retry a call that could never succeed, because every reason
// read like a rate limit. Each entry answers the only question the lead actually has: do I wait, or
// do I do something else?
const WAKE_REFUSAL_NEXT_STEPS = new Map<string, string>([
  // The two suppression gates run ahead of everything else, so a push hits them first. Neither is
  // overridable, and refusing is the correct behaviour in both cases — a pane displaying a
  // permission prompt would have that prompt answered by the injection.
  ['automatic_compact_takes_precedence', 'A checkpointed automatic compact is still open for this pane. Wait for its native boundary, or have the lead inspect and resolve the exact cycle if it asks for disposition.'],
  [
    'workspace_paused_or_draining',
    'The workspace is paused or draining, so automated and pushed wakes are both suppressed. Resume the workspace before pushing.'
  ],
  // Release execution policy. These hold a task that is otherwise perfectly ready, so the operator
  // needs to be told which knob releases it rather than hunting for a missing dependency.
  [
    'release_planning_only',
    'The task belongs to a release in planning_only, which dispatches nothing. Set the release execution mode to selective or open with release_update.'
  ],
  [
    'release_selective_not_opted',
    'The release is in selective mode and this task is not marked allow_early. Set releaseExecution: "allow_early" on the task, or open the release.'
  ],
  [
    'release_task_held',
    'The task is explicitly held (releaseExecution: hold). Set releaseExecution: "inherit" or "allow_early" to let it dispatch.'
  ],
  [
    'agent_waiting_for_human',
    'The agent is waiting on a human decision in its pane. Answer or clear that prompt in the pane — a push is refused on purpose, because injecting would answer the prompt for you.'
  ],
  [
    'opencode_native_tui_attention_only',
    'This OpenCode agent runs the native TUI without a live pane binding, so there is no pane to type into. Reach it through channel attention, or register it with its $TMUX_PANE as primaryPaneId so wakes can be delivered to the TUI.'
  ],
  [
    'opencode_tui_pending_operator_decision',
    'The OpenCode TUI is showing a modal (permission prompt, usage-limit dialog) that hides its footer. Answer or dismiss it in the pane — injecting now would answer the dialog instead of reaching the agent.'
  ],
  [
    'target_native_decision_dialog',
    'The pane is showing a native decision dialog (a numbered choice such as a permission prompt). Answer or dismiss it in the pane; injecting now would answer the dialog instead of reaching the agent.'
  ],
  [
    'target_composer_not_receptive',
    'The lead pane could not be read as an idle composer (probe failed, blank or unrecognised screen). Lead attention is kept and retried; look at the pane if it stays this way.'
  ],
  [
    'opencode_tui_state_unknown',
    'The OpenCode TUI screen could not be classified (no footer, no input box, not a recognised dialog). Look at the pane; if it is scrolled or mid-redraw, retry later rather than typing blind.'
  ],
  [
    'duplicate_tick_rate_limited',
    'A wake to this agent is still inside the ack window. Retry after the ack timeout, or push again with an explicit override.'
  ],
  [
    'missing_binding_fallback_sweep_rate_limited',
    'The unbound-pane fallback sweep already wrote to this pane inside the ack window. Retry after the ack timeout, or register the agent with its pane id so it stops needing the sweep.'
  ],
  [
    'target_pending_automated_wake_prompt',
    'The pane has a wake sitting unsubmitted in its input box, or queued messages waiting. Retry once the agent submits it; if the pane is wedged, recover the agent rather than pushing again.'
  ],
  [
    'coalesced_equivalent_wake',
    'An equivalent wake already reached this pane and is still unanswered, or landed inside the coalescing window. The pane learns about this task at its next check-in; retry only after it answers or the window closes.'
  ],
  [
    'target_stranded_runtime_directive',
    'The pane holds an unsubmitted codorq-clear/codorq-compact directive that the runtime could not submit safely, and the agent is not reading it. Submit or clear it in that pane; waiting will not resolve it.'
  ],
  [
    'prompt_exceeds_composer_budget',
    'No text or submit key was sent: the prompt exceeds the conservative visible-composer budget for this Codex pane. Put the full instruction on the agent direct channel and send a short c/read-channel prompt, or enlarge the pane and shorten the prompt. Inspect existing input before retrying; do not append a duplicate or press Enter on clipped text.'
  ],
  [
    'pending_context_directive_takes_precedence',
    'A context-lifecycle directive (compact or clear) is already pending for this pane and takes precedence over other wakes. Deliver or complete that lifecycle directive first before retrying this wake.'
  ],
  [
    'durable_channel_handoff_failed',
    'Failed to persist the full addressed instruction to the target agent direct workspace channel, so no short terminal wake was sent. Verify the runtime channel server/socket and retry.'
  ],
  // Both of these come back from the TmuxDeliveryFailed path in sendWakeToBindingAsync, after the
  // write itself already reached the pane — the distinction the lead needs is that the prompt text
  // is not lost, it is unsent.
  [
    'prompt_unsubmitted',
    'The wake text reached the pane but stayed in the input box — Enter did not take. Press Enter in that pane to submit it; pushing again only stacks more unsent text.'
  ],
  [
    'target_in_copy_mode',
    'That pane is in tmux copy-mode, which swallows every submit key, so nothing was typed into it. Leave copy-mode in the pane (press q or Escape) — retrying the same keystrokes cannot submit anything while it is scrolled back.'
  ],
  [
    'prompt_insertion_unverified',
    'Tmux accepted the paste, but insertion could not be verified, so no Enter was sent. Text may already be in the composer. Inspect it before submitting or retrying; do not paste another copy blindly.'
  ],
  [
    'target_busy_before_insert',
    'The final native snapshot shows active work, so no wake text or Enter was written. Retry only after the pane is idle.'
  ],
  [
    'target_claude_composer_occupied',
    'The Claude composer contains text or a queued wake. The runtime preserved it and deferred the wake.'
  ],
  [
    'target_claude_composer_unverified',
    'The Claude composer could not be verified as fully visible and receptive. Inspect it in the terminal before requesting a wake again.'
  ],
  [
    'claude_wake_insertion_pending',
    'A prior Claude paste could not be fully verified. The next wake requires another confirmed empty view after the wake interval.'
  ],
  [
    'target_busy_before_submit',
    'The pane started work while the wake was being pasted, so no Enter was sent and the text is still in the composer. Let the running turn or command finish; do not press Enter into it or paste another copy.'
  ],
  [
    'prompt_ownership_changed',
    'The composer changed after a submit attempt, so further Enter retries stopped. Inspect the input and task activity before retrying; do not submit or overwrite operator edits.'
  ],
  [
    'prompt_ownership_unverified',
    'The existing composer no longer matches the expected runtime prompt. No new paste or Enter was sent. Inspect and resolve the input without overwriting operator text.'
  ],
  [
    'prompt_consumed_without_submitted_turn',
    'Submit keys were sent and the composer cleared, but a new agent turn could not be verified. Inspect the pane and task activity before retrying; do not assume either successful submission or lost input.'
  ],
  [
    'delivery_write_failed',
    'A terminal write command failed. Earlier steps may already have pasted text or sent Enter. Inspect the pane and delivery log before retrying; do not paste another copy blindly.'
  ],
  [
    'delivery_verification_failed',
    'A terminal inspection command failed, so delivery could not be verified. Inspect the pane and delivery log before retrying; earlier steps may already have inserted or submitted the prompt.'
  ],
  [
    'delivery_failed',
    'Delivery could not be confirmed. Text may already be in the pane. Inspect the pane, binding and delivery log before deciding whether to submit or retry; do not paste another copy blindly.'
  ],
  [
    'target_busy_agent_work_visible',
    'The agent is visibly working in that pane. Wait for it to finish rather than injecting into live output.'
  ],
  [
    'target_pane_bound_to_different_agent',
    'The resolved target pane is bound to a DIFFERENT live agent -- the binding has drifted. Do not push again into that pane; re-register the intended agent with its correct $TMUX_PANE first.'
  ],
  [
    'user_input_present',
    'The operator has half-typed input in that pane. Injecting would corrupt it — clear the input line first.'
  ],
  [
    'target_shell_prompt_no_agent_cli',
    'That pane is at a shell prompt with no agent CLI running. Start the agent in the pane, or unregister the agent so it stops holding the binding.'
  ],
  [
    'dead_session',
    'The bound session no longer has the expected agent process in its pane. Re-register the agent from its live CLI pane before pushing again.'
  ],
  [
    'missing_binding',
    'No terminal binding exists for this agent, so there is nothing to push to. Have the agent re-register with its $TMUX_PANE as primaryPaneId.'
  ],
  [
    'missing_binding_no_candidate_panes',
    'No binding, and the fallback sweep found no candidate pane in this workspace. Have the agent re-register with its $TMUX_PANE as primaryPaneId.'
  ],
  [
    'ambiguous_pane_candidates',
    'The fallback sweep found several plausible panes and refused to guess. Have the agent re-register with its $TMUX_PANE as primaryPaneId.'
  ],
  [
    'ambiguous_binding',
    'Several live bindings claim this agent. Resolve the duplicate binding before pushing again.'
  ],
  [
    'stale_binding',
    'The stored binding no longer matches a live pane. Have the agent re-register with its current $TMUX_PANE.'
  ],
  [
    'agent_not_found',
    'No such agent in this workspace. Refresh the roster — the id is probably from a previous runtime.'
  ],
  [
    'agent_paused',
    'The agent is paused. Unpause it before pushing.'
  ],
  [
    'provider_capacity_blocked',
    'The provider reported a quota or spend limit, so autonomous wakes are paused. Wait for the recorded retry time or explicitly clear the capacity pause.'
  ],
  [
    'no_terminal_control',
    'This agent runs without terminal control, so it cannot be pushed to. Reach it through a channel post instead.'
  ],
  [
    'non_terminal_agent',
    'This agent is not terminal-backed. Reach it through a channel post instead.'
  ],
  [
    'no_wake_target',
    'The binding resolved to no usable tmux target. Have the agent re-register with its current $TMUX_PANE.'
  ],
  [
    'scheduler_disabled',
    'The scheduler is disabled in this runtime, which also disables terminal injection. Enable it to push.'
  ],
  [
    'prompt_caller_unresolved',
    'The prompt caller could not be resolved from this MCP session. Bind the session to your agent identity before retrying.'
  ],
  [
    'prompt_caller_mismatch',
    'The supplied actorAgentId does not match the agent bound to this MCP session. Retry with the bound identity.'
  ],
  [
    'prompt_caller_not_authorized',
    'Only the workspace lead, the target agent itself, the scheduler, or the operator route may send a pane prompt.'
  ],
  [
    'prompt_too_large',
    'The prompt exceeds the configured pane-prompt byte limit. Shorten it before retrying.'
  ],
  [
    'prompt_control_characters',
    'The prompt contains forbidden control characters. Only printable text, newline, and tab are accepted.'
  ],
  [
    'workspace_not_found',
    'The workspace no longer exists. Check the workspace id.'
  ]
])

const EXPIRED_AGENT_NEXT_STEP =
  'The agent identity is expired, so it cannot ack. It must call agent_register to come back; pushing again will not revive it.'
const PAUSED_FAMILY_NEXT_STEP = 'That agent family is paused for this workspace. Unpause the family before pushing.'
const DISABLED_FAMILY_NEXT_STEP = 'That agent family is disabled by operator policy. Enable the family in policy before pushing.'
const UNKNOWN_REASON_NEXT_STEP =
  'Unrecognised refusal reason — inspect the runtime log for this wake before retrying, since retrying may not help.'

export type WakeRefusalGuidance = {
  selfClearing: boolean
  nextStep: string
}

// Reasons are not all fixed strings: agent status and family pause are interpolated, and the
// wakeability path passes through free-form diagnostic text.
export function describeWakeRefusal(reason: string): WakeRefusalGuidance {
  const selfClearing = isSelfClearingWakeDedupeReason(reason)
  const exact = WAKE_REFUSAL_NEXT_STEPS.get(reason)
  if (exact) return { selfClearing, nextStep: exact }

  if (reason.startsWith('pending_context_directive_takes_precedence')) {
    return {
      selfClearing,
      nextStep: WAKE_REFUSAL_NEXT_STEPS.get('pending_context_directive_takes_precedence')!
    }
  }
  if (reason.startsWith('agent_family_paused:')) return { selfClearing, nextStep: PAUSED_FAMILY_NEXT_STEP }
  if (reason.startsWith('agent_family_disabled:')) return { selfClearing, nextStep: DISABLED_FAMILY_NEXT_STEP }
  if (reason === 'agent_status_expired') return { selfClearing, nextStep: EXPIRED_AGENT_NEXT_STEP }
  if (reason.startsWith('agent_status_')) {
    return {
      selfClearing,
      nextStep: `The agent is in status '${reason.slice('agent_status_'.length)}', which cannot receive a push. Recover the agent first.`
    }
  }
  if (reason.startsWith('not dispatchable')) {
    return { selfClearing, nextStep: 'The agent is not dispatchable for the stated reason. Fix that condition; pushing again will not.' }
  }
  if (reason.startsWith('no-terminal-control')) {
    return { selfClearing, nextStep: 'This agent runs without terminal control, so it cannot be pushed to. Reach it through a channel post instead.' }
  }

  return { selfClearing, nextStep: UNKNOWN_REASON_NEXT_STEP }
}
