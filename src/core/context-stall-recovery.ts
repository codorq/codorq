import type { RuntimeLogger } from '../runtime/logger.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import type { WorkspaceRecord } from './workspaces.js'
import {
  bindingIsEligibleForContextPolicy,
  resolveContextPolicy,
  resolveFamilyClearCommand,
  resolveFamilyContextPolicy,
  resolveFamilyCompactCommand,
  type ContextPolicy
} from './context-policy.js'

// Auto-compact recovery for the HARD context-limit stall (task 1d28bd50).
//
// Slice 5/6 policy (context-policy.ts) is driven by the measured context pct. That signal
// disappears exactly when it is needed most: once a Claude pane hits the hard wall it prints
// "Context limit reached · /compact or /clear to continue" and reports 0%, so every pct
// threshold reads as below-soft and the pane sits there until a human notices. The agent
// cannot rescue itself either — it can no longer start a turn, so a plain wake prompt is
// accepted visually and then does nothing.
//
// This module therefore decides from the PANE TEXT rather than from pct, and it is
// deliberately the narrowest possible escape hatch. The operator's boundary (task metadata,
// 2026-07-30): drive /compact only when the pane shows an explicit hard-limit signal at an
// idle prompt, the agent has assigned in-flight work, and nothing is running. Normal
// high-context work stays warning-only and keeps going through the agent-mediated directive.

// Claude prints the wall as "Context limit reached · /compact or /clear to continue", directly
// above the (empty) input box. Phrase presence anywhere in the capture is NOT enough: an agent
// that quotes the exact wall string mid-transcript, finishes its turn and returns to an idle
// prompt would otherwise satisfy every gate and get /compact driven into a healthy session
// (finding d421a8f1). Detection is therefore positional — the wall must be the last substantive
// line on screen, with nothing but terminal chrome and an empty prompt below it.
//
// Position alone is still not enough, because an agent's LAST output line can be the standalone
// quoted wall string. The real wall is rendered by Claude's own UI as a tool-result row and
// carries the `⎿` control marker; text the agent writes never does. Requiring that marker is what
// separates the two captures, so it is mandatory rather than decorative (finding d421a8f1,
// reviewer reproduction on a719ce0: {real:true, lastLineQuote:true}).
const WALL_MARKER = '⎿'
const WALL_LINE_PATTERN = new RegExp(`^[\\s│┃╎|]*${WALL_MARKER}[\\s│┃╎|]*context\\s+limit\\s+reached\\b`, 'iu')
const WALL_AFFORDANCE_PATTERN = /\/compact\b[^\n]{0,40}\/clear|\/clear\b[^\n]{0,40}\/compact/i

// Border/blank filler, an empty prompt line, and the footer Claude renders under the input box.
// Anything else below the wall means the session kept producing output.
//
// The allowlist is taken from a real capture, not from an idealized fixture. A live pane's
// trailing region looks like this (8 lines below the wall):
//
//   ✻ Cogitated for 13m 31s
//                         ✘ Auto-update failed · Run claude doctor
//   ─────────────────────────────────────────────
//   ❯
//   ─────────────────────────────────────────────
//      [Opus 5] 📁 codorq | 🌿 main ~1
//      ██████░░░░ 68% | 137K/200K | ⏱️ 384m 29s
//     ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
//
// Footer lines are recognized by their leading status glyph, by the bracketed model-status
// prefix, or by a known hint phrase. As TRAILING content the transcript glyphs (⎿ tool results,
// ⏺ assistant turns) are deliberately EXCLUDED, because those are exactly what a session keeps
// emitting after merely quoting the wall — ⎿ is required on the wall line itself and rejected
// below it.
const BORDER_CHARS = '\\s│┃╎|─━╭╮╰╯┌┐└┘'
const FOOTER_GLYPHS = '✻✳✶✷✸✹✺✢✽✘✔✓█░⏵⏱⧉'
const CHROME_LINE_PATTERN = new RegExp(`^[${BORDER_CHARS}]*$`, 'u')
const EMPTY_PROMPT_LINE_PATTERN = new RegExp(`^[${BORDER_CHARS}]*[>❯][${BORDER_CHARS}]*$`, 'u')
const FOOTER_GLYPH_LINE_PATTERN = new RegExp(`^[${BORDER_CHARS}]*[${FOOTER_GLYPHS}]`, 'u')
// "   [Opus 5] 📁 codorq | 🌿 main ~1" — a bracketed model label, not arbitrary bracketed text.
const FOOTER_MODEL_STATUS_PATTERN = /^[\s│┃╎|]*\[[A-Za-z][\w .+-]{0,30}\]\s/u
const FOOTER_HINT_PATTERN =
  /^[\s│┃╎|]*(\?\s+for\s+shortcuts|context\s+low\b|esc\s+to\s+|ctrl\+|shift\+)/iu

