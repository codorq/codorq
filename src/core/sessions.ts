import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { hostname } from 'node:os'
import { z } from 'zod'
import type { StorageAdapter } from '../db/adapter.js'
import { legacyBindingActors, withLegacyIdentityWrite, withLegacySessionWrite } from './credentials/legacy-context.js'
import type { LiveEventType } from './event-bus.js'
import { parseJsonObject } from './metadata-utils.js'
import { resolveOperatorCallsign } from './callsign.js'
import { relabelPaneTitle, stripCollidingActiveOperatorHintsFromMetadata } from './register-identity-helpers.js'
import { preservePrReviewMetadataSql } from './pr-reviewer-authorization.js'
import { readHostMachineId } from './host-machine-id.js'
import { StoredContextUsageSchema, type StoredContextUsage } from './context-measurement.js'
import { isAgentIdentityLive, isProcessAlive, isSessionOccupantLive } from './agent-liveness.js'
import { selectProviderProcessPid, readProviderProcess } from '../../scripts/lib/provider-process.mjs'
import { listAllPaneSnapshots, defaultPaneProcessLister, type PaneProcessLister, type TmuxRunner } from '../terminal/tmux-orchestrator.js'
import {
  RuntimeSessionHeartbeatInputSchema,
  RuntimeSessionStartInputSchema,
  SessionInputSchema,
  buildSessionControllerMetadata,
  sessionControllerFieldsFromMetadataJson
} from './session-records.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { RuntimeSessionRecord, TerminalBindingRecord } from './terminal-binding-types.js'

// A tmux pane target ('codorq:1.7') and a pane id ('%679') are the two shapes that keep getting
// mistaken for a session id, because both columns are plain strings and nothing ever objected.
// Task 07dd15d8 recorded the result: terminal_bindings.session_id holding 'codorq:1.7' on an
// agent whose binding pointed at a different pane, which then propagated through
// rehydrateRuntimeSessionsFromTerminalBindingsAsync (it copies agent.sessionId into that column
// verbatim). Session ids are opaque handles minted by a transport or a family CLI; a pane
// coordinate is never one, so the two are no longer interchangeable at this boundary.
const PANE_TARGET_SHAPED = /^(%\d+|[^\s:]+:\d+(\.\d+)?)$/

export function isPaneCoordinateShapedSessionId(value: string): boolean {
  return PANE_TARGET_SHAPED.test(value.trim())
}

const SessionIdSchema = z.string().min(1).refine(
  (value) => !isPaneCoordinateShapedSessionId(value),
  { message: 'sessionId must not be a tmux pane target or pane id (for example "codorq:1.7" or "%679")' }
)

export const TerminalBindingCreateInputSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  sessionId: SessionIdSchema.optional(),
  tmuxSessionName: z.string().min(1).optional(),
  tmuxWindowIndex: z.number().int().nonnegative().optional(),
  tmuxPaneIndex: z.number().int().nonnegative().optional(),
  tmuxPaneId: z.string().regex(/^%\d+$/).optional(),
  tmuxSocketPath: z.string().startsWith('/').optional(),
  weztermWindowId: z.string().min(1).optional(),
  paneTitle: z.string().min(1).optional()
}).strict()

export type TerminalBindingCreateInput = z.infer<typeof TerminalBindingCreateInputSchema>

export interface SessionBriefRecord {
  id: string
  agent: string
  updatedAt: string
  projectPath?: string
  title?: string
}

interface SessionBriefRow {
  id: string
  agent: string
  title: string | null
  projectPath: string | null
  updatedAt: string | Date
  metadataJson: string | null
}

interface RuntimeSessionRow {
  id: string
  agent: string
  agentId: string | null
  workspaceId: string | null
  hostId: string | null
  hostMachineId: string | null
  pid: number | null
  processStartTime: string | null
  status: 'active' | 'planned_offline' | 'detached' | 'dead' | null
  startedAt: string | null
  lastHeartbeatAt: string | null
  title: string | null
  projectPath: string | null
  updatedAt: string
  metadataJson: string | null
}

interface TerminalBindingRow {
  id: string
  workspaceId?: string | null
  workspace_id?: string | null
  agentId?: string | null
  agent_id?: string | null
  sessionId?: string | null
  session_id?: string | null
  tmuxSessionName?: string | null
  tmux_session_name?: string | null
  tmuxWindowIndex?: number | null
  tmux_window_index?: number | null
  tmuxPaneIndex?: number | null
  tmux_pane_index?: number | null
  tmuxPaneId?: string | null
  tmux_pane_id?: string | null
  tmuxSocketPath?: string | null
  tmux_socket_path?: string | null
  weztermWindowId?: string | null
  wezterm_window_id?: string | null
  paneTitle?: string | null
  pane_title?: string | null
  lastHeartbeatAt?: string | null
  last_heartbeat_at?: string | null
  status?: 'live' | 'stale' | 'replaced' | 'transport_dead' | string | null
  replacedByAgentId?: string | null
  replaced_by_agent_id?: string | null
  createdAt?: string | null
  created_at?: string | null
  updatedAt?: string | null
  updated_at?: string | null
  contextUsageJson?: string | null
  context_usage_json?: string | null
}

export interface SessionsDeps {
  adapter: StorageAdapter
  namespace: string
  options?: {
    tmuxRunner?: TmuxRunner
    processLister?: PaneProcessLister
    processStartTimeReader?: (pid: number) => string | null
    hostMachineIdReader?: () => string | null
    namePool?: readonly string[]
  }
  getAgentInstanceById(agentId: string): AgentInstanceRecord | null
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  listActiveOperatorLabels?: (workspaceId: string, excludeAgentId: string | null) => string[]
  listActiveOperatorLabelsAsync?: (workspaceId: string, excludeAgentId: string | null) => Promise<string[]>
  logEvent(event: {
    action: string
    entity: string
    entityId?: string
    actorAgent?: string
    actorAgentId?: string
    projectPath?: string
    sessionId?: string
    metadata?: Record<string, unknown>
  }): void
  publishLiveEvent(type: LiveEventType, workspaceId: string, payload: Record<string, unknown>): void
}

function mergeMetadata(
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!base && !extra) return undefined
  const merged = { ...(base || {}), ...(extra || {}) }
  for (const [key, value] of Object.entries(extra || {})) {
    if (value === null || value === undefined) delete merged[key]
  }
  return merged
}

function withNamespace(
  metadata: Record<string, unknown> | undefined,
  namespace: string
): Record<string, unknown> {
  return { ...(metadata || {}), namespace }
}

function namespaceFromMetadataJson(input: string | null, fallback: string): string {
  const metadata = parseJsonObject(input)
  const raw = metadata?.namespace
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  return normalized || fallback
}

export function upsertSession(deps: SessionsDeps, input: unknown): void {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('upsertSession called synchronously on non-sqlite engine. Use upsertSessionAsync instead.')
  }
  const parsed = SessionInputSchema.parse(input)
  const metadata = withNamespace(
    mergeMetadata(parsed.metadata, parsed.sensitivity ? { sensitivity: parsed.sensitivity } : undefined),
    deps.namespace
  )
  const now = new Date().toISOString()
  const createdAt = parsed.createdAt || now
  const updatedAt = parsed.updatedAt || now
  adapter.requireSqlite()
    .prepare(
      `
      INSERT INTO sessions (
        id, agent, project_path, title, created_at, updated_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent = excluded.agent,
        project_path = excluded.project_path,
        title = excluded.title,
        updated_at = excluded.updated_at,
        metadata_json = excluded.metadata_json
      `
    )
    .run(
      parsed.id,
      parsed.agent,
      parsed.projectPath || null,
      parsed.title || null,
      createdAt,
      updatedAt,
      metadata ? JSON.stringify(metadata) : null
    )
  deps.logEvent({
    action: 'write',
    entity: 'session',
    entityId: parsed.id,
    actorAgent: parsed.agent,
    projectPath: parsed.projectPath,
    metadata: { title: parsed.title || null }
  })
}

export async function upsertSessionAsync(deps: SessionsDeps, input: unknown): Promise<void> {
  if (deps.adapter.engine === 'sqlite') {
    upsertSession(deps, input)
    return
  }
  const parsed = SessionInputSchema.parse(input)
  const metadata = withNamespace(
    mergeMetadata(parsed.metadata, parsed.sensitivity ? { sensitivity: parsed.sensitivity } : undefined),
    deps.namespace
  )
  const now = new Date().toISOString()
  const createdAt = parsed.createdAt || now
  const updatedAt = parsed.updatedAt || now
  const pool = deps.adapter.requirePostgres()
  await pool.query(
    `
    INSERT INTO sessions (
      id, agent, project_path, title, created_at, updated_at, metadata_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT(id) DO UPDATE SET
      agent = excluded.agent,
      project_path = excluded.project_path,
      title = excluded.title,
      updated_at = excluded.updated_at,
      metadata_json = excluded.metadata_json
    `,
    [
      parsed.id,
      parsed.agent,
      parsed.projectPath || null,
      parsed.title || null,
      createdAt,
      updatedAt,
      metadata ? JSON.stringify(metadata) : null
    ]
  )
  deps.logEvent({
    action: 'write',
    entity: 'session',
    entityId: parsed.id,
    actorAgent: parsed.agent,
    projectPath: parsed.projectPath,
    metadata: { title: parsed.title || null }
  })
}

export function getSessionById(deps: SessionsDeps, sessionId: string): SessionBriefRecord | null {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('getSessionById called synchronously on Postgres engine. Migrate caller to async.')
  }
  const row = deps.adapter.requireSqlite().prepare(
    `
    SELECT id, agent, title, project_path as projectPath, updated_at as updatedAt, metadata_json as metadataJson
    FROM sessions
    WHERE id = ?
    `
  ).get(sessionId) as SessionBriefRow | undefined
  if (!row) return null
  if (namespaceFromMetadataJson(row.metadataJson, deps.namespace) !== deps.namespace) return null
  return {
    id: row.id,
    agent: row.agent,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
    projectPath: row.projectPath || undefined,
    title: row.title || undefined
  }
}

