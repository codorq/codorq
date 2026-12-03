// Liveness for identities that live in a terminal pane.
//
// The heartbeat reaper decides liveness from the session pid and the heartbeat alone, which is
// exactly what an orphaned presence process defeats: it keeps touching the session of an agent
// whose pane is long gone, so the row stays 'active' forever and workspace_bootstrap keeps
// reporting a phantom. Dispatch diagnostics already classify these correctly (dead_pane,
// stale_identity) but only refuse to dispatch; nothing feeds that back into the identity itself.
//
// This module is the decision half of that feedback, kept pure so the SQLite and Postgres reaper
// paths share one rule instead of two SQL dialects drifting apart.

export type TerminalPhantomReason = 'dead-pane' | 'bindings-replaced'

export interface TerminalBindingSnapshot {
  status: string
  tmuxSessionName: string | null
  tmuxWindowIndex: number | null
  tmuxPaneIndex: number | null
  // Stable tmux pane id (%N) when the row recorded one. Rows written before the column existed
  // carry null and can only be located by coordinates.
  tmuxPaneId?: string | null
  // The tmux server (socket path) the pane lives on. A %pane id is local to one server, so a row
  // that recorded its server is located only on that server; legacy rows carry null.
  tmuxSocketPath?: string | null
  updatedAt?: string | Date | null
  // Which agent took the pane, when a successor actually took it. Coordinate-only dedupe
  // (collapseDuplicateLiveTerminalBindingsAsync) also stamps 'replaced' but leaves this null,
  // and such a row names no successor -- see classifyTerminalBackedAgent.
  replacedByAgentId?: string | null
}

export interface TerminalBackedAgentSnapshot {
  id: string
  workspaceId: string
  family: string
  // Every binding row the agent owns, live or not. An agent with no rows at all was never
  // terminal-backed (MCP-only, human, terminalMode none/manual) and is out of scope here.
  bindings: readonly TerminalBindingSnapshot[]
  nonTerminal?: boolean
  registeredAt?: string | Date | null
  // The stable pane id the agent's own runtime session reported, when known. Consulted before an
  // all-replaced identity is declared absent: a positional replacement can stamp 'replaced' on the
  // rows of an agent whose pane is still on screen.
  primaryPaneId?: string | null
}

export interface TerminalPhantomDecision {
  id: string
  workspaceId: string
  family: string
  reason: TerminalPhantomReason
}

export function buildPaneCoordinateKey(
  tmuxSessionName: string,
  tmuxWindowIndex: number | null | undefined,
  tmuxPaneIndex: number
): string {
  const windowIndex = typeof tmuxWindowIndex === 'number' && Number.isFinite(tmuxWindowIndex) ? tmuxWindowIndex : 0
  return `${tmuxSessionName}:${windowIndex}.${tmuxPaneIndex}`
}

export interface PanePresence {
  // Coordinate keys currently reported by tmux, in buildPaneCoordinateKey form.
  coordinateKeys: ReadonlySet<string>
  // The tmux session names those panes belong to. A binding pointing at a session this snapshot
  // does not cover at all (another tmux server, another socket, another host) is unobservable
  // from here, so its pane can be neither confirmed nor denied.
  sessionNames: ReadonlySet<string>
  // `pane_current_command` per coordinate key. Optional: a snapshot taken without it carries no
  // occupancy evidence at all, which must read as "unknown", never as "no agent there".
  currentCommandByKey?: ReadonlyMap<string, string>
  // Stable pane ids currently reported by tmux, and where each of them sits right now. Optional so
  // a snapshot built without ids keeps the coordinate-only behaviour.
  paneIds?: ReadonlySet<string>
  coordinateKeyByPaneId?: ReadonlyMap<string, string>
}