// The wall sits just above the input box, so only the footer block can legitimately follow it.
const MAX_TRAILING_CHROME_LINES = 16

export type HardContextLimitStallReason =
  | 'wall_at_idle_prompt'
  | 'empty_capture'
  | 'no_wall_line'
  | 'output_after_wall'
  | 'no_idle_prompt'

export interface HardContextLimitStallScan {
  stalled: boolean
  reason: HardContextLimitStallReason
}

function isChromeLine(line: string): boolean {
  return (
    CHROME_LINE_PATTERN.test(line) ||
    EMPTY_PROMPT_LINE_PATTERN.test(line) ||
    FOOTER_GLYPH_LINE_PATTERN.test(line) ||
    FOOTER_MODEL_STATUS_PATTERN.test(line) ||
    FOOTER_HINT_PATTERN.test(line)
  )
}

// Exported so future Claude UI variants are explicit and testable rather than a boolean guess.
export function scanForHardContextLimitStall(paneText: string | null | undefined): HardContextLimitStallScan {
  if (!paneText || !paneText.trim()) return { stalled: false, reason: 'empty_capture' }

  const lines = paneText.split('\n')
  let wallIndex = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (WALL_LINE_PATTERN.test(line.trim()) && WALL_AFFORDANCE_PATTERN.test(line)) {
      wallIndex = i
      break
    }
  }
  if (wallIndex === -1) return { stalled: false, reason: 'no_wall_line' }

  const trailing = lines.slice(wallIndex + 1)
  if (trailing.length > MAX_TRAILING_CHROME_LINES) return { stalled: false, reason: 'output_after_wall' }
  if (trailing.some((line) => !isChromeLine(line))) return { stalled: false, reason: 'output_after_wall' }
  // The operator's boundary requires an idle prompt: a prompt line carrying pending input is not
  // empty, so it fails this check and the pane is left alone.
  if (!trailing.some((line) => EMPTY_PROMPT_LINE_PATTERN.test(line))) {
    return { stalled: false, reason: 'no_idle_prompt' }
  }
  return { stalled: true, reason: 'wall_at_idle_prompt' }
}

export function detectHardContextLimitStall(paneText: string | null | undefined): boolean {
  return scanForHardContextLimitStall(paneText).stalled
}

// The wall disappearing is NOT the same as compaction succeeding (finding 2236db7e). Claude
// accepts /compact immediately, replaces the wall with "✳ Compacting conversation…" and then
// works for ~2 minutes. During that screen nothing is visibly running by the generic busy
// heuristics and the prompt is empty, so a nudge sent there would burn the single continuation
// prompt before the session can accept it. Compact completion is therefore read explicitly:
// only Claude's own "Compacted (ctrl+o to see full summary)" line, followed by an idle prompt,
// counts as success. Anything else — still compacting, an interrupted compact, an unrecognized
// screen — means WAIT, never nudge.
const COMPACTING_LINE_PATTERN = /compacting\s+conversation/iu
const COMPACTED_LINE_PATTERN = /\bcompacted\b[^\n]{0,60}(ctrl\+o|full\s+summary)/iu

export type CompactLifecyclePhase = 'compacting' | 'compacted' | 'unknown'

export function scanCompactLifecycle(paneText: string | null | undefined): CompactLifecyclePhase {
  if (!paneText || !paneText.trim()) return 'unknown'

  const lines = paneText.split('\n')
  let compactingIndex = -1
  let compactedIndex = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (compactedIndex === -1 && COMPACTED_LINE_PATTERN.test(lines[i])) compactedIndex = i
    if (compactingIndex === -1 && COMPACTING_LINE_PATTERN.test(lines[i])) compactingIndex = i
    if (compactedIndex !== -1 && compactingIndex !== -1) break
  }

  // A later "compacting" line supersedes an older completion from a previous cycle.
  if (compactingIndex > compactedIndex) return 'compacting'
  if (compactedIndex === -1) return 'unknown'
  // Completion without an idle prompt below it means the session is not back at the input box.
  const idle = lines.slice(compactedIndex + 1).some((line) => EMPTY_PROMPT_LINE_PATTERN.test(line))
  return idle ? 'compacted' : 'unknown'
}