export async function getSessionByIdAsync(deps: SessionsDeps, sessionId: string): Promise<SessionBriefRecord | null> {
  let row: SessionBriefRow | undefined
  if (deps.adapter.engine === 'sqlite') {
    row = deps.adapter.requireSqlite().prepare(
      `
      SELECT id, agent, title, project_path as projectPath, updated_at as updatedAt, metadata_json as metadataJson
      FROM sessions
      WHERE id = ?
      `
    ).get(sessionId) as SessionBriefRow | undefined
  } else {
    const result = await deps.adapter.requirePostgres().query<SessionBriefRow>(
      `
      SELECT id, agent, title, project_path as "projectPath", updated_at as "updatedAt", metadata_json as "metadataJson"
      FROM sessions
      WHERE id = $1
      `,
      [sessionId]
    )
    row = result.rows[0]
  }
  if (!row) return null
  if (namespaceFromMetadataJson(row.metadataJson, deps.namespace) !== deps.namespace) return null
  return {
    id: row.id,
    agent: row.agent,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : row.updatedAt,
    projectPath: row.projectPath || undefined,
    title: row.title || undefined
  }
}

// A detached row keeps the pid/start evidence of the process it described but no agent link.
// Callers that already proved which agent the reaper detached it from pass detachedFromAgentId.
export function getRuntimeSessionById(deps: SessionsDeps, sessionId: string, detachedFromAgentId?: string): RuntimeSessionRecord | null {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('getRuntimeSessionById called synchronously on Postgres engine. Use getRuntimeSessionByIdAsync instead.')
  }
  const row = deps.adapter.requireSqlite().prepare(
    `
    SELECT
      id,
      agent,
      agent_id as agentId,
      workspace_id as workspaceId,
      host_id as hostId,
      host_machine_id as hostMachineId,
      pid,
      process_start_time as processStartTime,
      status,
      started_at as startedAt,
      last_heartbeat_at as lastHeartbeatAt,
      title,
      project_path as projectPath,
      updated_at as updatedAt,
      metadata_json as metadataJson
    FROM sessions
    WHERE id = ?
    `
  ).get(sessionId) as RuntimeSessionRow | undefined
  if (!row) return null
  if (namespaceFromMetadataJson(row.metadataJson, deps.namespace) !== deps.namespace) return null
  const agentId = row.agentId || (row.status === 'detached' ? detachedFromAgentId : undefined)
  if (!agentId || !row.workspaceId || !row.hostId || !row.startedAt || !row.lastHeartbeatAt || !row.status) return null
  return {
    sessionId: row.id,
    agentId,
    workspaceId: row.workspaceId,
    hostId: row.hostId,
    hostMachineId: row.hostMachineId || undefined,
    pid: row.pid || undefined,
    processStartTime: row.processStartTime || undefined,
    status: row.status,
    startedAt: row.startedAt,
    lastHeartbeatAt: row.lastHeartbeatAt,
    updatedAt: row.updatedAt,
    projectPath: row.projectPath || undefined,
    title: row.title || undefined,
    ...sessionControllerFieldsFromMetadataJson(row.metadataJson)
  }
}

export async function getRuntimeSessionByIdAsync(deps: SessionsDeps, sessionId: string, detachedFromAgentId?: string): Promise<RuntimeSessionRecord | null> {
  if (deps.adapter.engine === 'sqlite') return getRuntimeSessionById(deps, sessionId, detachedFromAgentId)
  const result = await deps.adapter.requirePostgres().query<RuntimeSessionRow>(
    `
    SELECT
      id,
      agent,
      agent_id as "agentId",
      workspace_id as "workspaceId",
      host_id as "hostId",
      host_machine_id as "hostMachineId",
      pid,
      to_char(process_start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "processStartTime",
      status,
      to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "startedAt",
      to_char(last_heartbeat_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "lastHeartbeatAt",
      title,
      project_path as "projectPath",
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
      metadata_json as "metadataJson"
    FROM sessions
    WHERE id = $1
    `,
    [sessionId]
  )
  const row = result.rows[0]
  if (!row) return null
  if (namespaceFromMetadataJson(row.metadataJson, deps.namespace) !== deps.namespace) return null
  const agentId = row.agentId || (row.status === 'detached' ? detachedFromAgentId : undefined)
  if (!agentId || !row.workspaceId || !row.hostId || !row.startedAt || !row.lastHeartbeatAt || !row.status) return null
  return {
    sessionId: row.id,
    agentId,
    workspaceId: row.workspaceId,
    hostId: row.hostId,
    hostMachineId: row.hostMachineId || undefined,
    pid: row.pid || undefined,
    processStartTime: row.processStartTime || undefined,
    status: row.status,
    startedAt: row.startedAt,
    lastHeartbeatAt: row.lastHeartbeatAt,
    updatedAt: row.updatedAt,
    projectPath: row.projectPath || undefined,
    title: row.title || undefined,
    ...sessionControllerFieldsFromMetadataJson(row.metadataJson)
  }
}

export interface RuntimeSessionIdentityEvidence {
  sessionId: string
  agentId: string | null
  workspaceId: string | null
  hostId: string | null
  hostMachineId: string | null
  pid: number | null
  processStartTime: string | null
  status: string | null
}

// Identity recovery needs to distinguish a genuinely host-less canonical row from a missing,
// cross-namespace, or otherwise malformed session. The ordinary runtime-session reader
// intentionally hides incomplete rows, so expose only the provenance fields needed for this
// fail-closed check.
export async function getRuntimeSessionIdentityEvidenceAsync(
  deps: SessionsDeps,
  sessionId: string
): Promise<RuntimeSessionIdentityEvidence | null> {
  let row: RuntimeSessionRow | undefined
  if (deps.adapter.engine === 'sqlite') {
    row = deps.adapter.requireSqlite().prepare(`
      SELECT id, agent_id as agentId, workspace_id as workspaceId, host_id as hostId,
        host_machine_id as hostMachineId, pid,
        process_start_time as processStartTime, status, metadata_json as metadataJson
      FROM sessions WHERE id = ?
    `).get(sessionId) as RuntimeSessionRow | undefined
  } else {
    const result = await deps.adapter.requirePostgres().query<RuntimeSessionRow>(`
      SELECT id, agent_id as "agentId", workspace_id as "workspaceId", host_id as "hostId",
        host_machine_id as "hostMachineId", pid,
        to_char(process_start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "processStartTime",
        status, metadata_json as "metadataJson"
      FROM sessions WHERE id = $1
    `, [sessionId])
    row = result.rows[0]
  }
  if (!row || namespaceFromMetadataJson(row.metadataJson, deps.namespace) !== deps.namespace) return null
  const rawProcessStartTime: unknown = row.processStartTime
  const processStartTime = rawProcessStartTime instanceof Date
    ? rawProcessStartTime.toISOString()
    : typeof rawProcessStartTime === 'string' ? rawProcessStartTime : null
  return {
    sessionId: row.id,
    agentId: row.agentId,
    workspaceId: row.workspaceId,
    hostId: row.hostId,
    hostMachineId: row.hostMachineId,
    pid: row.pid,
    processStartTime,
    status: row.status
  }
}

// The MCP transport session id (Mcp-Session-Id header) is not a runtime session id, and the
// in-process transport->runtime map is rebuilt per transport connection and lost on every
// runtime restart. Persisting the binding on the runtime session row keeps a reconnecting
// client resolvable — Claude Code re-sends the same transport id after a restart, which is
// why the HTTP layer has to restore unknown session ids at all (task 7d7a55e6).
export async function bindMcpTransportSessionAsync(
  deps: SessionsDeps,
  input: { transportSessionId: string; runtimeSessionId: string }
): Promise<void> {
  const transportSessionId = input.transportSessionId.trim()
  const runtimeSessionId = input.runtimeSessionId.trim()
  if (!transportSessionId || !runtimeSessionId) return
  if (deps.adapter.engine === 'sqlite') {
    const sqlite = deps.adapter.requireSqlite()
    sqlite.prepare('UPDATE sessions SET mcp_transport_session_id = NULL WHERE mcp_transport_session_id = ? AND id <> ?')
      .run(transportSessionId, runtimeSessionId)
    sqlite.prepare('UPDATE sessions SET mcp_transport_session_id = ? WHERE id = ?')
      .run(transportSessionId, runtimeSessionId)
    return
  }
  const pool = deps.adapter.requirePostgres()
  // Under a legacy coexistence request the binding is fenced for every actor of the runtime
  // session and of the transport's previous session; outside one it runs unchanged.
  await withLegacySessionWrite(deps.adapter, [runtimeSessionId], async () => {
    await pool.query('UPDATE sessions SET mcp_transport_session_id = NULL WHERE mcp_transport_session_id = $1 AND id <> $2', [
      transportSessionId,
      runtimeSessionId
    ])
    await pool.query('UPDATE sessions SET mcp_transport_session_id = $1 WHERE id = $2', [transportSessionId, runtimeSessionId])
  }, transportSessionId)
}

export async function getRuntimeSessionByMcpTransportIdAsync(
  deps: SessionsDeps,
  transportSessionId: string
): Promise<RuntimeSessionRecord | null> {
  const transport = transportSessionId.trim()
  if (!transport) return null
  let sessionId: string | undefined
  if (deps.adapter.engine === 'sqlite') {
    const row = deps.adapter.requireSqlite().prepare(
      'SELECT id FROM sessions WHERE mcp_transport_session_id = ? ORDER BY last_heartbeat_at DESC LIMIT 1'
    ).get(transport) as { id: string } | undefined
    sessionId = row?.id
  } else {
    const result = await deps.adapter.requirePostgres().query<{ id: string }>(
      'SELECT id FROM sessions WHERE mcp_transport_session_id = $1 ORDER BY last_heartbeat_at DESC LIMIT 1',
      [transport]
    )
    sessionId = result.rows[0]?.id
  }
  if (!sessionId) return null
  return getRuntimeSessionByIdAsync(deps, sessionId)
}