// Where a binding's pane is right now. The stable id wins when both the row and the snapshot know
// it: the coordinates on the row may be stale after a layout change, while the id cannot move.
export function locateBindingCoordinateKey(binding: TerminalBindingSnapshot, presence: PanePresence): string | null {
  if (binding.tmuxPaneId && presence.paneIds) {
    return presence.coordinateKeyByPaneId?.get(binding.tmuxPaneId) ?? null
  }
  if (!binding.tmuxSessionName || typeof binding.tmuxPaneIndex !== 'number') return null
  return buildPaneCoordinateKey(binding.tmuxSessionName, binding.tmuxWindowIndex, binding.tmuxPaneIndex)
}

// Tmux pane_current_command values that indicate the agent CLI has exited and the pane fell back
// to a plain interactive shell. A live Claude/Codex CLI reports its own process (node/claude/codex/
// python), never a bare shell, so a shell command is canonical evidence that no agent occupies the
// pane. Deliberately a blocklist: an allowlist of agent process names silently reclassifies every
// family and wrapper it has not heard of as dead.
export const SHELL_PANE_COMMANDS: ReadonlySet<string> = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh'
])

/** One agent whose bound pane is currently running something other than a bare shell. */
export interface AgentOccupiedPane {
  id: string
  workspaceId: string
  family: string
  /** buildPaneCoordinateKey form, so an operator can address the pane it names. */
  paneKey: string
  currentCommand: string
}

/**
 * Which of these terminal-backed identities have a pane that is running an agent CLI right now.
 *
 * This is the positive counterpart to `decideTerminalPhantoms`, and the evidence it needs is
 * strictly stronger than a binding: the pane must exist in the tmux snapshot AND report a
 * non-shell current command. Keying occupancy on the binding alone is the immortal-agent hazard —
 * a pane outlives the CLI that used to run in it, so a surviving binding proves nothing about
 * whether anyone is home.
 *
 * `replaced` bindings are skipped because a successor took that pane: whatever runs there now
 * belongs to the successor, not to this identity.
 */
export function collectAgentOccupiedPanes(input: {
  agents: readonly TerminalBackedAgentSnapshot[]
  panePresence: () => PanePresence | null
}): AgentOccupiedPane[] {
  const panePresence = memoizePanePresence(input.panePresence)
  const occupied: AgentOccupiedPane[] = []
  for (const agent of input.agents) {
    if (agent.nonTerminal) continue
    const presence = panePresence()
    if (!presence?.currentCommandByKey) continue
    for (const binding of agent.bindings) {
      if (binding.status === 'replaced') continue
      const paneKey = locateBindingCoordinateKey(binding, presence)
      if (!paneKey || !presence.coordinateKeys.has(paneKey)) continue
      const currentCommand = presence.currentCommandByKey.get(paneKey)
      if (!currentCommand || SHELL_PANE_COMMANDS.has(currentCommand)) continue
      occupied.push({ id: agent.id, workspaceId: agent.workspaceId, family: agent.family, paneKey, currentCommand })
      break
    }
  }
  return occupied
}

// Which of these still-'active' identities are terminal phantoms.
//
// `panePresence` is null whenever no trustworthy pane snapshot exists (tmux absent, a failed
// list-panes, or an empty result that cannot be told apart from "tmux is not running here").
// Dead-pane decisions are then skipped entirely rather than guessed at — an unavailable tmux must
// never mass-expire a live fleet. The bindings-replaced rule needs no tmux and always applies.
// `panePresence` is a thunk because taking a snapshot costs a tmux call: identities whose bindings
// are all replaced are decided without one, so a fleet with nothing to locate never shells out.
export function decideTerminalPhantoms(input: {
  agents: readonly TerminalBackedAgentSnapshot[]
  panePresence: () => PanePresence | null
  // A snapshot of one specific tmux server, or null when that server is unreachable or cannot be
  // inspected. Omitted, every binding that recorded a server is unverifiable.
  socketPanePresence?: (socketPath: string) => PanePresence | null
}): TerminalPhantomDecision[] {
  const panePresence = memoizePanePresence(input.panePresence)
  const socketSnapshots = new Map<string, PanePresence | null>()
  const presenceForBinding = (binding: TerminalBindingSnapshot): PanePresence | null => {
    const socketPath = normalizeAgentId(binding.tmuxSocketPath)
    if (!socketPath) return panePresence()
    if (!socketSnapshots.has(socketPath)) socketSnapshots.set(socketPath, input.socketPanePresence?.(socketPath) ?? null)
    return socketSnapshots.get(socketPath) ?? null
  }
  const decisions: TerminalPhantomDecision[] = []
  for (const agent of input.agents) {
    if (agent.nonTerminal) continue
    if (agent.bindings.length === 0) continue
    const reason = classifyTerminalBackedAgent(agent, panePresence, presenceForBinding)
    if (reason) decisions.push({ id: agent.id, workspaceId: agent.workspaceId, family: agent.family, reason })
  }
  return decisions
}

