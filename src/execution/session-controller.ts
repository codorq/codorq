import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import type { RuntimeLogger } from '../runtime/logger.js'
import { stripOperatorControlEnv } from '../core/operator-auth.js'

/**
 * Session controller state machine (v0).
 *
 * States:
 *   starting  -- backend.start() is in flight
 *   active    -- backend has a live session and a client is attached (or heartbeat is fresh)
 *   detached  -- backend has a live session but no client is attached / heartbeat silent
 *   ending    -- backend.end() is in flight
 *   dead      -- terminal; record is removed from the registry on transition to dead
 *
 * Valid transitions:
 *   starting -> active | dead
 *   active   -> detached | ending
 *   detached -> active   | ending
 *   ending   -> dead
 *
 * attach_or_rebind contract:
 *   - From active: idempotent no-op; bumps lastVerifiedAt.
 *   - From detached: transitions to active; bumps lastVerifiedAt.
 *   - From starting/ending/dead or unknown sessionId: throws.
 *   - Identity (sessionId, agentId, hostId, backend, tmuxSessionName, createdAt) is
 *     preserved across all attach_or_rebind calls. The controller treats createdAt as
 *     controller-authoritative so that backend adapters cannot drift it by re-minting.
 *
 * Concurrency:
 *   Controller operations are serialized per sessionId so that concurrent
 *   attach/detach/end calls cannot interleave and violate the transition table.
 */
export type SessionControllerState = 'starting' | 'active' | 'detached' | 'ending' | 'dead'

export class SessionControllerError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SessionControllerError'
    this.code = code
  }
}

export class SessionHostMismatchError extends SessionControllerError {
  readonly sessionId: string
  readonly recordHostId: string
  readonly currentHostId: string
  readonly recordWslDistro?: string
  readonly currentWslDistro?: string
  constructor(input: {
    sessionId: string
    recordHostId: string
    currentHostId: string
    recordWslDistro?: string
    currentWslDistro?: string
  }) {
    const distroSuffix =
      input.recordWslDistro || input.currentWslDistro
        ? ` (recordWslDistro=${input.recordWslDistro ?? 'none'}, currentWslDistro=${input.currentWslDistro ?? 'none'})`
        : ''
    super(
      'session_host_mismatch',
      `Session host mismatch: ${input.sessionId} was started on ${input.recordHostId}, current host is ${input.currentHostId}${distroSuffix}`
    )
    this.name = 'SessionHostMismatchError'
    this.sessionId = input.sessionId
    this.recordHostId = input.recordHostId
    this.currentHostId = input.currentHostId
    this.recordWslDistro = input.recordWslDistro
    this.currentWslDistro = input.currentWslDistro
  }
}

export class SessionNotFoundError extends SessionControllerError {
  readonly sessionId: string
  constructor(sessionId: string) {
    super('session_not_found', `Session not found: ${sessionId}`)
    this.name = 'SessionNotFoundError'
    this.sessionId = sessionId
  }
}

export class SessionTerminatedError extends SessionControllerError {
  readonly sessionId: string
  constructor(sessionId: string) {
    super('session_terminated', `Session terminated: ${sessionId}`)
    this.name = 'SessionTerminatedError'
    this.sessionId = sessionId
  }
}

export class SessionNotReadyError extends SessionControllerError {
  readonly sessionId: string
  readonly state: SessionControllerState
  constructor(sessionId: string, state: SessionControllerState, op: string) {
    super('session_not_ready', `Session not ready to ${op}: ${sessionId} (state=${state})`)
    this.name = 'SessionNotReadyError'
    this.sessionId = sessionId
    this.state = state
  }
}

export interface SessionControllerBackendMetadata {
  backend: string
  sessionId: string
  agentId?: string
  hostId?: string
  wslDistro?: string
  tmuxSessionName?: string
  primaryWindowIndex?: number
  primaryPaneId?: string
  createdAt: string
  lastVerifiedAt: string
}