export async function getMcpTransportSessionIdForRuntimeSessionAsync(
  deps: SessionsDeps,
  runtimeSessionId: string
): Promise<string | null> {
  const runtime = runtimeSessionId.trim()
  if (!runtime) return null
  if (deps.adapter.engine === 'sqlite') {
    const row = deps.adapter.requireSqlite().prepare(
      'SELECT mcp_transport_session_id as transportSessionId FROM sessions WHERE id = ?'
    ).get(runtime) as { transportSessionId: string | null } | undefined
    return row?.transportSessionId?.trim() || null
  }
  const result = await deps.adapter.requirePostgres().query<{ transportSessionId: string | null }>(
    'SELECT mcp_transport_session_id as "transportSessionId" FROM sessions WHERE id = $1',
    [runtime]
  )
  return result.rows[0]?.transportSessionId?.trim() || null
}

const LIVE_AGENT_REBIND_TTL_MS = 10 * 60 * 1000

export function selectPaneProcessPid(
  panePid: number,
  _suppliedPid: number | undefined,
  processes: Array<{ pid: number; ppid: number; command: string }>,
  expected: { family: string; nativeSessionId?: string }
): number | undefined {
  return selectProviderProcessPid(panePid, processes, expected)
}

export function validatePaneProcess(deps: SessionsDeps, parsed: { primaryPaneId?: string; pid?: number; processStartTime?: string; tmuxSessionName?: string; primaryWindowIndex?: number; providerProcessSessionId?: string }, expected: { family: string; nativeSessionId?: string; incumbent?: RuntimeSessionRecord | null; callerRunsInsideProcess?: (pid: number) => boolean }): void {
  if (!parsed.primaryPaneId) return
  const pane = listAllPaneSnapshots(deps.options?.tmuxRunner).find((entry) => entry.paneId === parsed.primaryPaneId)
  if (!pane?.pid || pane.dead) throw new Error('Provider process provenance unavailable for pane; nothing was rebound.')
  const processes = [...(deps.options?.processLister ?? defaultPaneProcessLister)(pane.pid)]
  let pid = selectPaneProcessPid(pane.pid, parsed.pid, processes, expected)
  let processAliasUsed = false
  const retainedProcessSession = expected.incumbent?.providerProcessSessionId || expected.incumbent?.nativeSessionId
  if (!pid && retainedProcessSession) {
    pid = selectPaneProcessPid(pane.pid, parsed.pid, processes, { family: expected.family, nativeSessionId: retainedProcessSession })
    processAliasUsed = Boolean(pid)
  }
  // Claude /clear starts a new conversation in the same process, whose argv still names the
  // conversation it was launched or resumed with. Only a caller running inside that exact pane
  // owner may bind its new conversation to it; the old argv id is kept as provider evidence.
  if (!pid && expected.callerRunsInsideProcess && expected.family === 'claude') {
    const owner = selectPaneProcessPid(pane.pid, parsed.pid, processes, { family: expected.family })
    if (owner && expected.callerRunsInsideProcess(owner)) pid = owner
  }
  if (!pid || !isProcessAlive(pid)) throw new Error('Provider family/session process provenance does not match the pane; nothing was rebound.')
  const started = deps.options?.processStartTimeReader
    ? deps.options.processStartTimeReader(pid)
    : execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000 }).trim()
  const processStartMs = started ? Date.parse(started) : NaN
  if (!Number.isFinite(processStartMs)) throw new Error(`Unable to verify process start time for PID ${pid}`)
  if (processAliasUsed && (expected.incumbent?.pid !== pid || expected.incumbent?.processStartTime !== new Date(processStartMs).toISOString())) {
    throw new Error('Provider process session alias belongs to a different process lifetime; nothing was rebound.')
  }
  parsed.providerProcessSessionId = readProviderProcess(processes.find(row => row.pid === pid)!.command)?.nativeSessionId || undefined
  parsed.pid = pid
  parsed.processStartTime = new Date(processStartMs).toISOString()
  parsed.tmuxSessionName = pane.sessionName
  parsed.primaryWindowIndex = pane.windowIndex
}

// A retained binding is evidence that the session is terminal-backed, even when older
// session metadata omitted primaryPaneId. Never launder it into an unchecked headless start.
function boundProcessPane(primaryPaneId: string | undefined, binding: { paneId: string | null; sessionName: string | null } | undefined): string | undefined {
  if (primaryPaneId) return primaryPaneId
  if (binding?.paneId) return binding.paneId
  if (binding?.sessionName) throw new Error('Provider process pane is unverified; recover with own-pane identity proof.')
  return undefined
}

export function runtimeProcessPane(deps: SessionsDeps, session: { agentId: string; workspaceId: string; primaryPaneId?: string }): string | undefined {
  if (session.primaryPaneId) return session.primaryPaneId
  const binding = deps.adapter.requireSqlite().prepare('SELECT tmux_pane_id AS paneId, tmux_session_name AS sessionName FROM terminal_bindings WHERE agent_id = ? AND workspace_id = ? AND status <> ? ORDER BY updated_at DESC LIMIT 1')
    .get(session.agentId, session.workspaceId, 'replaced') as { paneId: string | null; sessionName: string | null } | undefined
  return boundProcessPane(session.primaryPaneId, binding)
}

export async function runtimeProcessPaneAsync(deps: SessionsDeps, session: { agentId: string; workspaceId: string; primaryPaneId?: string }): Promise<string | undefined> {
  if (deps.adapter.engine === 'sqlite') return runtimeProcessPane(deps, session)
  if (session.primaryPaneId) return session.primaryPaneId
  const result = await deps.adapter.requirePostgres().query<{ paneId: string | null; sessionName: string | null }>(
    'SELECT tmux_pane_id AS "paneId", tmux_session_name AS "sessionName" FROM terminal_bindings WHERE agent_id = $1 AND workspace_id = $2 AND status <> $3 ORDER BY updated_at DESC LIMIT 1',
    [session.agentId, session.workspaceId, 'replaced'])
  return boundProcessPane(session.primaryPaneId, result.rows[0])
}

interface PaneCoordinates {
  tmuxSessionName: string
  tmuxWindowIndex: number | null
  tmuxPaneIndex: number
}

// terminal_bindings stores pane coordinates, not the `%N` pane id the caller reports, so a raw
// `%N` has to go through the live pane list before it can be compared to anything. Matching on
// tmux_pane_index alone would be worse than not matching at all: pane index 1 exists in every
// tmux session, so it would hand out cross-session rebinds.
function resolvePaneCoordinates(deps: SessionsDeps, primaryPaneId: string): PaneCoordinates | null {
  try {
    const match = listAllPaneSnapshots(deps.options?.tmuxRunner).find((pane) => pane.paneId === primaryPaneId)
    if (!match || typeof match.paneIndex !== 'number') return null
    return {
      tmuxSessionName: match.sessionName,
      tmuxWindowIndex: match.windowIndex ?? null,
      tmuxPaneIndex: match.paneIndex
    }
  } catch {
    return null
  }
}

interface PaneOwnerRow {
  agentId: string
  sessionStatus: string | null
  metadataJson: string | null
  bindingStatus: string | null
  tmuxSessionName: string | null
  tmuxWindowIndex: number | null
  tmuxPaneIndex: number | null
  tmuxPaneId: string | null
}

const PANE_OWNER_QUERY = `
  SELECT ai.id AS "agentId", s.status AS "sessionStatus", s.metadata_json AS "metadataJson",
    tb.status AS "bindingStatus", tb.tmux_session_name AS "tmuxSessionName",
    tb.tmux_window_index AS "tmuxWindowIndex", tb.tmux_pane_index AS "tmuxPaneIndex", tb.tmux_pane_id AS "tmuxPaneId"
  FROM agent_instances ai
  LEFT JOIN sessions s ON s.id = ai.session_id
  LEFT JOIN terminal_bindings tb ON tb.agent_id = ai.id
  WHERE ai.status IN ('active', 'idle')`

function assertPaneOwner(deps: SessionsDeps, parsed: { primaryPaneId?: string; agentId: string }, rows: PaneOwnerRow[]): void {
  if (!parsed.primaryPaneId) return
  const coords = resolvePaneCoordinates(deps, parsed.primaryPaneId)
  const occupant = rows.find((row) => row.agentId !== parsed.agentId && (
    (row.sessionStatus === 'active' && parseJsonObject(row.metadataJson)?.primaryPaneId === parsed.primaryPaneId) ||
    (row.bindingStatus === 'live' && (row.tmuxPaneId
      ? row.tmuxPaneId === parsed.primaryPaneId
      : coords && row.tmuxSessionName === coords.tmuxSessionName &&
        row.tmuxWindowIndex === coords.tmuxWindowIndex && row.tmuxPaneIndex === coords.tmuxPaneIndex))
  ))
  if (occupant) throw new Error(`Pane ${parsed.primaryPaneId} is already bound to ${occupant.agentId}. Recover that identity or explicitly retire its session before replacement.`)
}

// Recorded stable pane IDs take precedence over coordinates reused after layout changes.
// Legacy rows without a stable ID retain the positional fallback.
function agentHoldsPaneSqlite(deps: SessionsDeps, agentId: string, coords: PaneCoordinates, primaryPaneId: string): boolean {
  const row = deps.adapter.requireSqlite().prepare(
    `
    SELECT 1 FROM terminal_bindings
    WHERE agent_id = ?
      AND tmux_session_name = ?
      AND ((tmux_window_index IS NULL AND ? IS NULL) OR tmux_window_index = ?)
      AND tmux_pane_index = ?
      AND (tmux_pane_id IS NULL OR tmux_pane_id = ?)
      AND status = 'live'
    LIMIT 1
    `
  ).get(agentId, coords.tmuxSessionName, coords.tmuxWindowIndex, coords.tmuxWindowIndex, coords.tmuxPaneIndex, primaryPaneId)
  return Boolean(row)
}

async function agentHoldsPanePostgres(deps: SessionsDeps, agentId: string, coords: PaneCoordinates, primaryPaneId: string): Promise<boolean> {
  const res = await deps.adapter.requirePostgres().query(
    `
    SELECT 1 FROM terminal_bindings
    WHERE agent_id = $1
      AND tmux_session_name = $2
      AND tmux_window_index IS NOT DISTINCT FROM $3
      AND tmux_pane_index = $4
      AND (tmux_pane_id IS NULL OR tmux_pane_id = $5)
      AND status = 'live'
    LIMIT 1
    `,
    [agentId, coords.tmuxSessionName, coords.tmuxWindowIndex, coords.tmuxPaneIndex, primaryPaneId]
  )
  return res.rows.length > 0
}

