/**
 * Terminal launcher (v0).
 *
 * Bridges a `TerminalAttachPlan` (pure argv/env from the provider layer) into
 * an actual operator-visible launch. Uses spawnSync without a shell — same
 * pattern as session-controller.ts — so there is no command-injection surface
 * even though provider plans include user-derived strings (workspace cwd,
 * window label).
 *
 * Steps:
 *   1. Verify the tmux session is alive on this host. If not, return a
 *      structured outcome — the runtime session record may still exist in
 *      durable storage, but the underlying tmux container is gone, so any
 *      attach attempt would fail at the shell.
 *   2. Honor `preferExisting`: run the plan's discovery command, parse the
 *      provider-specific JSON, find a pane whose label matches the policy,
 *      and run `focus` with the discovered pane id. On any failure step
 *      (discovery exit non-zero, JSON malformed, no match, focus exit
 *      non-zero) fall back to `spawn`. This avoids duplicate windows when a
 *      WezTerm pane is already attached to the same tmux session.
 *   3. Otherwise (or on fallback) run `spawn` to open a fresh window.
 *
 * SessionController/TmuxBackend remains the source of truth for session
 * lifecycle. This launcher never mutates session state — it only inspects
 * tmux, runs provider CLIs, and returns a result. Callers decide whether to
 * mutate runtime-session/agent rows based on the outcome.
 *
 * The exec and tmux-check hooks are injectable so unit tests can drive the
 * full state machine without spawning real processes.
 */

import { spawnSync, SpawnSyncReturns } from 'node:child_process'
import { FOCUS_PANE_ID_PLACEHOLDER, TerminalAttachPlan, TerminalInvocation } from './terminal-provider.js'
import { matchWezTermPaneByLabels } from '../terminal/wezterm-controller.js'
import { stripOperatorControlEnv } from '../core/operator-auth.js'

export type TerminalLaunchState =
  | 'focused'
  | 'spawned'
  | 'missing'
  | 'launch_failed'

export type TerminalFocusAttemptState = 'no_match' | 'discovery_failed' | 'focus_failed'

export interface TerminalFocusAttemptFailure {
  state: TerminalFocusAttemptState
  diagnostic?: string
}

export interface TerminalLaunchOutcome {
  ok: boolean
  state: TerminalLaunchState
  message: string
  ranCommand?: { command: string; args: string[] }
  paneId?: string
  diagnostic?: string
  /** Why the reuse-by-label focus step did not focus, when the launcher fell back to spawn. */
  focusAttempt?: TerminalFocusAttemptFailure
}

export interface ExecResult {
  status: number | null
  stdout: string
  stderr: string
}

export type ExecFn = (
  command: string,
  args: string[],
  options?: { cwd?: string; env?: Record<string, string> }
) => ExecResult

export type TmuxHasSessionFn = (tmuxSessionName: string) => boolean

export interface ExecuteAttachInput {
  plan: TerminalAttachPlan
  tmuxSessionName: string
  exec?: ExecFn
  hasTmuxSession?: TmuxHasSessionFn
}

const defaultExec: ExecFn = (command, args, options) => {
  const result: SpawnSyncReturns<Buffer> = spawnSync(command, args, {
    cwd: options?.cwd,
    env: stripOperatorControlEnv({ ...process.env, ...options?.env }),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  return {
    status: result.status,
    stdout: result.stdout?.toString() ?? '',
    stderr: result.stderr?.toString() ?? ''
  }
}

const defaultHasTmuxSession: TmuxHasSessionFn = (name) => {
  const result = spawnSync('tmux', ['has-session', '-t', name], { env: stripOperatorControlEnv(process.env), stdio: 'ignore' })
  return result.status === 0
}

function findExistingPaneId(stdout: string, labels: ReadonlyArray<string>): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  return matchWezTermPaneByLabels(parsed, labels)?.paneId
}

function substitutePaneId(args: string[], paneId: string): string[] {
  return args.map(arg => (arg === FOCUS_PANE_ID_PLACEHOLDER ? paneId : arg))
}

function execInvocation(invocation: TerminalInvocation, exec: ExecFn): ExecResult {
  return exec(invocation.command, invocation.args, { cwd: invocation.cwd, env: invocation.env })
}

type FocusExistingResult =
  | { outcome: TerminalLaunchOutcome }
  | { failure: TerminalFocusAttemptFailure }
  | undefined

function tryFocusExisting(
  plan: TerminalAttachPlan,
  tmuxSessionName: string,
  exec: ExecFn
): FocusExistingResult {
  if (!plan.discovery || !plan.matchPolicy || !plan.focus) return undefined
  const discovery = execInvocation(plan.discovery, exec)
  if (discovery.status !== 0) {
    return {
      failure: {
        state: 'discovery_failed',
        diagnostic: `${plan.discovery.command} exited ${discovery.status ?? 'null'}: ${discovery.stderr.trim()}`
      }
    }
  }
  const labels = [
    plan.matchPolicy.expectedLabel,
    ...(plan.matchPolicy.acceptableLabels ?? []),
    tmuxSessionName
  ]
  const paneId = findExistingPaneId(discovery.stdout, labels)
  if (!paneId) {
    return {
      failure: {
        state: 'no_match',
        diagnostic: `no pane's tab_title or window_title matched any of: ${[...new Set(labels)].join(', ')}`
      }
    }
  }
  const focusArgs = substitutePaneId(plan.focus.args, paneId)
  const focus = exec(plan.focus.command, focusArgs, { cwd: plan.focus.cwd, env: plan.focus.env })
  if (focus.status !== 0) {
    return {
      failure: {
        state: 'focus_failed',
        diagnostic: `${plan.focus.command} exited ${focus.status ?? 'null'}: ${focus.stderr.trim()}`
      }
    }
  }
  return {
    outcome: {
      ok: true,
      state: 'focused',
      message: `Focused existing ${plan.provider} pane ${paneId} (label "${plan.matchPolicy.expectedLabel}").`,
      ranCommand: { command: plan.focus.command, args: focusArgs },
      paneId
    }
  }
}

export function executeAttachPlan(input: ExecuteAttachInput): TerminalLaunchOutcome {
  const exec = input.exec ?? defaultExec
  const hasTmuxSession = input.hasTmuxSession ?? defaultHasTmuxSession

  if (!hasTmuxSession(input.tmuxSessionName)) {
    return {
      ok: false,
      state: 'missing',
      message:
        `tmux session "${input.tmuxSessionName}" not found on this host. ` +
        `The runtime session record exists but the tmux container is gone — ` +
        `start a new session instead of attempting to attach.`
    }
  }

  const focusResult = tryFocusExisting(input.plan, input.tmuxSessionName, exec)
  if (focusResult && 'outcome' in focusResult) return focusResult.outcome
  const focusAttempt = focusResult?.failure

  const spawn = execInvocation(input.plan.spawn, exec)
  if (spawn.status === 0) {
    return {
      ok: true,
      state: 'spawned',
      message: `Spawned new ${input.plan.provider} window attached to ${input.tmuxSessionName}.`,
      ranCommand: { command: input.plan.spawn.command, args: input.plan.spawn.args },
      focusAttempt
    }
  }

  const stderr = spawn.stderr.trim()
  return {
    ok: false,
    state: 'launch_failed',
    message:
      `Failed to launch terminal provider "${input.plan.provider}" ` +
      `(exit=${spawn.status ?? 'null'}).` +
      (stderr ? ` ${stderr}` : ''),
    ranCommand: { command: input.plan.spawn.command, args: input.plan.spawn.args },
    diagnostic: stderr || undefined,
    focusAttempt
  }
}