// The completion marker is not proof that the completion still needs answering. "Compacted
// (ctrl+o to see full summary)" stays in the scrollback for the rest of the session, and the
// recovery cycle that would remember having answered it lives in memory, so it is gone after
// every runtime restart (finding 05d8c1cf). Without a second signal the first tick after a
// restart reads a months-old completion as a fresh unattended one and wakes a healthy pane.
//
// The signal that survives a restart is the pane itself: a continuation leaves its own line on
// screen, BELOW the marker, and everything below the marker is still there as long as the marker
// is. Three shapes count as "this completion was already answered":
//   - the runtime's own injected prompt (`codorq-wake:`, or the legacy bare `wake:auto`)
//   - a prompt line carrying content, i.e. the operator typed the continuation by hand
//   - an assistant turn (`⏺`), i.e. the session demonstrably ran after compacting
// Tool-result rows (`⎿`) are deliberately NOT evidence: the compact hook prints its own result
// row directly under the marker, and reading that as a continuation would disable the recovery
// for the very case it exists to serve.
const CONTINUATION_WAKE_PATTERN = /\b(codorq-wake:|wake:auto\b)/iu
const CONTINUATION_PROMPT_PATTERN = new RegExp(`^[${BORDER_CHARS}]*[>❯][${BORDER_CHARS}]*\\S`, 'u')
const CONTINUATION_TURN_PATTERN = new RegExp(`^[${BORDER_CHARS}]*⏺`, 'u')

export function compactCompletionAlreadyContinued(paneText: string | null | undefined): boolean {
  if (!paneText || !paneText.trim()) return false
  const lines = paneText.split('\n')
  let compactedIndex = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (COMPACTED_LINE_PATTERN.test(lines[i])) { compactedIndex = i; break }
  }
  if (compactedIndex === -1) return false
  return lines.slice(compactedIndex + 1).some((line) =>
    CONTINUATION_WAKE_PATTERN.test(line) ||
    CONTINUATION_PROMPT_PATTERN.test(line) ||
    CONTINUATION_TURN_PATTERN.test(line)
  )
}

// 'compact' drives the family compact command into a stalled pane; 'nudge' is the single
// continuation prompt sent once compaction has cleared the wall, because the SessionStart
// compact hook re-injects context but cannot start a turn. 'clear' is the same rescue for a pane
// that walled at a task BOUNDARY (task 335608b6): the wall is the same, but the conversation
// behind it is already durable, so clearing recovers the whole window instead of buying a summary
// of state Codorq holds structurally.
export type ContextStallAction = 'none' | 'compact' | 'nudge' | 'clear'

export interface ContextStallDecision {
  action: ContextStallAction
  reason: string
}

// Per-agent recovery cycle: which half of the recovery has already been delivered and when.
export interface ContextStallRecoveryState {
  phase: 'compact_sent' | 'clear_sent' | 'nudged'
  atMs: number
}