function samePaneReclaimFromSessionRecord(
  parsed: { primaryPaneId?: string },
  existingBound: RuntimeSessionRecord
): boolean | null {
  if (!parsed.primaryPaneId) return false
  if (existingBound.primaryPaneId) return parsed.primaryPaneId === existingBound.primaryPaneId
  return null
}

function isSamePaneReclaimSqlite(
  deps: SessionsDeps,
  parsed: { agentId: string; primaryPaneId?: string },
  existingBound: RuntimeSessionRecord
): boolean {
  const direct = samePaneReclaimFromSessionRecord(parsed, existingBound)
  if (direct !== null) return direct
  const coords = resolvePaneCoordinates(deps, parsed.primaryPaneId!)
  if (!coords) return false
  return agentHoldsPaneSqlite(deps, parsed.agentId, coords, parsed.primaryPaneId!)
}

async function isSamePaneReclaimAsync(
  deps: SessionsDeps,
  parsed: { agentId: string; primaryPaneId?: string },
  existingBound: RuntimeSessionRecord
): Promise<boolean> {
  const direct = samePaneReclaimFromSessionRecord(parsed, existingBound)
  if (direct !== null) return direct
  const coords = resolvePaneCoordinates(deps, parsed.primaryPaneId!)
  if (!coords) return false
  return agentHoldsPanePostgres(deps, parsed.agentId, coords, parsed.primaryPaneId!)
}

function assertLiveAgentRebindAllowed(
  parsed: { agentId: string; primaryPaneId?: string; metadata?: Record<string, unknown> },
  agent: AgentInstanceRecord,
  existingBound: RuntimeSessionRecord | null,
  sessionId: string,
  samePaneReclaim: boolean,
  allowVerifiedPaneMove = false
): void {
  if (!existingBound) return
  // The identity, not just the session: an expired agent row is not live however fresh its
  // session's heartbeat looks. Judging only the session is what deadlocked re-registration —
  // workspace_my_work answered `agent_not_active` and told the pane to re-register, while this
  // guard read the same identity as live and refused exactly that.
  if (!isAgentIdentityLive({
    agentStatus: agent.status,
    sessionStatus: existingBound.status,
    sessionUpdatedAt: existingBound.lastHeartbeatAt,
    ttlMs: LIVE_AGENT_REBIND_TTL_MS
  })) return
  if (samePaneReclaim) return
  // This is an internal capability, never a request field. MemoryService sets it only after a
  // single-use identity proof has been minted inside the destination pane and, under the pane
  // identity lock, the recorded source pane is still provably absent and the destination has no
  // other live owner. Keeping the bypass below the parsed input prevents an agent from asserting
  // the exception itself.
  if (allowVerifiedPaneMove && existingBound.sessionId === sessionId && parsed.primaryPaneId) return
  if (existingBound.sessionId === sessionId && (!parsed.primaryPaneId || !existingBound.primaryPaneId)) return
  // operatorApprovedRotation deliberately does NOT appear here any more. It used to skip this
  // guard outright, so one caller-supplied flag took a live identity with the old session still
  // running and still holding its terminal binding. The rotation now runs as an ordered takeover
  // in the service (performOperatorTakeoverAsync) which stops the old ownership and releases the
  // binding FIRST; this guard is what then verifies the result. Permission is earned by the state
  // the takeover leaves behind, never asserted by an argument (task b629f49a).
  throw new Error(
    `Agent ${parsed.agentId} is already live on session ${existingBound.sessionId}` +
    (existingBound.primaryPaneId ? ` (pane ${existingBound.primaryPaneId})` : '') +
    `. Rebinding a live agent identity from a different pane/session is rejected. ` +
    `Return to its bound pane, or wait for the live session to go stale, ` +
    `or request an operator-approved takeover with metadata.operatorApprovedRotation=true, which stops ` +
    `the old session and releases its binding before this pane may bind.`
  )
}

function buildReactivatedAgentMetadata(input: {
  agent: AgentInstanceRecord
  hostId: string
  pid: number | null
  namespace: string
  activeOtherOperatorLabels?: string[]
  namePool?: readonly string[]
}): { metadata: Record<string, unknown>; relabeledFrom?: string; relabeledTo?: string } {
  const baseMetadata: Record<string, unknown> = {
    ...(input.agent.metadata || {}),
    sessionHostId: input.hostId,
    sessionPid: input.pid,
    namespace: input.namespace
  }
  const returningFromInactive = input.agent.status !== 'active' && input.agent.status !== 'idle'
  if (!returningFromInactive || !input.activeOtherOperatorLabels || input.activeOtherOperatorLabels.length === 0) {
    return { metadata: baseMetadata }
  }
  const candidateMetadata: Record<string, unknown> = { ...baseMetadata }
  const currentCallsign = input.agent.operatorLabel || resolveOperatorCallsign({
    family: input.agent.family,
    workspaceId: input.agent.workspaceId,
    logicalName: input.agent.logicalName,
    metadata: candidateMetadata
  })
  if (!candidateMetadata.operatorCallsign && !candidateMetadata.operatorLabel && currentCallsign) {
    candidateMetadata.operatorCallsign = currentCallsign
  }
  stripCollidingActiveOperatorHintsFromMetadata(candidateMetadata, input.activeOtherOperatorLabels)
  const resolvedCallsign = resolveOperatorCallsign({
    family: input.agent.family,
    workspaceId: input.agent.workspaceId,
    logicalName: input.agent.logicalName,
    metadata: candidateMetadata,
    activeOperatorLabels: input.activeOtherOperatorLabels,
    namePool: input.namePool,
    preserveExplicit: true
  })
  if (resolvedCallsign === currentCallsign) {
    return { metadata: baseMetadata }
  }
  baseMetadata.operatorLabel = resolvedCallsign
  baseMetadata.operatorCallsign = resolvedCallsign
  baseMetadata.operatorCallsignLiteral = true
  if (baseMetadata.displayName === currentCallsign) {
    baseMetadata.displayName = resolvedCallsign
  }
  return {
    metadata: baseMetadata,
    relabeledFrom: currentCallsign,
    relabeledTo: resolvedCallsign
  }
}