export interface SessionStartInput {
  workspaceId: string
  workspaceSlug: string
  agentId: string
  sessionId: string
  hostId?: string
  wslDistro?: string
  cwd: string
  command: string
  args: string[]
  env: Record<string, string>
}

export interface SessionDetachOptions {
  clientTty?: string
}

export interface SessionControllerBackend {
  readonly name: string
  start(input: SessionStartInput): Promise<SessionControllerBackendMetadata>
  attachOrRebind(sessionId: string, workspaceSlug: string): Promise<SessionControllerBackendMetadata>
  detach(sessionId: string, workspaceSlug: string, options?: SessionDetachOptions): Promise<void>
  end(sessionId: string, workspaceSlug: string): Promise<void>
  verify?(sessionId: string, workspaceSlug: string): Promise<boolean>
}

export interface SessionControllerRecord extends SessionControllerBackendMetadata {
  workspaceId: string
  workspaceSlug: string
  state: SessionControllerState
}

const VALID_TRANSITIONS: Record<SessionControllerState, SessionControllerState[]> = {
  starting: ['active', 'dead'],
  active: ['detached', 'ending'],
  detached: ['active', 'ending'],
  ending: ['dead'],
  dead: []
}

function assertTransition(from: SessionControllerState, to: SessionControllerState, sessionId: string): void {
  if (!VALID_TRANSITIONS[from].includes(to)) {
    throw new SessionControllerError(
      'invalid_transition',
      `Invalid session-controller transition ${from}->${to} for session ${sessionId}`
    )
  }
}

function detectCurrentWslDistro(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const distro = env.WSL_DISTRO_NAME?.trim()
  return distro ? distro : undefined
}