export function evaluateContextStallRecovery(input: {
  stalled: boolean
  compactPhase: CompactLifecyclePhase
  hasAssignedWork: boolean
  paneBusy: boolean
  hasCompactCommand: boolean
  // Boundary state from the task graph (context-policy evaluateTaskBoundaryState). Absent means
  // unknown, which keeps the pane on the compact path.
  atBoundary?: boolean
  isLead?: boolean
  family?: string | null
  hasClearCommand?: boolean
  // Screen evidence that this completion has already been answered; see
  // compactCompletionAlreadyContinued. Only consulted where in-memory state cannot help.
  compactContinued?: boolean
  state?: ContextStallRecoveryState | null
  cooldownMs: number
  nowMs: number
}): ContextStallDecision {
  // No noise for panes without in-flight work: an idle agent at the wall is the operator's
  // to reset, and driving /compact there would discard context nobody asked us to touch.
  if (!input.hasAssignedWork) return { action: 'none', reason: 'no_assigned_work' }
  // A pane mid-turn is never touched — the same rule the wake path already follows.
  if (input.paneBusy) return { action: 'none', reason: 'pane_busy' }

  if (input.stalled) {
    const boundaryClear = !input.isLead && input.family?.trim().toLowerCase() !== 'opencode' && input.atBoundary === true && input.hasClearCommand === true
    if (!boundaryClear && !input.hasCompactCommand) return { action: 'none', reason: 'no_compact_command' }
    if (input.state && input.cooldownMs > 0 && input.nowMs - input.state.atMs < input.cooldownMs) {
      return { action: 'none', reason: 'cooldown' }
    }
    if (boundaryClear) return { action: 'clear', reason: 'hard_context_limit_stall_at_boundary' }
    return { action: 'compact', reason: 'hard_context_limit_stall' }
  }

  // A driven clear needs no lifecycle confirmation: /clear is instantaneous and leaves no
  // "Compacted" marker to wait for, so the wall being gone IS the completion. The cleared pane
  // still cannot start its own turn, so it gets the same single continuation nudge.
  if (input.state?.phase === 'clear_sent') {
    return { action: 'nudge', reason: 'post_clear_resume' }
  }

  // Wall cleared. Exactly one continuation nudge per recovery cycle.
  if (input.state?.phase === 'compact_sent') {
    // The cycle is held open until compaction is CONFIRMED complete. Holding costs nothing —
    // a later tick still nudges — while nudging early spends the one prompt on a session that
    // cannot yet accept it (finding 2236db7e).
    if (input.compactPhase === 'compacting') return { action: 'none', reason: 'compact_in_progress' }
    if (input.compactPhase !== 'compacted') return { action: 'none', reason: 'compact_unconfirmed' }
    return { action: 'nudge', reason: 'post_compact_resume' }
  }
  // A compaction this runtime did not drive still strands the agent (task c89926ca): the operator
  // compacted pane %2889 by hand, the session came back to an idle prompt, and nothing continued
  // it because the cycle had not been started here. "We started it" was never the property that
  // mattered, and it is not even knowable — the cycle map is in-memory, so every restart forgets
  // the compacts it drove. What matters is the state on screen: a CONFIRMED completion at an idle
  // prompt, for an agent that still holds recoverable work. The confirmation requirement is what
  // keeps this narrow; an unrecognized screen still means wait.
  if (!input.state && input.compactPhase === 'compacted') {
    // Without a cycle in memory, the only thing separating an unanswered completion from one this
    // runtime already answered before it restarted is what the pane shows below the marker.
    if (input.compactContinued) return { action: 'none', reason: 'compaction_already_continued' }
    return { action: 'nudge', reason: 'compacted_without_recovery_cycle' }
  }
  return { action: 'none', reason: 'not_stalled' }
}

// Automated wake prefix so the existing pane inspection recognizes this as a runtime prompt
// (docs/agents/AGENT_GUIDELINES.md) rather than operator input.
export const CONTEXT_STALL_RESUME_PROMPT =
  'codorq-wake: automated recovery after context-limit compaction — run workspace_my_work, then resume your assigned task from the re-injected checkpoint'

// A cleared pane has no conversation at all, so its continuation is the documented onboarding
// path rather than "resume where you left off": identity from the terminal binding, active goal
// and next steps from the per-agent checkpoint injected at SessionStart.
export const CONTEXT_CLEAR_RESUME_PROMPT =
  'codorq-wake: automated recovery after a task-boundary clear — run workspace_my_work, read the injected checkpoint next steps, then start your top task'