export function startRuntimeSession(
  deps: SessionsDeps,
  input: unknown,
  options: { allowVerifiedPaneMove?: boolean; callerRunsInsideProcess?: (pid: number) => boolean } = {}
): RuntimeSessionRecord {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('startRuntimeSession called synchronously on Postgres engine. Use startRuntimeSessionAsync instead.')
  }
  const parsed = RuntimeSessionStartInputSchema.parse(input)
  // Keep caller evidence separate from the incumbent pane inherited for process validation.
  // Normalization must not turn omission into authority to reclaim a live identity.
  const callerPaneEvidence = { agentId: parsed.agentId, primaryPaneId: parsed.primaryPaneId }
  if (parsed.primaryPaneId) assertPaneOwner(deps, parsed, deps.adapter.requireSqlite().prepare(PANE_OWNER_QUERY).all() as PaneOwnerRow[])
  const agent = deps.getAgentInstanceById(parsed.agentId)
  if (!agent) throw new Error(`Agent instance not found: ${parsed.agentId}`)
  if (agent.workspaceId !== parsed.workspaceId) throw new Error(`Agent workspace mismatch: ${parsed.agentId}`)

  const existingBound = agent.sessionId ? getRuntimeSessionById(deps, agent.sessionId) : null
  const processPane = runtimeProcessPane(deps, { ...parsed, primaryPaneId: parsed.primaryPaneId || existingBound?.primaryPaneId })
  const processInput = { primaryPaneId: processPane, pid: parsed.pid, processStartTime: parsed.processStartTime, tmuxSessionName: parsed.tmuxSessionName, primaryWindowIndex: parsed.primaryWindowIndex, providerProcessSessionId: undefined as string | undefined }
  validatePaneProcess(deps, processInput, { family: agent.family, nativeSessionId: parsed.nativeSessionId || existingBound?.nativeSessionId, incumbent: existingBound, callerRunsInsideProcess: options.callerRunsInsideProcess })
  parsed.nativeSessionId = parsed.nativeSessionId || existingBound?.nativeSessionId || processInput.providerProcessSessionId
  parsed.primaryPaneId = processInput.primaryPaneId
  parsed.pid = processInput.pid
  parsed.processStartTime = processInput.processStartTime
  parsed.tmuxSessionName = processInput.tmuxSessionName
  parsed.primaryWindowIndex = processInput.primaryWindowIndex
  const sessionId = parsed.sessionId || existingBound?.sessionId || randomUUID()
  const now = new Date().toISOString()
  const hostId = parsed.hostId || hostname()
  // Stamped by this runtime, never taken from the caller: it names the machine that ran the start.
  const hostMachineId = (deps.options?.hostMachineIdReader ?? readHostMachineId)()
  const existingSession = getRuntimeSessionById(deps, sessionId)

  if (existingSession && existingSession.agentId && existingSession.agentId !== parsed.agentId) {
    if (isSessionOccupantLive(deps.getAgentInstanceById(existingSession.agentId), existingSession)) {
      throw new Error(`Session already bound to another agent: ${sessionId}`)
    }
  }
  if (existingSession && existingSession.workspaceId !== parsed.workspaceId) {
    throw new Error(`Session already bound to another workspace: ${sessionId}`)
  }
  assertLiveAgentRebindAllowed(
    callerPaneEvidence,
    agent,
    existingBound,
    sessionId,
    existingBound ? isSamePaneReclaimSqlite(deps, callerPaneEvidence, existingBound) : false,
    options.allowVerifiedPaneMove === true
  )

  const currentMemorySession = getSessionById(deps, sessionId)
  const activeOtherOperatorLabels = (agent.status !== 'active' && agent.status !== 'idle' && deps.listActiveOperatorLabels)
    ? deps.listActiveOperatorLabels(parsed.workspaceId, parsed.agentId)
    : undefined
  const reactivation = buildReactivatedAgentMetadata({
    agent,
    hostId,
    pid: parsed.pid || existingSession?.pid || null,
    namespace: deps.namespace,
    activeOtherOperatorLabels,
    namePool: deps.options?.namePool
  })
  const metadata = withNamespace(
    mergeMetadata(parsed.metadata, {
      runtimeSession: true,
      workspaceId: parsed.workspaceId,
      agentId: parsed.agentId,
      ...buildSessionControllerMetadata(parsed, existingSession),
      // Runtime-derived only: callers cannot supply a historical alias to bypass process checks.
      providerProcessSessionId: processInput.providerProcessSessionId ?? null
    }),
    deps.namespace
  )

  deps.adapter.requireSqlite().prepare(
    `
    INSERT INTO sessions (
      id, agent, agent_id, workspace_id, host_id, host_machine_id, pid, process_start_time, status, started_at, last_heartbeat_at,
      project_path, title, created_at, updated_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      agent = excluded.agent,
      agent_id = excluded.agent_id,
      workspace_id = excluded.workspace_id,
      host_id = excluded.host_id,
      host_machine_id = excluded.host_machine_id,
      pid = COALESCE(excluded.pid, sessions.pid),
      process_start_time = COALESCE(excluded.process_start_time, sessions.process_start_time),
      status = 'active',
      started_at = CASE
        WHEN excluded.pid IS NOT NULL AND excluded.pid IS NOT sessions.pid THEN excluded.started_at
        ELSE COALESCE(sessions.started_at, excluded.started_at)
      END,
      last_heartbeat_at = excluded.last_heartbeat_at,
      project_path = excluded.project_path,
      title = excluded.title,
      updated_at = excluded.updated_at,
      metadata_json = excluded.metadata_json
    `
  ).run(
    sessionId,
    agent.family,
    parsed.agentId,
    parsed.workspaceId,
    hostId,
    hostMachineId,
    parsed.pid || null,
    parsed.processStartTime || existingSession?.processStartTime || null,
    parsed.pid && parsed.pid !== existingSession?.pid ? now : existingSession?.startedAt || now,
    now,
    parsed.projectPath || currentMemorySession?.projectPath || agent.metadata?.projectPath || null,
    parsed.title || currentMemorySession?.title || reactivation.relabeledTo || agent.displayName,
    currentMemorySession ? currentMemorySession.updatedAt : now,
    now,
    metadata ? JSON.stringify(metadata) : null
  )

  const agentMetadata = JSON.stringify(reactivation.metadata)
  deps.adapter.requireSqlite().prepare(
    `
    UPDATE agent_instances
    SET session_id = ?, metadata_json = ${preservePrReviewMetadataSql('sqlite', 'prReviewAuthorization', '?')},
        status = 'active', expires_at = NULL, exit_reason = NULL, updated_at = ?
    WHERE id = ?
    `
  ).run(
    sessionId,
    agentMetadata,
    agentMetadata,
    now,
    parsed.agentId
  )

  // Reconcile the agent's live terminal binding to the session just bound. Without this a
  // post-restart rebind leaves the binding pointing at the old session id, which makes the
  // dispatcher reject the pane with no_current_occupant_confirmation even though my_work is ok.
  deps.adapter.requireSqlite().prepare(
    `
    UPDATE terminal_bindings
    SET session_id = ?, updated_at = ?
    WHERE agent_id = ? AND status = 'live'
    `
  ).run(sessionId, now, parsed.agentId)

  if (reactivation.relabeledTo) {
    const bindingRows = deps.adapter.requireSqlite().prepare(
      `SELECT id, pane_title AS paneTitle FROM terminal_bindings WHERE agent_id = ? AND workspace_id = ? AND status <> 'replaced'`
    ).all(parsed.agentId, parsed.workspaceId) as Array<{ id: string; paneTitle: string | null }>
    for (const bindingRow of bindingRows) {
      const nextTitle = relabelPaneTitle(bindingRow.paneTitle, reactivation.relabeledTo)
      if (!nextTitle) continue
      deps.adapter.requireSqlite().prepare(
        `UPDATE terminal_bindings SET pane_title = ?, updated_at = ? WHERE id = ?`
      ).run(nextTitle, now, bindingRow.id)
    }
    deps.logEvent({
      action: 'update',
      entity: 'agent_instance',
      entityId: parsed.agentId,
      actorAgent: agent.family,
      metadata: {
        workspaceId: parsed.workspaceId,
        previousOperatorLabel: reactivation.relabeledFrom ?? null,
        operatorLabel: reactivation.relabeledTo,
        reason: 'late_return_callsign_reallocated'
      }
    })
    deps.publishLiveEvent('agent.status_changed', parsed.workspaceId, {
      agentId: parsed.agentId,
      family: agent.family,
      displayName: reactivation.relabeledTo,
      operatorLabel: reactivation.relabeledTo,
      previousOperatorLabel: reactivation.relabeledFrom ?? null
    })
  }

  const out = getRuntimeSessionById(deps, sessionId)
  if (!out) throw new Error(`Unable to load runtime session: ${sessionId}`)
  logRuntimeSessionStart(deps, existingSession, out, parsed.agentId, agent.family)
  return out
}

export async function startRuntimeSessionAsync(
  deps: SessionsDeps,
  input: unknown,
  options: { allowVerifiedPaneMove?: boolean; callerRunsInsideProcess?: (pid: number) => boolean } = {}
): Promise<RuntimeSessionRecord> {
  if (deps.adapter.engine === 'sqlite') return startRuntimeSession(deps, input, options)
  const parsed = RuntimeSessionStartInputSchema.parse(input)
  // Keep caller evidence separate from the incumbent pane inherited for process validation.
  // Normalization must not turn omission into authority to reclaim a live identity.
  const callerPaneEvidence = { agentId: parsed.agentId, primaryPaneId: parsed.primaryPaneId }
  if (parsed.primaryPaneId) assertPaneOwner(deps, parsed, (await deps.adapter.requirePostgres().query<PaneOwnerRow>(PANE_OWNER_QUERY)).rows)
  const agent = await deps.getAgentInstanceByIdAsync(parsed.agentId)
  if (!agent) throw new Error(`Agent instance not found: ${parsed.agentId}`)
  if (agent.workspaceId !== parsed.workspaceId) throw new Error(`Agent workspace mismatch: ${parsed.agentId}`)

  const existingBound = agent.sessionId ? await getRuntimeSessionByIdAsync(deps, agent.sessionId) : null
  const processPane = await runtimeProcessPaneAsync(deps, { ...parsed, primaryPaneId: parsed.primaryPaneId || existingBound?.primaryPaneId })
  const processInput = { primaryPaneId: processPane, pid: parsed.pid, processStartTime: parsed.processStartTime, tmuxSessionName: parsed.tmuxSessionName, primaryWindowIndex: parsed.primaryWindowIndex, providerProcessSessionId: undefined as string | undefined }
  validatePaneProcess(deps, processInput, { family: agent.family, nativeSessionId: parsed.nativeSessionId || existingBound?.nativeSessionId, incumbent: existingBound, callerRunsInsideProcess: options.callerRunsInsideProcess })
  parsed.nativeSessionId = parsed.nativeSessionId || existingBound?.nativeSessionId || processInput.providerProcessSessionId
  parsed.primaryPaneId = processInput.primaryPaneId
  parsed.pid = processInput.pid
  parsed.processStartTime = processInput.processStartTime
  parsed.tmuxSessionName = processInput.tmuxSessionName
  parsed.primaryWindowIndex = processInput.primaryWindowIndex
  const sessionId = parsed.sessionId || existingBound?.sessionId || randomUUID()
  const now = new Date().toISOString()
  const hostId = parsed.hostId || hostname()
  // Stamped by this runtime, never taken from the caller: it names the machine that ran the start.
  const hostMachineId = (deps.options?.hostMachineIdReader ?? readHostMachineId)()
  const existingSession = await getRuntimeSessionByIdAsync(deps, sessionId)

  if (existingSession && existingSession.agentId && existingSession.agentId !== parsed.agentId) {
    if (isSessionOccupantLive(await deps.getAgentInstanceByIdAsync(existingSession.agentId), existingSession)) {
      throw new Error(`Session already bound to another agent: ${sessionId}`)
    }
  }
  if (existingSession && existingSession.workspaceId !== parsed.workspaceId) {
    throw new Error(`Session already bound to another workspace: ${sessionId}`)
  }
  assertLiveAgentRebindAllowed(
    callerPaneEvidence,
    agent,
    existingBound,
    sessionId,
    existingBound ? await isSamePaneReclaimAsync(deps, callerPaneEvidence, existingBound) : false,
    options.allowVerifiedPaneMove === true
  )

  const currentMemorySession = await getSessionByIdAsync(deps, sessionId)
  const activeOtherOperatorLabels = (agent.status !== 'active' && agent.status !== 'idle' && deps.listActiveOperatorLabelsAsync)
    ? await deps.listActiveOperatorLabelsAsync(parsed.workspaceId, parsed.agentId)
    : undefined
  const reactivation = buildReactivatedAgentMetadata({
    agent,
    hostId,
    pid: parsed.pid || existingSession?.pid || null,
    namespace: deps.namespace,
    activeOtherOperatorLabels,
    namePool: deps.options?.namePool
  })
  const metadata = withNamespace(
    mergeMetadata(parsed.metadata, {
      runtimeSession: true,
      workspaceId: parsed.workspaceId,
      agentId: parsed.agentId,
      ...buildSessionControllerMetadata(parsed, existingSession),
      // Runtime-derived only: callers cannot supply a historical alias to bypass process checks.
      providerProcessSessionId: processInput.providerProcessSessionId ?? null
    }),
    deps.namespace
  )

  const pool = deps.adapter.requirePostgres()
  // Pane, process and liveness evidence is settled above. Under a legacy coexistence request
  // only these row writes run in the mode fence, naming the started agent and every current
  // occupant of the session row; outside one they run unchanged.
  await withLegacyIdentityWrite(deps.adapter, async tx => [
    ...new Set([parsed.agentId, ...await legacyBindingActors(tx, { runtimeSessionIds: [sessionId] })])
  ], async () => {
    await pool.query(
      `
      INSERT INTO sessions (
        id, agent, agent_id, workspace_id, host_id, host_machine_id, pid, process_start_time, status, started_at, last_heartbeat_at,
        project_path, title, created_at, updated_at, metadata_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $10, $11, $12, $13, $14, $15)
      ON CONFLICT(id) DO UPDATE SET
        agent = excluded.agent,
        agent_id = excluded.agent_id,
        workspace_id = excluded.workspace_id,
        host_id = excluded.host_id,
        host_machine_id = excluded.host_machine_id,
        pid = COALESCE(excluded.pid, sessions.pid),
        process_start_time = COALESCE(excluded.process_start_time, sessions.process_start_time),
        status = 'active',
        started_at = CASE
          WHEN excluded.pid IS NOT NULL AND excluded.pid IS DISTINCT FROM sessions.pid THEN excluded.started_at
          ELSE COALESCE(sessions.started_at, excluded.started_at)
        END,
        last_heartbeat_at = excluded.last_heartbeat_at,
        project_path = excluded.project_path,
        title = excluded.title,
        updated_at = excluded.updated_at,
        metadata_json = excluded.metadata_json
      `,
      [
        sessionId,
        agent.family,
        parsed.agentId,
        parsed.workspaceId,
        hostId,
        hostMachineId,
        parsed.pid || null,
        parsed.processStartTime || existingSession?.processStartTime || null,
        parsed.pid && parsed.pid !== existingSession?.pid ? now : existingSession?.startedAt || now,
        now,
        parsed.projectPath || currentMemorySession?.projectPath || agent.metadata?.projectPath || null,
        parsed.title || currentMemorySession?.title || reactivation.relabeledTo || agent.displayName,
        currentMemorySession ? currentMemorySession.updatedAt : now,
        now,
        metadata ? JSON.stringify(metadata) : null
      ]
    )
    await pool.query(
      `
      UPDATE agent_instances
      SET session_id = $1, metadata_json = ${preservePrReviewMetadataSql('postgres', 'prReviewAuthorization', '$2')},
          status = 'active', expires_at = NULL, exit_reason = NULL, updated_at = $3
      WHERE id = $4
      `,
      [
        sessionId,
        JSON.stringify(reactivation.metadata),
        now,
        parsed.agentId
      ]
    )

    // Reconcile the agent's live terminal binding to the session just bound. Without this a
    // post-restart rebind leaves the binding pointing at the old session id, which makes the
    // dispatcher reject the pane with no_current_occupant_confirmation even though my_work is ok.
    await pool.query(
      `
      UPDATE terminal_bindings
      SET session_id = $1, updated_at = $2
      WHERE agent_id = $3 AND status = 'live'
      `,
      [sessionId, now, parsed.agentId]
    )
  })

  const out = await getRuntimeSessionByIdAsync(deps, sessionId)
  if (!out) throw new Error(`Unable to load runtime session: ${sessionId}`)
  if (reactivation.relabeledTo) {
    const bindingRows = await pool.query<{ id: string; paneTitle: string | null }>(
      `SELECT id, pane_title AS "paneTitle" FROM terminal_bindings WHERE agent_id = $1 AND workspace_id = $2 AND status <> 'replaced'`,
      [parsed.agentId, parsed.workspaceId]
    )
    for (const bindingRow of bindingRows.rows) {
      const nextTitle = relabelPaneTitle(bindingRow.paneTitle, reactivation.relabeledTo)
      if (!nextTitle) continue
      await pool.query(
        `UPDATE terminal_bindings SET pane_title = $1, updated_at = $2 WHERE id = $3`,
        [nextTitle, now, bindingRow.id]
      )
    }
    deps.logEvent({
      action: 'update',
      entity: 'agent_instance',
      entityId: parsed.agentId,
      actorAgent: agent.family,
      metadata: {
        workspaceId: parsed.workspaceId,
        previousOperatorLabel: reactivation.relabeledFrom ?? null,
        operatorLabel: reactivation.relabeledTo,
        reason: 'late_return_callsign_reallocated'
      }
    })
    deps.publishLiveEvent('agent.status_changed', parsed.workspaceId, {
      agentId: parsed.agentId,
      family: agent.family,
      displayName: reactivation.relabeledTo,
      operatorLabel: reactivation.relabeledTo,
      previousOperatorLabel: reactivation.relabeledFrom ?? null
    })
  }
  logRuntimeSessionStart(deps, existingSession, out, parsed.agentId, agent.family)
  return out
}