export class SessionController {
  private readonly records = new Map<string, SessionControllerRecord>()
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly backend: SessionControllerBackend) {}

  get backendName(): string {
    return this.backend.name
  }

  get(sessionId: string): SessionControllerRecord | undefined {
    const record = this.records.get(sessionId)
    return record ? { ...record } : undefined
  }

  snapshot(): SessionControllerRecord[] {
    return Array.from(this.records.values()).map((r) => ({ ...r }))
  }

  hydrate(records: SessionControllerRecord[]): void {
    for (const record of records) {
      if (record.state === 'dead') continue
      this.records.set(record.sessionId, { ...record })
    }
  }

  async start(input: SessionStartInput): Promise<SessionControllerRecord> {
    return this.withLock(input.sessionId, async () => {
      const existing = this.records.get(input.sessionId)
      if (existing) {
        throw new SessionControllerError(
          'session_already_tracked',
          `Session already tracked by controller: ${input.sessionId}`
        )
      }
      const placeholder: SessionControllerRecord = {
        backend: this.backend.name,
        sessionId: input.sessionId,
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        workspaceSlug: input.workspaceSlug,
        hostId: input.hostId,
        wslDistro: input.wslDistro,
        state: 'starting',
        createdAt: new Date().toISOString(),
        lastVerifiedAt: new Date().toISOString()
      }
      this.records.set(input.sessionId, placeholder)
      try {
        const meta = await this.backend.start(input)
        assertTransition('starting', 'active', input.sessionId)
        const next: SessionControllerRecord = {
          ...placeholder,
          tmuxSessionName: meta.tmuxSessionName,
          primaryWindowIndex: meta.primaryWindowIndex,
          primaryPaneId: meta.primaryPaneId,
          hostId: placeholder.hostId || meta.hostId,
          wslDistro: placeholder.wslDistro || meta.wslDistro,
          state: 'active',
          lastVerifiedAt: new Date().toISOString()
        }
        this.records.set(input.sessionId, next)
        return { ...next }
      } catch (err) {
        assertTransition('starting', 'dead', input.sessionId)
        this.records.delete(input.sessionId)
        throw err
      }
    })
  }

  async attachOrRebind(sessionId: string, workspaceSlug?: string): Promise<SessionControllerRecord> {
    return this.withLock(sessionId, async () => {
      const record = this.records.get(sessionId)
      if (!record) throw new SessionNotFoundError(sessionId)
      if (record.state === 'dead' || record.state === 'ending') {
        throw new SessionTerminatedError(sessionId)
      }
      if (record.state === 'starting') {
        throw new SessionNotReadyError(sessionId, record.state, 'attach')
      }
      if (record.hostId) {
        const currentHost = hostname()
        const currentWslDistro = detectCurrentWslDistro()
        if (record.hostId !== currentHost || (record.wslDistro ?? undefined) !== (currentWslDistro ?? undefined)) {
          throw new SessionHostMismatchError({
            sessionId,
            recordHostId: record.hostId,
            currentHostId: currentHost,
            recordWslDistro: record.wslDistro,
            currentWslDistro
          })
        }
      }
      const slug = workspaceSlug || record.workspaceSlug
      const meta = await this.backend.attachOrRebind(sessionId, slug)
      if (record.state === 'detached') {
        assertTransition('detached', 'active', sessionId)
      }
      const next: SessionControllerRecord = {
        ...record,
        agentId: meta.agentId || record.agentId,
        tmuxSessionName: meta.tmuxSessionName || record.tmuxSessionName,
        primaryWindowIndex: meta.primaryWindowIndex ?? record.primaryWindowIndex,
        primaryPaneId: meta.primaryPaneId ?? record.primaryPaneId,
        hostId: record.hostId || meta.hostId,
        wslDistro: record.wslDistro || meta.wslDistro,
        state: 'active',
        lastVerifiedAt: new Date().toISOString()
      }
      this.records.set(sessionId, next)
      return { ...next }
    })
  }

  async detach(
    sessionId: string,
    workspaceSlug?: string,
    options: SessionDetachOptions = {}
  ): Promise<SessionControllerRecord> {
    return this.withLock(sessionId, async () => {
      const record = this.records.get(sessionId)
      if (!record) throw new SessionNotFoundError(sessionId)
      if (record.state === 'dead' || record.state === 'ending') {
        throw new SessionTerminatedError(sessionId)
      }
      if (record.state === 'starting') {
        throw new SessionNotReadyError(sessionId, record.state, 'detach')
      }
      const slug = workspaceSlug || record.workspaceSlug
      if (record.state === 'detached') {
        const next = { ...record, lastVerifiedAt: new Date().toISOString() }
        this.records.set(sessionId, next)
        return { ...next }
      }
      await this.backend.detach(sessionId, slug, options)
      assertTransition('active', 'detached', sessionId)
      const next: SessionControllerRecord = {
        ...record,
        state: 'detached',
        lastVerifiedAt: new Date().toISOString()
      }
      this.records.set(sessionId, next)
      return { ...next }
    })
  }

  async end(sessionId: string, workspaceSlug?: string): Promise<void> {
    return this.withLock(sessionId, async () => {
      const record = this.records.get(sessionId)
      if (!record) return
      if (record.state === 'dead') {
        this.records.delete(sessionId)
        return
      }
      const slug = workspaceSlug || record.workspaceSlug
      assertTransition(record.state, 'ending', sessionId)
      this.records.set(sessionId, {
        ...record,
        state: 'ending',
        lastVerifiedAt: new Date().toISOString()
      })
      try {
        await this.backend.end(sessionId, slug)
      } finally {
        assertTransition('ending', 'dead', sessionId)
        this.records.delete(sessionId)
      }
    })
  }

  async verify(sessionId: string, workspaceSlug?: string): Promise<boolean> {
    const record = this.records.get(sessionId)
    if (!record) return false
    if (!this.backend.verify) return record.state === 'active'
    const slug = workspaceSlug || record.workspaceSlug
    const alive = await this.backend.verify(sessionId, slug)
    if (!alive && (record.state === 'active' || record.state === 'detached')) {
      assertTransition(record.state, 'ending', sessionId)
      this.records.set(sessionId, { ...record, state: 'ending', lastVerifiedAt: new Date().toISOString() })
      assertTransition('ending', 'dead', sessionId)
      this.records.delete(sessionId)
    }
    return alive
  }

  reapDeadSessionId(sessionId: string): SessionControllerRecord | undefined {
    const record = this.records.get(sessionId)
    if (!record) return undefined
    this.records.delete(sessionId)
    return { ...record, state: 'dead' }
  }

  private withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) || Promise.resolve()
    const next = previous.then(fn, fn)
    this.locks.set(sessionId, next)
    const cleanup = () => {
      if (this.locks.get(sessionId) === next) this.locks.delete(sessionId)
    }
    next.then(cleanup, cleanup)
    return next
  }
}