function memoizePanePresence(load: () => PanePresence | null): () => PanePresence | null {
  let loaded = false
  let value: PanePresence | null = null
  return () => {
    if (!loaded) {
      value = load()
      loaded = true
    }
    return value
  }
}

function toEpochMs(value: string | Date | null | undefined): number | null {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

// True when the agent registered no earlier than the newest replaced binding, i.e. the replacement
// belongs to a life the registration already superseded. Missing timestamps answer false, so an
// engine that cannot supply them keeps the old unconditional behaviour.
// A replaced row names a successor only when the column holds a real id. Empty strings and
// whitespace come back from both engines for rows the coordinate dedupe touched, so they are
// normalized to "no successor" rather than trusted as one.
function normalizeAgentId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function registrationOutlivesBindings(agent: TerminalBackedAgentSnapshot): boolean {
  const registeredAt = toEpochMs(agent.registeredAt)
  if (registeredAt === null) return false
  const bindingTimes = agent.bindings.map((binding) => toEpochMs(binding.updatedAt))
  if (bindingTimes.some((ms) => ms === null)) return false
  return bindingTimes.every((ms) => registeredAt >= (ms as number))
}

// A stale or transport_dead binding is recoverable only while its pane exists: recovery happens in
// that pane (b3c72aee), so a lost MCP transport in a live pane is never a phantom. Once the pane is
// confirmed gone on the server it recorded, nothing can recover through it, and keeping the
// identity active is how 346 stayed dispatchable two days after its pane closed (task 9ae1a432).
// Only a row that names both its pane id and its server is decided; anything less, or a server
// that cannot be inspected, is unverifiable and retires nothing.
function recoverableBindingsAllClosed(
  bindings: readonly TerminalBindingSnapshot[],
  presenceForBinding: (binding: TerminalBindingSnapshot) => PanePresence | null
): boolean {
  const recoverable = bindings.filter((binding) => binding.status !== 'replaced')
  return recoverable.length > 0 && recoverable.every((binding) => {
    if (!binding.tmuxPaneId || !normalizeAgentId(binding.tmuxSocketPath)) return false
    const presence = presenceForBinding(binding)
    return Boolean(presence?.paneIds) && !presence!.paneIds!.has(binding.tmuxPaneId)
  })
}

function classifyTerminalBackedAgent(
  agent: TerminalBackedAgentSnapshot,
  loadPanePresence: () => PanePresence | null,
  presenceForBinding: (binding: TerminalBindingSnapshot) => PanePresence | null
): TerminalPhantomReason | null {
  const liveBindings = agent.bindings.filter((binding) => binding.status === 'live')
  if (liveBindings.length === 0) {
    // 'replaced' is the one irreversible status: a successor took the pane, so this row is a
    // leftover regardless of what its heartbeat still claims. 'stale' and 'transport_dead' are
    // recoverable by design — touchLivenessAsync revives a stale binding and session_start repairs
    // both — so an identity holding one is mid-recovery, unless its pane is provably closed.
    if (!agent.bindings.every((binding) => binding.status === 'replaced')) {
      return recoverableBindingsAllClosed(agent.bindings, presenceForBinding) ? 'dead-pane' : null
    }
    // 'replaced' only means a successor took the pane when a successor is actually named.
    // collapseDuplicateLiveTerminalBindingsAsync dedupes purely on tmux coordinates, ignoring
    // agent_id and session_id, and stamps 'replaced' with no replaced_by_agent_id -- so a freshly
    // registered agent whose row simply lost that coordinate race ends up all-'replaced' with
    // nothing superseding it, and expiring it here re-kills it seconds after every register.
    // An unattributable replacement is not evidence of supersession (task 07dd15d8 AC3).
    if (!agent.bindings.some((binding) => normalizeAgentId(binding.replacedByAgentId))) return null
    // A re-registration after the last binding was replaced is a fresh identity that has not been
    // rebound yet, not a leftover: registration and binding materialization are separate steps, so
    // there is a window where the only rows on record are the replaced ones from the previous life.
    // Expiring there re-kills the agent minutes after every restart.
    if (registrationOutlivesBindings(agent)) return null
    // The pane the agent itself reported is still on screen, and no successor took THAT pane: the
    // replacement was positional, stamped on this agent's rows by a claimant of a different pane
    // that had drifted onto the same coordinates. The identity is live with a stale binding, which
    // session_start repairs; it is not a phantom. A successor that took the same stable pane is
    // named on a row carrying that id, and that case still expires.
    if (agent.primaryPaneId) {
      const presence = loadPanePresence()
      const paneAlive = presence?.paneIds?.has(agent.primaryPaneId) === true
      const samePaneTakenOver = agent.bindings.some((binding) =>
        binding.tmuxPaneId === agent.primaryPaneId && normalizeAgentId(binding.replacedByAgentId)
      )
      if (paneAlive && !samePaneTakenOver) return null
    }
    return 'bindings-replaced'
  }
  const addressable = liveBindings.filter(
    (binding) => binding.tmuxSessionName && typeof binding.tmuxPaneIndex === 'number'
  )
  if (addressable.length === 0) return null

  const located = addressable.map((binding) => ({ binding, presence: presenceForBinding(binding) }))
  const locatable = located.filter(
    ({ binding, presence }) => presence?.sessionNames.has(binding.tmuxSessionName as string)
  )
  // A live binding without pane coordinates (wezterm-only, or a partially written row), or one
  // whose tmux session this snapshot does not cover, carries no evidence either way; absence of
  // evidence is not evidence of a dead pane.
  if (locatable.length === 0) return null

  // A binding that recorded its stable pane id is present exactly when tmux still lists that id,
  // wherever the pane sits now. Its old coordinates being occupied by some other pane is not
  // presence, and its pane having moved is not absence.
  const anyPanePresent = locatable.some(({ binding, presence }) => {
    const panePresence = presence as PanePresence
    if (binding.tmuxPaneId && panePresence.paneIds) return panePresence.paneIds.has(binding.tmuxPaneId)
    return panePresence.coordinateKeys.has(
      buildPaneCoordinateKey(binding.tmuxSessionName as string, binding.tmuxWindowIndex, binding.tmuxPaneIndex as number)
    )
  })
  return anyPanePresent ? null : 'dead-pane'
}

// Exit reasons written by the reconciliation above. A heartbeat arriving afterwards must not
// silently flip such a row back to 'active': the orphan presence process that kept the phantom
// alive in the first place is usually still running, so an unguarded touch would undo every
// expiry on the next tick. Re-activation has to come with a live terminal binding again.
export const TERMINAL_PHANTOM_EXIT_REASONS: ReadonlySet<string> = new Set<TerminalPhantomReason>([
  'dead-pane',
  'bindings-replaced'
])

export function isTerminalPhantomExitReason(exitReason: string | null | undefined): boolean {
  return Boolean(exitReason && TERMINAL_PHANTOM_EXIT_REASONS.has(exitReason))
}