function logRuntimeSessionStart(
  deps: SessionsDeps,
  existingSession: RuntimeSessionRecord | null,
  out: RuntimeSessionRecord,
  agentId: string,
  family: string
): void {
  deps.logEvent({
    action: existingSession ? 'update' : 'write',
    entity: 'runtime_session',
    entityId: out.sessionId,
    sessionId: out.sessionId,
    actorAgent: family,
    projectPath: out.projectPath,
    metadata: {
      agentId,
      workspaceId: out.workspaceId,
      hostId: out.hostId,
      pid: out.pid || null
    }
  })
  deps.publishLiveEvent('session.started', out.workspaceId, {
    sessionId: out.sessionId,
    agentId,
    hostId: out.hostId,
    projectPath: out.projectPath
  })
}

// The canonical runtime session for an agent is the one recorded on its agent_instances row
// (set by session_start). Callers that pass a stale sessionId, an MCP transport/thread id, or
// reconnect after a runtime restart (when the in-memory transport->runtime map is empty) would
// otherwise hit "Runtime session not found". Resolving via agentId lets heartbeat recover to the
// agent's current session instead of dead-ending.
function resolveCanonicalRuntimeSession(deps: SessionsDeps, agentId: string): RuntimeSessionRecord | null {
  const agent = deps.getAgentInstanceById(agentId)
  if (!agent?.sessionId) return null
  const canonical = getRuntimeSessionById(deps, agent.sessionId)
  return canonical && canonical.agentId === agentId ? canonical : null
}

async function resolveCanonicalRuntimeSessionAsync(deps: SessionsDeps, agentId: string): Promise<RuntimeSessionRecord | null> {
  const agent = await deps.getAgentInstanceByIdAsync(agentId)
  if (!agent?.sessionId) return null
  const canonical = await getRuntimeSessionByIdAsync(deps, agent.sessionId)
  return canonical && canonical.agentId === agentId ? canonical : null
}

function reattachDetachedCanonicalRuntimeSession(deps: SessionsDeps, agentId: string): string | null {
  const agent = deps.getAgentInstanceById(agentId)
  if (!agent?.sessionId) return null
  if (agent.status !== 'active' && agent.status !== 'idle') return null
  const changes = deps.adapter.requireSqlite().prepare(
    `
    UPDATE sessions
    SET agent_id = ?
    WHERE id = ?
      AND workspace_id = ?
      AND agent_id IS NULL
    `
  ).run(agentId, agent.sessionId, agent.workspaceId).changes
  return changes > 0 ? agent.sessionId : null
}

async function reattachDetachedCanonicalRuntimeSessionAsync(deps: SessionsDeps, agentId: string): Promise<string | null> {
  if (deps.adapter.engine === 'sqlite') return reattachDetachedCanonicalRuntimeSession(deps, agentId)
  const agent = await deps.getAgentInstanceByIdAsync(agentId)
  if (!agent?.sessionId) return null
  if (agent.status !== 'active' && agent.status !== 'idle') return null
  const result = await deps.adapter.requirePostgres().query(
    `
    UPDATE sessions
    SET agent_id = $1
    WHERE id = $2
      AND workspace_id = $3
      AND agent_id IS NULL
    `,
    [agentId, agent.sessionId, agent.workspaceId]
  )
  return Number(result.rowCount || 0) > 0 ? agent.sessionId : null
}

function sessionNotFoundError(sessionId: string, agentId: string): Error {
  return new Error(
    `Runtime session not found: ${sessionId}. No canonical runtime session is bound to agent ${agentId}; call session_start to (re)bind a session before heartbeating.`
  )
}

export function heartbeatRuntimeSession(deps: SessionsDeps, input: unknown): RuntimeSessionRecord {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('heartbeatRuntimeSession called synchronously on Postgres engine. Use heartbeatRuntimeSessionAsync instead.')
  }
  const parsed = RuntimeSessionHeartbeatInputSchema.parse(input)
  const direct = getRuntimeSessionById(deps, parsed.sessionId)
  if (direct && direct.agentId !== parsed.agentId) throw new Error(`Runtime session agent mismatch: ${parsed.sessionId}`)
  // Always prefer the agent's canonical session (agent_instances.session_id). A still-existing old
  // session id for the same agent must not re-activate stale session state after a manual rebind.
  let session = resolveCanonicalRuntimeSession(deps, parsed.agentId) || direct
  if (!session && reattachDetachedCanonicalRuntimeSession(deps, parsed.agentId)) {
    session = resolveCanonicalRuntimeSession(deps, parsed.agentId)
  }
  if (!session) throw sessionNotFoundError(parsed.sessionId, parsed.agentId)
  if (session.status === 'planned_offline') {
    throw new Error(
      `Runtime session ${session.sessionId} is planned_offline for a pending restart; ` +
      'call session_start to rebind the declared restart slot before heartbeating.'
    )
  }
  const effectiveSessionId = session.sessionId

  const processPane = runtimeProcessPane(deps, session)
  if (processPane) {
    const agent = deps.getAgentInstanceById(parsed.agentId)
    if (!agent) throw sessionNotFoundError(parsed.sessionId, parsed.agentId)
    const processInput = { primaryPaneId: processPane, pid: parsed.pid, processStartTime: session.processStartTime }
    validatePaneProcess(deps, processInput, { family: agent.family, nativeSessionId: session.nativeSessionId, incumbent: session })
    if ((session.pid && processInput.pid !== session.pid) || (session.processStartTime && processInput.processStartTime !== session.processStartTime)) {
      throw new Error('Provider process lifetime changed; heartbeat cannot rebind it. Use proven session recovery.')
    }
    parsed.pid = processInput.pid
  }

  const now = new Date().toISOString()
  deps.adapter.requireSqlite().prepare(
    `
    UPDATE sessions
    SET status = 'active',
        agent_id = COALESCE(agent_id, ?),
        pid = COALESCE(?, pid),
        last_heartbeat_at = ?,
        updated_at = ?
    WHERE id = ? AND (agent_id = ? OR agent_id IS NULL)
    `
  ).run(parsed.agentId, parsed.pid || null, now, now, effectiveSessionId, parsed.agentId)
  deps.adapter.requireSqlite().prepare(
    `
    UPDATE agent_instances
    SET status = 'active', expires_at = NULL, exit_reason = NULL, updated_at = ?
    WHERE session_id = ? AND id = ?
    `
  ).run(now, effectiveSessionId, parsed.agentId)
  deps.adapter.requireSqlite().prepare(
    `
    UPDATE terminal_bindings
    SET status = 'live',
        session_id = ?,
        last_heartbeat_at = ?,
        context_usage_json = COALESCE(?, context_usage_json),
        updated_at = ?
    WHERE status NOT IN ('transport_dead', 'replaced')
      AND (session_id = ? OR agent_id = ?)
    `
  ).run(effectiveSessionId, now, parsed.contextUsage ? JSON.stringify(parsed.contextUsage) : null, now, effectiveSessionId, parsed.agentId)

  const out = getRuntimeSessionById(deps, effectiveSessionId)
  if (!out) throw new Error(`Unable to load runtime session: ${effectiveSessionId}`)
  deps.publishLiveEvent('agent.heartbeat', out.workspaceId, {
    sessionId: out.sessionId,
    agentId: out.agentId,
    lastHeartbeatAt: out.lastHeartbeatAt
  })
  return out
}