export class FakeBackend implements SessionControllerBackend {
  readonly name = 'fake'
  private sessions = new Map<string, SessionControllerBackendMetadata>()

  async start(input: SessionStartInput): Promise<SessionControllerBackendMetadata> {
    const now = new Date().toISOString()
    const meta: SessionControllerBackendMetadata = {
      backend: this.name,
      sessionId: input.sessionId,
      agentId: input.agentId,
      hostId: input.hostId,
      wslDistro: input.wslDistro,
      createdAt: now,
      lastVerifiedAt: now
    }
    this.sessions.set(input.sessionId, meta)
    return meta
  }

  async attachOrRebind(sessionId: string, _workspaceSlug: string): Promise<SessionControllerBackendMetadata> {
    const meta = this.sessions.get(sessionId)
    if (!meta) {
      throw new SessionControllerError('fake_session_not_found', `Fake session not found: ${sessionId}`)
    }
    meta.lastVerifiedAt = new Date().toISOString()
    return meta
  }

  async detach(_sessionId: string, _workspaceSlug: string, _options?: SessionDetachOptions): Promise<void> {
    // No-op for fake
  }

  async end(sessionId: string, _workspaceSlug: string): Promise<void> {
    this.sessions.delete(sessionId)
  }

  async verify(sessionId: string, _workspaceSlug: string): Promise<boolean> {
    return this.sessions.has(sessionId)
  }

  knownSessionIds(): string[] {
    return Array.from(this.sessions.keys())
  }
}

/**
 * Deterministic tmux session name format: `codorq-${workspaceSlug}-${shortSessionId}`.
 * Exported so the terminal-provider layer and web endpoints can derive the same name
 * the TmuxBackend would persist, without instantiating the backend or going through
 * the controller registry. Keep this in sync with TmuxBackend.start/attachOrRebind.
 */
export function buildTmuxSessionName(workspaceSlug: string, sessionId: string): string {
  const shortId = sessionId.split('-')[0] || sessionId
  return `codorq-${workspaceSlug}-${shortId}`
}

const CODORQ_SESSION_NAME_PREFIX = 'codorq-'

const TMUX_ENV_AGENT_ID = 'CODORQ_AGENT_ID'
const TMUX_ENV_WSL_DISTRO = 'CODORQ_WSL_DISTRO'
const TMUX_ENV_HOST_ID = 'CODORQ_HOST_ID'
const TMUX_ENV_SESSION_ID = 'CODORQ_SESSION_ID'
const TMUX_ENV_CONTROLLER_OWNED = 'CODORQ_CONTROLLER_OWNED'

export interface CodorqTmuxSessionEntry {
  tmuxSessionName: string
  sessionId?: string
  controllerOwned: boolean
}

export interface OrphanReapResult {
  killedTmuxSessions: string[]
  missingTmuxForRecord: string[]
}

export class TmuxBackend implements SessionControllerBackend {
  readonly name = 'tmux'

  constructor(private readonly runtimeLogger?: RuntimeLogger) {}

