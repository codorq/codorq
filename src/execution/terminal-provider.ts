/**
 * Terminal attach provider contract (v0).
 *
 * Scope:
 *   Define how Codorq asks a GUI terminal provider (e.g. WezTerm) to open a
 *   surface that attaches to an existing tmux-backed session owned by the
 *   session-controller layer. The provider returns a *plan* (argv + env +
 *   description) rather than executing anything, so the runtime and the
 *   operator UI can inspect, log, or override before running the actual shell
 *   out. Pure argument generation keeps the contract trivially testable.
 *
 * Boundary vs. the session-controller / tmux layer:
 *   - The tmux adapter owns session identity, lifecycle, and attach_or_rebind
 *     against the tmux server itself (see session-controller.ts).
 *   - The provider layer never mints or durable-names sessions. It consumes
 *     the `tmuxSessionName` emitted by the backend and produces CLI arguments
 *     that land a GUI client on that session.
 *   - If the GUI is closed, the tmux session survives. If the tmux session
 *     dies, nothing the provider does can resurrect it.
 *
 * Reuse-vs-spawn policy:
 *   The caller passes `preferExisting: boolean` on every attach request.
 *     - false  -> plan contains only `spawn` (always open a fresh window).
 *     - true   -> plan contains `discovery`, `matchPolicy`, `focus`, and
 *                 `spawn`. The caller runs `discovery`, parses the output,
 *                 finds a pane whose label matches `matchPolicy.expectedLabel`,
 *                 substitutes `{paneId}` in `focus.args`, and runs it. If any
 *                 step fails the caller falls back to `spawn`.
 *
 * WSL / host-specific requirements (explicit, not implicit):
 *   `TerminalHostDescriptor.kind` says whether tmux is local or inside WSL.
 *   When kind is 'wsl', `wslDistro` is REQUIRED — the provider refuses to
 *   guess. `workspaceCwd` is always in the *host namespace* (a WSL-side path
 *   when kind is 'wsl', a native path otherwise). Path translation between
 *   Windows and WSL is out of scope — callers must hand us the right shape.
 *   `hostId` is opaque to the provider and only used for log/description
 *   text; lifecycle checks against the wrong host are the backend's job.
 *
 * Deferred for later phases (documented so the contract is not mistaken for complete):
 *   - Non-WezTerm GUI providers (iTerm2, Windows Terminal, Ghostty, Kitty,
 *     tmuxinator, plain xterm).
 *   - Persistent provider-side pane/tab tracking: today the reuse path is
 *     discovery-by-label on every attach. A durable `paneId` cache keyed by
 *     `sessionId` would avoid the discovery roundtrip but needs a store.
 *   - Full web launch flow: the operator web UI button that invokes a
 *     provider is still a separate slice; this file only covers the
 *     argument-generation contract it will call.
 *   - Windows-native (non-WSL) tmux/GUI bridge.
 *   - Post-attach window-title or CODORQ-env injection coordination.
 */

export type TerminalHostKind = 'local' | 'wsl'

export interface TerminalHostDescriptor {
  hostId: string
  kind: TerminalHostKind
  wslDistro?: string
}

export interface TerminalAttachRequest {
  tmuxSessionName: string
  host: TerminalHostDescriptor
  workspaceCwd: string
  windowLabel: string
  /**
   * Additional labels an already-open pane may carry. In practice
   * scripts/agent-tab-title.mjs retitles tmux-hosted panes to
   * "<workspaceId> - [tmux]", so discovery must also accept the workspace id
   * (and tmux session name), not only the windowLabel this runtime would set.
   */
  alternateLabels?: string[]
  preferExisting: boolean
  env?: Record<string, string>
}

export interface TerminalInvocation {
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  description: string
}

export interface TerminalMatchPolicy {
  description: string
  expectedLabel: string
  /** Every label that counts as a match, expectedLabel included. Compared suffix-normalized against tab_title and window_title. */
  acceptableLabels?: string[]
}

export interface TerminalAttachPlan {
  provider: string
  discovery?: TerminalInvocation
  matchPolicy?: TerminalMatchPolicy
  focus?: TerminalInvocation
  spawn: TerminalInvocation
}

export interface TerminalAttachProvider {
  readonly name: string
  planAttach(request: TerminalAttachRequest): TerminalAttachPlan
}

export const FOCUS_PANE_ID_PLACEHOLDER = '{paneId}'

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function buildAttachShellArgv(request: TerminalAttachRequest): string[] {
  const shellCmd = `cd ${posixSingleQuote(request.workspaceCwd)} && exec tmux attach -t ${posixSingleQuote(request.tmuxSessionName)}`
  if (request.host.kind === 'wsl') {
    if (!request.host.wslDistro) {
      throw new Error('TerminalAttachProvider: WSL host requires wslDistro in TerminalHostDescriptor')
    }
    return ['wsl', '-d', request.host.wslDistro, '--', 'bash', '-lc', shellCmd]
  }
  return ['bash', '-lc', shellCmd]
}

export class WezTermAttachProvider implements TerminalAttachProvider {
  readonly name = 'wezterm'

  planAttach(request: TerminalAttachRequest): TerminalAttachPlan {
    const attachArgv = buildAttachShellArgv(request)

    const spawnCwd = request.host.kind === 'wsl' ? undefined : request.workspaceCwd

    const spawn: TerminalInvocation = {
      command: 'wezterm',
      args: [
        'cli',
        'spawn',
        '--new-window',
        '--window-title',
        request.windowLabel,
        '--',
        ...attachArgv
      ],
      cwd: spawnCwd,
      env: request.env,
      description: `open new WezTerm window labeled "${request.windowLabel}" attached to tmux session ${request.tmuxSessionName}`
    }

    if (!request.preferExisting) {
      return { provider: this.name, spawn }
    }

    const discovery: TerminalInvocation = {
      command: 'wezterm',
      args: ['cli', 'list', '--format', 'json'],
      description: 'list existing WezTerm panes to find an attachable window'
    }

    const matchPolicy: TerminalMatchPolicy = {
      description:
        'match a pane whose tab_title or window_title (with any " - [tmux]" suffix stripped) equals one of the acceptable labels',
      expectedLabel: request.windowLabel,
      acceptableLabels: [...new Set([request.windowLabel, ...(request.alternateLabels ?? [])])]
    }

    const focus: TerminalInvocation = {
      command: 'wezterm',
      args: ['cli', 'activate-pane', '--pane-id', FOCUS_PANE_ID_PLACEHOLDER],
      description: `focus an existing WezTerm pane already attached to ${request.tmuxSessionName}`
    }

    return { provider: this.name, discovery, matchPolicy, focus, spawn }
  }
}