export async function heartbeatRuntimeSessionAsync(deps: SessionsDeps, input: unknown): Promise<RuntimeSessionRecord> {
  if (deps.adapter.engine === 'sqlite') return heartbeatRuntimeSession(deps, input)
  const parsed = RuntimeSessionHeartbeatInputSchema.parse(input)
  const direct = await getRuntimeSessionByIdAsync(deps, parsed.sessionId)
  if (direct && direct.agentId !== parsed.agentId) throw new Error(`Runtime session agent mismatch: ${parsed.sessionId}`)
  // Always prefer the agent's canonical session (agent_instances.session_id). A still-existing old
  // session id for the same agent must not re-activate stale session state after a manual rebind.
  let session = await resolveCanonicalRuntimeSessionAsync(deps, parsed.agentId) || direct
  if (!session && await reattachDetachedCanonicalRuntimeSessionAsync(deps, parsed.agentId)) {
    session = await resolveCanonicalRuntimeSessionAsync(deps, parsed.agentId)
  }
  if (!session) throw sessionNotFoundError(parsed.sessionId, parsed.agentId)
  if (session.status === 'planned_offline') {
    throw new Error(
      `Runtime session ${session.sessionId} is planned_offline for a pending restart; ` +
      'call session_start to rebind the declared restart slot before heartbeating.'
    )
  }
  const effectiveSessionId = session.sessionId

  const now = new Date().toISOString()
  const pool = deps.adapter.requirePostgres()
  const processPane = await runtimeProcessPaneAsync(deps, session)
  if (processPane) {
    const agent = await deps.getAgentInstanceByIdAsync(parsed.agentId)
    if (!agent) throw sessionNotFoundError(parsed.sessionId, parsed.agentId)
    const processInput = { primaryPaneId: processPane, pid: parsed.pid, processStartTime: session.processStartTime }
    validatePaneProcess(deps, processInput, { family: agent.family, nativeSessionId: session.nativeSessionId, incumbent: session })
    if ((session.pid && processInput.pid !== session.pid) || (session.processStartTime && processInput.processStartTime !== session.processStartTime)) {
      throw new Error('Provider process lifetime changed; heartbeat cannot rebind it. Use proven session recovery.')
    }
    parsed.pid = processInput.pid
  }
  await pool.query(
    `
    UPDATE sessions
    SET status = 'active',
        agent_id = COALESCE(agent_id, $1),
        pid = COALESCE($2, pid),
        last_heartbeat_at = $3,
        updated_at = $4
    WHERE id = $5 AND (agent_id = $6 OR agent_id IS NULL)
    `,
    [parsed.agentId, parsed.pid || null, now, now, effectiveSessionId, parsed.agentId]
  )
  await pool.query(
    `
    UPDATE agent_instances
    SET status = 'active', expires_at = NULL, exit_reason = NULL, updated_at = $1
    WHERE session_id = $2 AND id = $3
    `,
    [now, effectiveSessionId, parsed.agentId]
  )
  await pool.query(
    `
    UPDATE terminal_bindings
    SET status = 'live',
        session_id = $1,
        last_heartbeat_at = $2,
        context_usage_json = COALESCE($3, context_usage_json),
        updated_at = $4
    WHERE status NOT IN ('transport_dead', 'replaced')
      AND (session_id = $1 OR agent_id = $5)
    `,
    [effectiveSessionId, now, parsed.contextUsage ? JSON.stringify(parsed.contextUsage) : null, now, parsed.agentId]
  )

  const out = await getRuntimeSessionByIdAsync(deps, effectiveSessionId)
  if (!out) throw new Error(`Unable to load runtime session: ${effectiveSessionId}`)
  deps.publishLiveEvent('agent.heartbeat', out.workspaceId, {
    sessionId: out.sessionId,
    agentId: out.agentId,
    lastHeartbeatAt: out.lastHeartbeatAt
  })
  return out
}

// A measurement that arrives without pane evidence (the Codex notify runs outside the agent's
// pane) proves only that some process still speaks for the thread, not that the bound pane is
// alive. It may therefore record the sample and nothing else: renewing session, agent or binding
// liveness from it would keep a closed-pane identity alive from wherever the conversation now
// runs (task 7fa1c0fe, finding 9ff18976).
export async function recordContextUsageOnlyAsync(
  deps: SessionsDeps,
  input: { agentId: string; sessionId: string; contextUsage: unknown }
): Promise<boolean> {
  const usageJson = JSON.stringify(input.contextUsage)
  const sql = `
    UPDATE terminal_bindings
    SET context_usage_json = ?
    WHERE agent_id = ? AND session_id = ?
      AND status NOT IN ('transport_dead', 'replaced')
      AND replaced_by_agent_id IS NULL
    `
  if (deps.adapter.engine === 'sqlite') {
    return deps.adapter.requireSqlite().prepare(sql).run(usageJson, input.agentId, input.sessionId).changes > 0
  }
  let index = 0
  const result = await deps.adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), [usageJson, input.agentId, input.sessionId])
  return (result.rowCount ?? 0) > 0
}

/** Scheduler observation only: one exact binding, no heartbeat/status/identity write. */
export async function recordCurrentCodexUsageAsync(deps: SessionsDeps, input: {
  workspaceId: string; agentId: string; sessionId: string; bindingId: string; paneId: string
  ownerPid: number; ownerStartedAt: string; previousSourceEventAt?: string; contextUsage: StoredContextUsage
}): Promise<boolean> {
  const event = deps.adapter.engine === 'sqlite'
    ? "json_extract(context_usage_json, '$.sourceEventAt')"
    : "context_usage_json::jsonb->>'sourceEventAt'"
  const sessionPane = deps.adapter.engine === 'sqlite'
    ? "json_extract(s.metadata_json, '$.primaryPaneId')"
    : "s.metadata_json::jsonb->>'primaryPaneId'"
  const sql = `UPDATE terminal_bindings SET context_usage_json = ?
    WHERE id = ? AND workspace_id = ? AND agent_id = ? AND session_id = ? AND tmux_pane_id = ?
      AND status = 'live' AND replaced_by_agent_id IS NULL AND COALESCE(${event}, '') = ?
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = terminal_bindings.session_id AND s.agent_id = ?
        AND s.workspace_id = ? AND s.status = 'active' AND s.pid = ? AND s.process_start_time = ?
        AND COALESCE(${sessionPane}, '') = ?)
      AND EXISTS (SELECT 1 FROM agent_instances a WHERE a.id = terminal_bindings.agent_id
        AND a.workspace_id = ? AND a.session_id = ? AND a.family = 'codex' AND a.status IN ('active', 'idle'))
      AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = terminal_bindings.workspace_id AND w.namespace = ?)`
  const values = [JSON.stringify(input.contextUsage), input.bindingId, input.workspaceId, input.agentId,
    input.sessionId, input.paneId, input.previousSourceEventAt ?? '', input.agentId, input.workspaceId,
    input.ownerPid, input.ownerStartedAt, input.paneId, input.workspaceId, input.sessionId, deps.namespace]
  if (deps.adapter.engine === 'sqlite') return deps.adapter.requireSqlite().prepare(sql).run(...values).changes > 0
  let index = 0
  const result = await deps.adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), values)
  return (result.rowCount ?? 0) > 0
}

/**
 * Planned shutdown is intentionally distinct from detach/dead: the session remains attached to
 * its durable identity and assignments, but all liveness readers can fail closed until the
 * matching pane calls session_start again after boot.
 */
export function markWorkspaceSessionsPlannedOffline(deps: SessionsDeps, workspaceId: string): number {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('markWorkspaceSessionsPlannedOffline called synchronously on Postgres engine. Use the async variant.')
  }
  const now = new Date().toISOString()
  const sqlite = deps.adapter.requireSqlite()
  const result = sqlite.prepare(`
    UPDATE sessions
    SET status = 'planned_offline', updated_at = ?
    WHERE workspace_id = ? AND status = 'active'
  `).run(now, workspaceId)
  // Keep the durable binding coordinates for post-boot reconciliation, but make the binding
  // non-live while the machine is down. Leaving it live makes stale pane evidence look like a
  // still-running occupant to wake/dispatch readers.
  const staleHeartbeat = new Date(Date.now() - 61_000).toISOString()
  sqlite.prepare(`
    UPDATE terminal_bindings
    SET status = 'stale', last_heartbeat_at = ?, updated_at = ?
    WHERE workspace_id = ? AND status = 'live'
      AND agent_id IN (SELECT agent_id FROM sessions WHERE workspace_id = ? AND status = 'planned_offline' AND agent_id IS NOT NULL)
  `).run(staleHeartbeat, now, workspaceId, workspaceId)
  if (result.changes > 0) {
    deps.publishLiveEvent('session.ended', workspaceId, {
      workspaceId,
      status: 'planned_offline',
      count: result.changes
    })
    deps.logEvent({
      action: 'update',
      entity: 'runtime_session',
      metadata: { workspaceId, status: 'planned_offline', count: result.changes }
    })
  }
  return result.changes
}