  private getSessionName(workspaceSlug: string, sessionId: string): string {
    return buildTmuxSessionName(workspaceSlug, sessionId)
  }

  private queryPrimary(sessionName: string): { primaryWindowIndex?: number; primaryPaneId?: string } {
    const winResult = spawnSync('tmux', ['list-windows', '-t', sessionName, '-F', '#{window_index}'], {
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (winResult.status !== 0) return {}
    const firstWindow = winResult.stdout?.toString().trim().split('\n')[0]
    if (!firstWindow) return {}
    const primaryWindowIndex = Number.parseInt(firstWindow, 10)
    if (!Number.isFinite(primaryWindowIndex)) return {}
    const paneResult = spawnSync(
      'tmux',
      ['list-panes', '-t', `${sessionName}:${primaryWindowIndex}`, '-F', '#{pane_id}'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    )
    if (paneResult.status !== 0) return { primaryWindowIndex }
    const firstPane = paneResult.stdout?.toString().trim().split('\n')[0]
    return { primaryWindowIndex, primaryPaneId: firstPane || undefined }
  }

  /**
   * Read a session-scoped tmux environment variable. Returns undefined if tmux
   * does not have the variable, or if it was unset (`-VARNAME`).
   */
  private readSessionEnv(sessionName: string, name: string): string | undefined {
    const result = spawnSync('tmux', ['show-environment', '-t', sessionName, name], {
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (result.status !== 0) return undefined
    const line = result.stdout?.toString().trim()
    if (!line) return undefined
    if (line.startsWith('-')) return undefined
    const eq = line.indexOf('=')
    if (eq < 0) return undefined
    const key = line.slice(0, eq)
    if (key !== name) return undefined
    const value = line.slice(eq + 1).trim()
    return value || undefined
  }

  private setSessionEnv(sessionName: string, vars: Record<string, string | undefined>): void {
    for (const [name, value] of Object.entries(vars)) {
      if (value === undefined || value === '') continue
      spawnSync('tmux', ['set-environment', '-t', sessionName, name, value], { stdio: 'ignore' })
    }
  }

  protected killTmuxSession(
    sessionName: string,
    reason: string,
    data: Record<string, unknown> = {}
  ): boolean {
    const result = spawnSync('tmux', ['kill-session', '-t', sessionName], { stdio: 'ignore' })
    const auditData = {
      sessionName,
      reason,
      callerPath: 'src/execution/session-controller.ts',
      ...data
    }
    if (result.status === 0) {
      this.runtimeLogger?.info('session-controller', 'tmux-kill-session', auditData)
      return true
    }
    this.runtimeLogger?.warn('session-controller', 'tmux-kill-session-failed', {
      ...auditData,
      exitStatus: result.status
    })
    return false
  }

  /**
   * Enumerate clients attached to a session, returning their tty paths so
   * detach can target them individually.
   */
  private listAttachedClientTtys(sessionName: string): string[] {
    const result = spawnSync(
      'tmux',
      ['list-clients', '-t', sessionName, '-F', '#{client_tty}'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    )
    if (result.status !== 0) return []
    const lines = result.stdout?.toString().trim().split('\n') ?? []
    return lines.map((l) => l.trim()).filter((l) => l.length > 0)
  }

  async start(input: SessionStartInput): Promise<SessionControllerBackendMetadata> {
    const sessionName = this.getSessionName(input.workspaceSlug, input.sessionId)
    const resolvedHostId = input.hostId ?? hostname()
    const resolvedWslDistro = input.wslDistro ?? detectCurrentWslDistro()

    const check = spawnSync('tmux', ['has-session', '-t', sessionName], { env: stripOperatorControlEnv(process.env), stdio: 'ignore' })
    if (check.status !== 0) {
      const args = ['new-session', '-d', '-s', sessionName, '-c', input.cwd, input.command, ...input.args]
      const result = spawnSync('tmux', args, {
        env: stripOperatorControlEnv({ ...process.env, ...input.env }),
        stdio: ['ignore', 'ignore', 'pipe']
      })
      if (result.status !== 0) {
        const stderr = result.stderr?.toString().trim() || `exit ${result.status ?? 'unknown'}`
        throw new SessionControllerError(
          'tmux_start_failed',
          `Failed to start tmux session ${sessionName}: ${stderr}`
        )
      }
    }

    this.setSessionEnv(sessionName, {
      [TMUX_ENV_SESSION_ID]: input.sessionId,
      [TMUX_ENV_AGENT_ID]: input.agentId,
      [TMUX_ENV_HOST_ID]: resolvedHostId,
      [TMUX_ENV_WSL_DISTRO]: resolvedWslDistro,
      [TMUX_ENV_CONTROLLER_OWNED]: '1'
    })

    const now = new Date().toISOString()
    const primary = this.queryPrimary(sessionName)
    return {
      backend: this.name,
      sessionId: input.sessionId,
      agentId: input.agentId,
      hostId: resolvedHostId,
      wslDistro: resolvedWslDistro,
      tmuxSessionName: sessionName,
      primaryWindowIndex: primary.primaryWindowIndex,
      primaryPaneId: primary.primaryPaneId,
      createdAt: now,
      lastVerifiedAt: now
    }
  }

  async attachOrRebind(sessionId: string, workspaceSlug: string): Promise<SessionControllerBackendMetadata> {
    const sessionName = this.getSessionName(workspaceSlug, sessionId)
    const check = spawnSync('tmux', ['has-session', '-t', sessionName], { stdio: 'ignore' })
    if (check.status !== 0) {
      throw new SessionControllerError(
        'tmux_session_missing',
        `Tmux session not found or unreachable: ${sessionName}`
      )
    }
    const now = new Date().toISOString()
    const primary = this.queryPrimary(sessionName)
    const agentId = this.readSessionEnv(sessionName, TMUX_ENV_AGENT_ID)
    const hostId = this.readSessionEnv(sessionName, TMUX_ENV_HOST_ID) ?? hostname()
    const wslDistro = this.readSessionEnv(sessionName, TMUX_ENV_WSL_DISTRO) ?? detectCurrentWslDistro()

    const currentHost = hostname()
    const currentWsl = detectCurrentWslDistro()
    if (hostId !== currentHost || (wslDistro ?? undefined) !== (currentWsl ?? undefined)) {
      throw new SessionHostMismatchError({
        sessionId,
        recordHostId: hostId,
        currentHostId: currentHost,
        recordWslDistro: wslDistro,
        currentWslDistro: currentWsl
      })
    }

    return {
      backend: this.name,
      sessionId,
      agentId,
      hostId,
      wslDistro,
      tmuxSessionName: sessionName,
      primaryWindowIndex: primary.primaryWindowIndex,
      primaryPaneId: primary.primaryPaneId,
      createdAt: now,
      lastVerifiedAt: now
    }
  }

  /**
   * Targeted detach: query the clients currently attached to this session and
   * detach each one by client_tty. Avoids `detach-client -s <session>` which
   * issues a session-wide detach and also fires for unrelated clients that
   * happen to be focused on the session at that moment.
   *
   * Callers can pin to a specific tty by passing `options.clientTty`. When no
   * tty is given, all clients attached to this session are detached individually
   * by tty so the v0 single-client contract still holds without affecting
   * unrelated tmux sessions.
   */
  async detach(sessionId: string, workspaceSlug: string, options: SessionDetachOptions = {}): Promise<void> {
    const sessionName = this.getSessionName(workspaceSlug, sessionId)
    const targets = options.clientTty ? [options.clientTty] : this.listAttachedClientTtys(sessionName)
    for (const tty of targets) {
      spawnSync('tmux', ['detach-client', '-t', tty], { stdio: 'ignore' })
    }
  }

  async end(sessionId: string, workspaceSlug: string): Promise<void> {
    const sessionName = this.getSessionName(workspaceSlug, sessionId)
    this.killTmuxSession(sessionName, 'controller_end', {
      sessionId,
      workspaceSlug,
      matchedControllerMetadata: true
    })
  }

  async verify(sessionId: string, workspaceSlug: string): Promise<boolean> {
    const sessionName = this.getSessionName(workspaceSlug, sessionId)
    const check = spawnSync('tmux', ['has-session', '-t', sessionName], { stdio: 'ignore' })
    return check.status === 0
  }

  /**
   * Enumerate codorq-prefixed tmux sessions on this host. Each entry pairs a
   * tmux session name with the codorq sessionId stored in its environment (when
   * present). Sessions without a recorded sessionId are still returned so the
   * reaper can decide what to do with them.
   */
  listCodorqSessions(): CodorqTmuxSessionEntry[] {
    const result = spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], {
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (result.status !== 0) return []
    const lines = result.stdout?.toString().trim().split('\n') ?? []
    const out: CodorqTmuxSessionEntry[] = []
    for (const line of lines) {
      const name = line.trim()
      if (!name.startsWith(CODORQ_SESSION_NAME_PREFIX)) continue
      const sessionId = this.readSessionEnv(name, TMUX_ENV_SESSION_ID)
      const controllerOwned = this.readSessionEnv(name, TMUX_ENV_CONTROLLER_OWNED) === '1'
      out.push({ tmuxSessionName: name, sessionId, controllerOwned })
    }
    return out
  }

  /**
   * Reap orphans in both directions:
   *   1. Tmux sessions matching the codorq prefix that carry Codorq controller
   *      ownership metadata and that the controller does not know about get killed.
   *   2. Controller records pointing at a tmux session that no longer exists
   *      are reported back so the caller can transition them to dead and
   *      clean up downstream rows (agent_instances, runtime_sessions).
   * Non-codorq tmux sessions are never touched. Plain operator-created sessions
   * with a codorq-* name but without controller ownership metadata are also never
   * touched; the prefix alone is not proof of ownership.
   *
   * Known records are matched in two ways: by stored CODORQ_SESSION_ID env, and
   * by deterministic tmux session name (`buildTmuxSessionName(slug, id)`). The
   * name fallback preserves legacy sessions created before the env-stamping
   * patch, which would otherwise look orphaned.
   */
  reapOrphans(knownRecords: Iterable<{ sessionId: string; workspaceSlug: string }>): OrphanReapResult {
    const knownIds = new Set<string>()
    const expectedNameToId = new Map<string, string>()
    for (const record of knownRecords) {
      knownIds.add(record.sessionId)
      expectedNameToId.set(buildTmuxSessionName(record.workspaceSlug, record.sessionId), record.sessionId)
    }
    const codorqSessions = this.listCodorqSessions()
    const matchedIds = new Set<string>()
    const killed: string[] = []
    for (const entry of codorqSessions) {
      const envId = entry.sessionId
      const nameMatchId = expectedNameToId.get(entry.tmuxSessionName)
      const matchedId = (envId && knownIds.has(envId)) ? envId : nameMatchId
      if (matchedId) {
        matchedIds.add(matchedId)
        continue
      }
      if (!entry.controllerOwned) continue
      const didKill = this.killTmuxSession(entry.tmuxSessionName, 'reap_orphan', {
        sessionId: envId || null,
        matchedControllerMetadata: true,
        knownRecordMatched: false,
        missingControllerRecord: true
      })
      if (didKill) killed.push(entry.tmuxSessionName)
    }
    const missing: string[] = []
    for (const id of knownIds) {
      if (!matchedIds.has(id)) missing.push(id)
    }
    return { killedTmuxSessions: killed, missingTmuxForRecord: missing }
  }
}