export interface ContextStallRecoveryDeps {
  now(): number
  getRecoveryState(agentId: string): ContextStallRecoveryState | undefined
  setRecoveryState(agentId: string, value: ContextStallRecoveryState): void
  clearRecoveryState(agentId: string): void
  // Pane text for the binding, or null when it cannot be captured (dead pane, no target).
  capturePaneText(binding: TerminalBindingRecord): string | null
  // True when a turn/tool is visibly running or input is already pending in the pane.
  isPaneBusy(binding: TerminalBindingRecord): boolean
  hasAssignedWork(agentId: string): boolean
  // Absent means the caller cannot see the task graph, so no pane is ever treated as a boundary.
  getTaskBoundaryState?(agentId: string): { atBoundary: boolean; reason: string } | undefined
  // A clear is authorized only after the caller re-reads task lineage, binding, and fresh usage
  // immediately before delivery. Missing authority fails closed; hard-wall compaction stays separate.
  authorizeClearAsync?(input: { agent: AgentInstanceRecord; binding: TerminalBindingRecord }): Promise<
    | { ok: true; agent: AgentInstanceRecord; binding: TerminalBindingRecord }
    | { ok: false; reason: string }
  >
  driveCompactCommandAsync(input: {
    agent: AgentInstanceRecord
    binding: TerminalBindingRecord
    command: string
  }): Promise<{ ok: boolean; reason?: string }>
  // Same delivery path as the compact command, with the family clear command instead.
  driveClearCommandAsync?(input: {
    agent: AgentInstanceRecord
    binding: TerminalBindingRecord
    command: string
  }): Promise<{ ok: boolean; reason?: string }>
  sendResumeNudgeAsync(input: {
    agent: AgentInstanceRecord
    binding: TerminalBindingRecord
    prompt: string
  }): Promise<{ ok: boolean; reason?: string }>
  recordRecoveryEventAsync(input: {
    agent: AgentInstanceRecord
    binding: TerminalBindingRecord
    // 'detected' records a wall this tick saw but declined to act on, so the absence of a
    // compact stops being indistinguishable from the absence of a detection.
    action: Exclude<ContextStallAction, 'none'> | 'detected'
    outcome: string
  }): Promise<void>
  runtimeLogger?: RuntimeLogger
}

