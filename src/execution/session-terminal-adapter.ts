/**
 * Session -> terminal-provider adapter (v0).
 *
 * Scope:
 *   Compose a `SessionControllerRecord` emitted by the session-controller
 *   (specifically, a record sourced from a tmux-capable backend) with a
 *   `TerminalHostDescriptor` and caller-supplied workspace cwd, producing a
 *   `TerminalAttachRequest` that any `TerminalAttachProvider` can turn into a
 *   plan. Also offers a convenience `planSessionAttach` that defaults to
 *   `WezTermAttachProvider`.
 *
 * Boundary:
 *   - The session-controller layer is the source of session identity
 *     (sessionId, agentId, tmuxSessionName, state).
 *   - The terminal-provider layer is a pure argv/env generator.
 *   - This adapter is the thin composition between them. It never mints
 *     session names, never executes CLIs, never owns lifecycle. If the
 *     record lacks `tmuxSessionName` or the session is terminated/not yet
 *     attachable, the adapter refuses to produce a plan.
 *
 * Reuse-vs-spawn:
 *   `preferExisting` passes straight through to the provider. The default
 *   windowLabel derives from the tmux session name so that reuse matching
 *   survives agent re-registrations that mint a fresh agentId. Callers can
 *   override when they want a more human-readable title.
 */

import {
  TerminalAttachPlan,
  TerminalAttachProvider,
  TerminalAttachRequest,
  TerminalHostDescriptor,
  TerminalHostKind,
  WezTermAttachProvider
} from './terminal-provider.js'
import { SessionControllerRecord, buildTmuxSessionName } from './session-controller.js'
import { hostname } from 'node:os'

export interface SessionAttachOptions {
  host: TerminalHostDescriptor
  workspaceCwd: string
  preferExisting: boolean
  windowLabel?: string
  env?: Record<string, string>
}

/**
 * Stable label that survives agent re-registration. Uses the deterministic
 * tmux session name when available so reuse-by-label discovery does not break
 * when an agent slot is re-minted with a new agentId.
 */
export function defaultWindowLabelFromIds(
  workspaceSlug: string,
  sessionId: string,
  tmuxSessionName?: string
): string {
  if (tmuxSessionName) return `codorq · ${tmuxSessionName}`
  return `codorq · ${workspaceSlug} · ${sessionId.split('-')[0]}`
}

function defaultWindowLabel(record: SessionControllerRecord): string {
  return defaultWindowLabelFromIds(record.workspaceSlug, record.sessionId, record.tmuxSessionName)
}

/**
 * Detect the terminal host context from the current process environment.
 * Inside a WSL distro, `WSL_DISTRO_NAME` is set by Microsoft's wslg/init layer
 * and identifies the distro the runtime is executing in. Outside WSL we treat
 * the host as local. Callers can always override with an explicit
 * `TerminalHostDescriptor` — this helper is just the default.
 */
export function detectTerminalHostKind(env: NodeJS.ProcessEnv = process.env): {
  kind: TerminalHostKind
  wslDistro?: string
} {
  const wslDistro = env.WSL_DISTRO_NAME?.trim()
  if (wslDistro) return { kind: 'wsl', wslDistro }
  return { kind: 'local' }
}

export interface BuildHostDescriptorInput {
  hostId?: string
  kind?: TerminalHostKind
  wslDistro?: string
  env?: NodeJS.ProcessEnv
}

export function buildTerminalHostDescriptor(input: BuildHostDescriptorInput = {}): TerminalHostDescriptor {
  const detected = detectTerminalHostKind(input.env)
  const kind: TerminalHostKind = input.kind ?? detected.kind
  const wslDistro = kind === 'wsl' ? (input.wslDistro ?? detected.wslDistro) : undefined
  return {
    hostId: input.hostId || hostname(),
    kind,
    ...(kind === 'wsl' && wslDistro ? { wslDistro } : {})
  }
}

export interface PlanAttachByIdsInput {
  workspaceSlug: string
  sessionId: string
  workspaceCwd: string
  preferExisting: boolean
  host?: TerminalHostDescriptor
  windowLabel?: string
  env?: Record<string, string>
}

/**
 * Build a TerminalAttachRequest from raw ids (workspaceSlug, sessionId, cwd)
 * without requiring an in-memory SessionControllerRecord. Used by HTTP/MCP
 * endpoints that have a persisted RuntimeSessionRecord but not a controller
 * registry entry. The tmux session name and window label are derived from the
 * canonical buildTmuxSessionName scheme so they stay aligned with whatever
 * TmuxBackend would create.
 */
export function buildAttachRequestFromIds(input: PlanAttachByIdsInput): TerminalAttachRequest {
  const tmuxSessionName = buildTmuxSessionName(input.workspaceSlug, input.sessionId)
  const host = input.host ?? buildTerminalHostDescriptor()
  return {
    tmuxSessionName,
    host,
    workspaceCwd: input.workspaceCwd,
    windowLabel: input.windowLabel ?? defaultWindowLabelFromIds(input.workspaceSlug, input.sessionId, tmuxSessionName),
    alternateLabels: [input.workspaceSlug],
    preferExisting: input.preferExisting,
    env: input.env
  }
}

export function planSessionAttachFromIds(
  input: PlanAttachByIdsInput,
  provider: TerminalAttachProvider = new WezTermAttachProvider()
): TerminalAttachPlan {
  return provider.planAttach(buildAttachRequestFromIds(input))
}

function assertAttachable(record: SessionControllerRecord): void {
  if (record.state === 'dead' || record.state === 'ending') {
    throw new Error(
      `session-terminal-adapter: session ${record.sessionId} is ${record.state}; cannot build attach request`
    )
  }
  if (record.state === 'starting') {
    throw new Error(
      `session-terminal-adapter: session ${record.sessionId} is still starting; wait for active/detached`
    )
  }
  if (!record.tmuxSessionName) {
    throw new Error(
      `session-terminal-adapter: session ${record.sessionId} has no tmuxSessionName (backend=${record.backend}); only tmux-capable backends can be attached via this adapter`
    )
  }
}

export function buildAttachRequestFromSession(
  record: SessionControllerRecord,
  options: SessionAttachOptions
): TerminalAttachRequest {
  assertAttachable(record)
  return {
    tmuxSessionName: record.tmuxSessionName as string,
    host: options.host,
    workspaceCwd: options.workspaceCwd,
    windowLabel: options.windowLabel ?? defaultWindowLabel(record),
    alternateLabels: [record.workspaceSlug],
    preferExisting: options.preferExisting,
    env: options.env
  }
}

export function planSessionAttach(
  record: SessionControllerRecord,
  options: SessionAttachOptions,
  provider: TerminalAttachProvider = new WezTermAttachProvider()
): TerminalAttachPlan {
  const request = buildAttachRequestFromSession(record, options)
  return provider.planAttach(request)
}
