// SessionStart registration refusals reach the hook as presence stderr, which the agent never
// sees; keep the decisive refusal line so the summary can report it.
export function extractRegistrationRefusal(stderr) {
  if (typeof stderr !== 'string' || !stderr.trim()) return null
  const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean)
  const line = lines.find(l => l.includes('[session-channel-presence] ERROR:'))
    || lines.find(l => l.includes('[session-channel-presence] agent-register exited'))
    || lines.find(l => l.includes('provider_process_unverified'))
  if (!line) return null
  return line.length > 400 ? `${line.slice(0, 399)}…` : line
}

// After a refused registration a bootstrap record (an inherited CODORQ_AGENT_ID, an expired row)
// is only a candidate: it is this session's identity only when the origin-checked proof mint for
// it succeeds. Without a refusal the record keeps its existing presentation.
export function boundIdentityAfterMint(me, { registrationError, proofResult } = {}) {
  if (!me) return null
  if (!extractRegistrationRefusal(registrationError)) return me
  return proofResult?.ok === true ? me : null
}

export function formatBoundIdentityLine(me, opts = {}) {
  if (opts?.ambiguous) return 'Bound Identity: ambiguous'
  if (!me && extractRegistrationRefusal(opts?.registrationError)) return 'Bound Identity: unavailable (SessionStart registration was refused)'
  if (!me) return 'Bound Identity: none'
  const roles = Array.isArray(me.roles) ? me.roles.join(',') : ''
  return `Bound Identity: ${me.displayName} (${me.id}) roles=${roles} session=${me.sessionId || 'none'}`
}

export function formatBoundIdentityGuidance(me, opts = {}) {
  if (opts?.ambiguous) {
    return 'Multiple candidate identities are bound to this pane/session and none resolves with confidence — verify with workspace_my_work before adopting or registering. Do NOT assume the identity above (if any) is correct.'
  }
  const refusal = me ? null : extractRegistrationRefusal(opts?.registrationError)
  if (refusal) {
    return `This session has no Codorq identity yet: ${refusal} ` +
      'Do NOT call agent_register, adopt another agent\'s identity, or start a new conversation to retry. ' +
      'A later hook in this same session may still register this pane; once ~/.codorq/channel-state names an agent for this session and pane, ' +
      `mint a proof from inside this pane with \`${opts.mintCommand}\` and pass it to identity_adopt. ` +
      'Until then, or if the mint is refused, report the exact refusal to the workspace lead or operator.' +
      (opts.candidateMintRefusal
        ? ` The proof mint for candidate ${opts.candidateMintRefusal.agentId} was refused (reason=${opts.candidateMintRefusal.reason}); it is not this session's identity.`
        : '')
  }
  return me
    ? 'This pane/session already has a live Codorq identity — bind it by passing the Identity Proof below to your first workspace_my_work call. Do NOT call agent_register unless it is explicitly expired/unreclaimable or the operator asks for a distinct new agent.'
    : 'No bound identity found for this pane/session. Call agent_register to establish one.'
}

export function formatIdentityProofLine(me, workspaceId, proof) {
  if (!me || !workspaceId || !proof) return null
  return `Identity Proof: pass identityProof=${proof} to your first workspace_my_work call with workspaceId=${workspaceId} agentId=${me.id}; that check-in atomically binds this MCP session (single-use, expires in 15 minutes).`
}

export function formatIdentityRecoveryLine(result) {
  if (!result || result.ok !== false) return null
  if (result.reason === 'identity_continuity_unrecoverable' && result.recovery?.registerExactlyOnce === true) {
    return `Identity Recovery: ${result.recovery.message}`
  }
  const guidance = {
    previous_pane_still_live: 'The prior pane is still live; return to it and adopt there. Do not register a replacement.',
    current_pane_occupied: 'This pane has another live owner; adopt that occupant or move to a free pane. Do not displace it or register over it.',
    pane_not_live: 'This hook is not running in a live tmux pane; rerun recovery inside the current live pane.',
    caller_not_in_pane: 'Run identity-proof-mint from inside the pane named by TMUX_PANE.',
    caller_ancestry_unverifiable: 'Caller ancestry could not be inspected reliably. Restore read-only tmux/process inspection, then retry the exact mint in your own pane. Use the platform scoped approval path if inspection was denied. Do not register a replacement or borrow another pane.',
    agent_session_not_live: 'No process-backed live runtime session could be proven for this identity. Preserve the existing identity and pane binding; do not register a replacement or repair database rows. Ask the workspace lead or operator to recover the stranded state.',
    hook_session_mismatch: 'The hook session does not match the recoverable runtime session; inspect durable workspace state before registering anything.',
    previous_pane_unverifiable: 'The previous pane cannot be proven dead; operator verification is required before replacement.',
    terminal_binding_not_live: 'The binding is not recoverable while the identity is still live; inspect or retire it explicitly before replacement.'
  }[result.reason]
  return `Identity Recovery: ${guidance || 'The proof mint was refused. Preserve the current identity and pane state; do not register a replacement or alter runtime records. Report this refusal to the workspace lead or operator for recovery.'} (reason=${result.reason || 'unknown'})`
}