export async function markWorkspaceSessionsPlannedOfflineAsync(deps: SessionsDeps, workspaceId: string): Promise<number> {
  if (deps.adapter.engine === 'sqlite') return markWorkspaceSessionsPlannedOffline(deps, workspaceId)
  const now = new Date().toISOString()
  const staleHeartbeat = new Date(Date.now() - 61_000).toISOString()
  const result = await deps.adapter.requirePostgres().query(
    `
      UPDATE sessions
      SET status = 'planned_offline', updated_at = $1
      WHERE workspace_id = $2 AND status = 'active'
    `,
    [now, workspaceId]
  )
  await deps.adapter.requirePostgres().query(
    `
      UPDATE terminal_bindings
      SET status = 'stale', last_heartbeat_at = $1, updated_at = $2
      WHERE workspace_id = $3 AND status = 'live'
        AND agent_id IN (SELECT agent_id FROM sessions WHERE workspace_id = $3 AND status = 'planned_offline' AND agent_id IS NOT NULL)
    `,
    [staleHeartbeat, now, workspaceId]
  )
  const count = result.rowCount ?? 0
  if (count > 0) {
    deps.publishLiveEvent('session.ended', workspaceId, {
      workspaceId,
      status: 'planned_offline',
      count
    })
    deps.logEvent({
      action: 'update',
      entity: 'runtime_session',
      metadata: { workspaceId, status: 'planned_offline', count }
    })
  }
  return count
}

/** Return one recovery identity to the planned-offline state after a post-bind launch failure. */
export async function markRuntimeSessionPlannedOfflineAsync(
  deps: SessionsDeps,
  input: { workspaceId: string; agentId: string; sessionId: string }
): Promise<boolean> {
  const now = new Date().toISOString()
  const staleHeartbeat = new Date(Date.now() - 61_000).toISOString()
  if (deps.adapter.engine === 'sqlite') {
    const db = deps.adapter.requireSqlite()
    const result = db.prepare(`
      UPDATE sessions SET status = 'planned_offline', updated_at = ?
      WHERE id = ? AND workspace_id = ? AND (agent_id = ? OR agent_id IS NULL)
    `).run(now, input.sessionId, input.workspaceId, input.agentId)
    db.prepare(`
      UPDATE terminal_bindings SET status = 'stale', last_heartbeat_at = ?, updated_at = ?
      WHERE workspace_id = ? AND agent_id = ? AND status NOT IN ('transport_dead', 'replaced')
    `).run(staleHeartbeat, now, input.workspaceId, input.agentId)
    return result.changes > 0
  }
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query(`
    UPDATE sessions SET status = 'planned_offline', updated_at = $1
    WHERE id = $2 AND workspace_id = $3 AND (agent_id = $4 OR agent_id IS NULL)
  `, [now, input.sessionId, input.workspaceId, input.agentId])
  await pool.query(`
    UPDATE terminal_bindings SET status = 'stale', last_heartbeat_at = $1, updated_at = $2
    WHERE workspace_id = $3 AND agent_id = $4 AND status NOT IN ('transport_dead', 'replaced')
  `, [staleHeartbeat, now, input.workspaceId, input.agentId])
  return Number(result.rowCount || 0) > 0
}

export function forgetSession(deps: SessionsDeps, sessionId: string): boolean {
  if (deps.adapter.engine !== 'sqlite') {
    throw new Error('forgetSession called synchronously on non-sqlite engine. Use forgetSessionAsync instead.')
  }
  const sqlite = deps.adapter.requireSqlite()
  const existing = sqlite.prepare('SELECT metadata_json as metadataJson FROM sessions WHERE id = ?')
    .get(sessionId) as { metadataJson: string | null } | undefined
  if (!existing) return false
  const sessionNamespace = namespaceFromMetadataJson(existing.metadataJson, deps.namespace)
  if (sessionNamespace !== deps.namespace) {
    deps.logEvent({
      action: 'write_denied',
      entity: 'session',
      entityId: sessionId,
      sessionId,
      metadata: { expectedNamespace: deps.namespace, sessionNamespace }
    })
    return false
  }
  const changes = sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId).changes
  if (changes > 0) deps.logEvent({ action: 'delete', entity: 'session', entityId: sessionId, sessionId })
  return changes > 0
}

export async function forgetSessionAsync(deps: SessionsDeps, sessionId: string): Promise<boolean> {
  if (deps.adapter.engine === 'sqlite') return forgetSession(deps, sessionId)
  const pool = deps.adapter.requirePostgres()
  const existingResult = await pool.query<{ metadataJson: string | null }>(
    'SELECT metadata_json as "metadataJson" FROM sessions WHERE id = $1',
    [sessionId]
  )
  const existing = existingResult.rows[0]
  if (!existing) return false
  const sessionNamespace = namespaceFromMetadataJson(existing.metadataJson, deps.namespace)
  if (sessionNamespace !== deps.namespace) {
    deps.logEvent({
      action: 'write_denied',
      entity: 'session',
      entityId: sessionId,
      sessionId,
      metadata: { expectedNamespace: deps.namespace, sessionNamespace }
    })
    return false
  }
  const deleteResult = await pool.query('DELETE FROM sessions WHERE id = $1', [sessionId])
  const changes = deleteResult.rowCount || 0
  if (changes > 0) deps.logEvent({ action: 'delete', entity: 'session', entityId: sessionId, sessionId })
  return changes > 0
}

export async function cleanupExpired(deps: SessionsDeps, ttlDays: number): Promise<number> {
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) return 0
  const threshold = new Date(Date.now() - ttlDays * 24 * 60 * 60 * 1000).toISOString()
  let changes = 0
  if (deps.adapter.engine === 'sqlite') {
    changes = deps.adapter.requireSqlite().prepare('DELETE FROM sessions WHERE updated_at < ?').run(threshold).changes
  } else {
    const result = await deps.adapter.requirePostgres().query('DELETE FROM sessions WHERE updated_at < $1', [threshold])
    changes = result.rowCount ?? 0
  }
  if (changes > 0) {
    deps.logEvent({
      action: 'gc',
      entity: 'session',
      metadata: { ttlDays, threshold, deletedCount: changes }
    })
  }
  return changes
}

function parseBindingContextUsage(raw: string | null | undefined): StoredContextUsage | undefined {
  if (!raw) return undefined
  try {
    const parsed = StoredContextUsageSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

// How fresh a binding's heartbeat must be to call it 'live'. Beyond it the binding is 'stale':
// unproven but recoverable, which is what refreshTerminalBindingHeartbeat and the pre-stale
// keepalive exist to resolve.
export const TERMINAL_BINDING_LIVE_WINDOW_MS = 10_000
// Once a binding is this stale, the keepalive must probe and refresh it rather than leaving every
// reader to treat a quiet agent as unbound.
export const TERMINAL_BINDING_STALE_WINDOW_MS = 60_000

export function toTerminalBindingRecord(row: TerminalBindingRow): TerminalBindingRecord {
  const lastHeartbeatAt = row.lastHeartbeatAt || row.last_heartbeat_at || undefined
  // Heartbeat age answers "how fresh", never "is this transport gone". 'transport_dead' and
  // 'replaced' are written only with real evidence - a dead bound process, or a pane taken over -
  // so they are read off the row. Deriving 'transport_dead' from age alone made four live
  // cross-family agents read as unbound after one quiet minute, while their rows still said 'live'
  // and their identities were 'active': every status filter then excluded them, the consistency
  // report claimed they had lost their binding, and wake refused until the operator typed c
  // (task 26b77f27, and the same derivation behind task 10947f8a).
  let status: 'live' | 'stale' | 'replaced' | 'transport_dead'
  if (row.status === 'replaced') {
    status = 'replaced'
  } else if (row.status === 'transport_dead') {
    status = 'transport_dead'
  } else if (lastHeartbeatAt) {
    const ageMs = Date.now() - new Date(lastHeartbeatAt).getTime()
    status = ageMs <= TERMINAL_BINDING_LIVE_WINDOW_MS ? 'live' : 'stale'
  } else {
    status = row.status === 'live' ? 'live' : 'stale'
  }
  const tmuxWindowIndex = row.tmuxWindowIndex ?? row.tmux_window_index ?? undefined
  const tmuxPaneIndex = row.tmuxPaneIndex ?? row.tmux_pane_index ?? undefined

  return {
    id: row.id,
    workspaceId: row.workspaceId || row.workspace_id || '',
    agentId: row.agentId || row.agent_id || '',
    sessionId: row.sessionId || row.session_id || undefined,
    tmuxSessionName: row.tmuxSessionName || row.tmux_session_name || undefined,
    tmuxWindowIndex,
    tmuxPaneIndex,
    tmuxPaneId: row.tmuxPaneId || row.tmux_pane_id || undefined,
    tmuxSocketPath: row.tmuxSocketPath || row.tmux_socket_path || undefined,
    weztermWindowId: row.weztermWindowId || row.wezterm_window_id || undefined,
    paneTitle: row.paneTitle || row.pane_title || undefined,
    lastHeartbeatAt,
    status,
    replacedByAgentId: row.replacedByAgentId || row.replaced_by_agent_id || undefined,
    contextUsage: parseBindingContextUsage(row.contextUsageJson ?? row.context_usage_json),
    createdAt: row.createdAt || row.created_at || '',
    updatedAt: row.updatedAt || row.updated_at || ''
  }
}