// Orchestration over every live binding. Runs on the same wake tick as the pct-driven policy
// but stays independent of it: pct is unusable in exactly the state this recovers.
export async function evaluateAndRecoverContextStallsAsync(
  deps: ContextStallRecoveryDeps,
  input: {
    workspace: Pick<WorkspaceRecord, 'metadata'> & Partial<Pick<WorkspaceRecord, 'leadAgentId'>> | null | undefined
    bindings: TerminalBindingRecord[]
    agents: AgentInstanceRecord[]
  }
): Promise<void> {
  const workspacePolicy = resolveContextPolicy(input.workspace?.metadata)
  const nowMs = deps.now()
  const agentById = new Map(input.agents.map((a) => [a.id, a]))

  for (const binding of input.bindings) {
    if (!bindingIsEligibleForContextPolicy(binding)) continue
    const agent = agentById.get(binding.agentId)
    if (!agent || (agent.status !== 'active' && agent.status !== 'idle')) continue

    // Cheap gates FIRST: reading a pane costs a tmux round-trip per binding per tick, and an
    // agent without in-flight work can never reach an action anyway (AC4).
    const state = deps.getRecoveryState(agent.id)
    if (!deps.hasAssignedWork(agent.id)) {
      if (state) deps.clearRecoveryState(agent.id)
      continue
    }

    let paneText: string | null
    try {
      paneText = deps.capturePaneText(binding)
    } catch (err) {
      deps.runtimeLogger?.warn('memory-service', 'context-stall-capture-failed', {
        agentId: agent.id,
        error: err instanceof Error ? err.message : String(err)
      })
      continue
    }
    if (paneText === null) continue

    const stalled = detectHardContextLimitStall(paneText)
    const compactPhase = scanCompactLifecycle(paneText)

    // A walled pane cannot checkpoint, so this is the one path that may drive a command without an
    // acknowledged cycle, and it therefore obeys the family mode like everything else (task
    // ecf52da7): automatic drives it, advisory only through the visible hardWallRecovery override,
    // disabled never. A declined wall is still recorded so it stays observable.
    const policy: ContextPolicy = resolveFamilyContextPolicy(workspacePolicy, agent.family)
    const recoveryAllowed = policy.mode === 'automatic' || (policy.mode === 'advisory' && policy.hardWallRecovery)
    if (!recoveryAllowed) {
      if (stalled) {
        await deps.recordRecoveryEventAsync({
          agent,
          binding,
          action: 'detected',
          outcome: policy.mode === 'disabled' ? 'declined:family_disabled' : 'declined:hard_wall_recovery_off'
        })
      }
      if (state) deps.clearRecoveryState(agent.id)
      continue
    }
    const cooldownMs = policy.cooldownMinutes * 60_000
    // Nothing to decide and nothing to remember. A confirmed completion is exempt: that is the
    // one screen without a cycle behind it that still needs an action (task c89926ca).
    if (!stalled && !state && compactPhase !== 'compacted') continue

    const boundary = deps.getTaskBoundaryState?.(agent.id)
    const decision = evaluateContextStallRecovery({
      stalled,
      compactPhase,
      compactContinued: compactCompletionAlreadyContinued(paneText),
      hasAssignedWork: true,
      paneBusy: deps.isPaneBusy(binding),
      hasCompactCommand: !!resolveFamilyCompactCommand(agent.family),
      atBoundary: boundary?.atBoundary === true,
      isLead: input.workspace?.leadAgentId === agent.id || agent.roles?.includes('lead') === true,
      family: agent.family,
      hasClearCommand: !!deps.driveClearCommandAsync && !!resolveFamilyClearCommand(agent.family),
      state,
      cooldownMs,
      nowMs
    })

    if (decision.action === 'none') {
      // A detected wall we declined is the case the live gate could not diagnose: leave durable
      // evidence naming the gate that held, but stay silent for the ordinary not-stalled ticks.
      if (stalled) {
        await deps.recordRecoveryEventAsync({
          agent,
          binding,
          action: 'detected',
          outcome: `declined:${decision.reason}`
        })
      }
      // Forget a finished cycle so a later stall starts clean — but not while the completion is
      // still the screen. "Compacted (ctrl+o to see full summary)" stays visible until the session
      // scrolls it away, and dropping the marker under it would make the very next tick read a
      // fresh completion and nudge again, once per tick.
      if (!stalled && state?.phase === 'nudged' && compactPhase !== 'compacted') {
        deps.clearRecoveryState(agent.id)
      }
      continue
    }

    if (decision.action === 'clear') {
      const authorization = await deps.authorizeClearAsync?.({ agent, binding })
      if (!authorization?.ok) {
        await deps.recordRecoveryEventAsync({
          agent,
          binding,
          action: 'detected',
          outcome: `declined:${authorization?.reason ?? 'clear_authority_unavailable'}`
        })
        continue
      }
      const command = resolveFamilyClearCommand(agent.family)!
      let result: { ok: boolean; reason?: string }
      try {
        result = await deps.driveClearCommandAsync!({ agent: authorization.agent, binding: authorization.binding, command })
      } catch (err) {
        deps.runtimeLogger?.warn('memory-service', 'context-stall-clear-failed', {
          agentId: agent.id,
          error: err instanceof Error ? err.message : String(err)
        })
        continue
      }
      if (result.ok) deps.setRecoveryState(agent.id, { phase: 'clear_sent', atMs: nowMs })
      await deps.recordRecoveryEventAsync({
        agent,
        binding,
        action: 'clear',
        outcome: result.ok ? 'clear_driven' : `skipped:${result.reason ?? 'unknown'}`
      })
      continue
    }

    if (decision.action === 'compact') {
      const command = resolveFamilyCompactCommand(agent.family)!
      let result: { ok: boolean; reason?: string }
      try {
        result = await deps.driveCompactCommandAsync({ agent, binding, command })
      } catch (err) {
        deps.runtimeLogger?.warn('memory-service', 'context-stall-compact-failed', {
          agentId: agent.id,
          error: err instanceof Error ? err.message : String(err)
        })
        continue
      }
      // Cooldown starts only on a delivered command; a gated skip retries next tick.
      if (result.ok) deps.setRecoveryState(agent.id, { phase: 'compact_sent', atMs: nowMs })
      await deps.recordRecoveryEventAsync({
        agent,
        binding,
        action: 'compact',
        outcome: result.ok ? 'compact_driven' : `skipped:${result.reason ?? 'unknown'}`
      })
      continue
    }

    let result: { ok: boolean; reason?: string }
    try {
      result = await deps.sendResumeNudgeAsync({
        agent,
        binding,
        prompt: state?.phase === 'clear_sent' ? CONTEXT_CLEAR_RESUME_PROMPT : CONTEXT_STALL_RESUME_PROMPT
      })
    } catch (err) {
      deps.runtimeLogger?.warn('memory-service', 'context-stall-nudge-failed', {
        agentId: agent.id,
        error: err instanceof Error ? err.message : String(err)
      })
      continue
    }
    // Keep the cycle timestamp so the cooldown still measures from the compact we drove; only
    // the phase advances, which is what stops a second nudge.
    if (result.ok) {
      const existing = deps.getRecoveryState(agent.id)
      deps.setRecoveryState(agent.id, { phase: 'nudged', atMs: existing?.atMs ?? nowMs })
    }
    await deps.recordRecoveryEventAsync({
      agent,
      binding,
      action: 'nudge',
      outcome: result.ok ? 'nudged' : `skipped:${result.reason ?? 'unknown'}`
    })
  }
}
