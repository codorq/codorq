// Lifecycle and wake outcomes are stored as `<kind>` or `<kind>:<reason>` codes. The operator reads
// a short sentence; the raw code stays available on hover for diagnosis.

const KIND_LABELS: Record<string, string> = {
  directive_delivered: 'Directive delivered',
  command_delivered: 'Command delivered',
  acknowledged: 'Acknowledged',
  completed: 'Completed',
  superseded: 'Superseded',
  expired: 'Expired',
  deferred: 'Deferred',
  escalated: 'Escalated',
  awaiting_operator: 'Waiting for you',
  sent: 'Sent',
  skipped: 'Skipped'
}

const REASON_LABELS: Record<string, string> = {
  advisory_mode: 'advisory mode, run /compact or /clear yourself',
  command_not_allowlisted: 'command not allowlisted for this family, run it yourself',
  awaiting_operator_ttl: 'no operator action in time',
  observed_session_start: 'new session started',
  observed_native_boundary: 'agent compacted or cleared itself',
  usage_relief_observed: 'usage stayed low, no reset observed',
  reonboarded: 'agent re-onboarded',
  family_disabled: 'family disabled',
  identity_or_binding_changed: 'agent identity or pane changed',
  unanswered_past_cooldown: 'unanswered past the cooldown',
  action_changed: 'needed action changed',
  unanswered_at_hard: 'unanswered at the hard threshold',
  operator_attention: 'operator attention needed',
  no_cycle: 'no open cycle',
  no_wake_target: 'no pane to deliver to',
  pending_wake_not_owned_by_cycle: 'another wake is pending',
  target_busy_agent_work_visible: 'agent busy',
  user_input_present: 'unsent text in the composer',
  target_in_copy_mode: 'pane in copy mode',
  target_composer_not_receptive: 'composer not ready',
  target_native_decision_dialog: 'agent showing a decision dialog',
  target_shell_prompt_no_agent_cli: 'pane shows a shell, not the agent',
  target_pane_bound_to_different_agent: 'pane belongs to another agent',
  target_pending_automated_wake_prompt: 'earlier wake not yet answered',
  agent_waiting_for_human: 'agent waiting for you',
  workspace_paused_or_draining: 'workspace paused or draining',
  duplicate_tick_rate_limited: 'rate limited',
  coalesced_equivalent_wake: 'same wake already sent',
  missing_binding: 'no pane binding',
  stale_binding: 'pane binding stale',
  ambiguous_binding: 'pane binding ambiguous',
  dead_session: 'terminal session gone',
  delivery_failed: 'delivery failed',
  delivery_write_failed: 'delivery failed',
  delivery_verification_failed: 'delivery not confirmed',
  prompt_unsubmitted: 'prompt not submitted',
  agent_paused: 'agent paused',
  agent_not_found: 'agent not found',
  provider_capacity_blocked: 'provider capacity limit',
  scheduler_disabled: 'scheduler disabled'
}

function humanize(code: string): string {
  return code.replace(/_/g, ' ').trim()
}

function reasonLabel(reason: string): string {
  if (REASON_LABELS[reason]) return REASON_LABELS[reason]
  const actor = reason.match(/^(manual|retry|retire)_by_(.+)$/)
  if (actor) {
    const verb = actor[1] === 'manual' ? 'marked done' : actor[1] === 'retry' ? 'retried' : 'retired'
    return `${verb} by ${actor[2]}`
  }
  return humanize(reason)
}

export function outcomeLabel(code: string | null | undefined): string {
  const raw = code?.trim()
  if (!raw) return '—'
  const separator = raw.indexOf(':')
  const kind = separator === -1 ? raw : raw.slice(0, separator)
  const reason = separator === -1 ? '' : raw.slice(separator + 1)
  const kindText = KIND_LABELS[kind] ?? humanize(kind)
  return reason ? `${kindText}: ${reasonLabel(reason)}` : kindText
}
