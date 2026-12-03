import assert from 'node:assert/strict'
import { identityProcesses } from './identity-process-fixture.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, hostname } from 'node:os'
import { MemoryService } from '../../src/core/service.js'
import { startMcpHttpServer } from '../../src/mcp/server.js'
import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../../src/terminal/tmux-orchestrator.js'
import type { MemoryConfig } from '../../src/config.js'
import { createTestMemoryDb } from './memory-db.js'
import type { MemoryDb } from '../../src/db/index.js'
import { createIdentityPostgresFixture } from './identity-postgres-fixture.js'
import { namespacedPaneId } from './pane-ids.js'
import type { AgentRole } from '../../src/agents.js'

// Finding 9f2ba2ed: capture_checkpoint keyed the per-agent continuation row by a caller-supplied
// actorAgentId, so any fresh transport could overwrite another agent's checkpoint. Adopted panes
// (identity from the SessionStart hook, no agent_register) now bind through identity_adopt with a
// proof the runtime mints only for a pane that holds a live binding for that agent.

const semanticDisabled = {
  enabled: false,
  provider: 'local-hash' as const,
  model: 'test',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const PANE = namespacedPaneId(7101)
// Machine identities the runtime stamps on sessions; hostname() never proves where a process ran.
const LOCAL_MACHINE = 'machine-local-0000'
const FOREIGN_MACHINE = 'machine-foreign-0000'
const OTHER_PANE = namespacedPaneId(7102)
// Each pane has a root process and one process running inside it; the proof mint must see the
// caller descend from the pane it names (finding bab6a9ad).
const PANE_ROOT_PID: Record<string, number> = { [PANE]: identityProcesses.ids.paneRoot, [OTHER_PANE]: identityProcesses.ids.otherPaneRoot }
const IN_PANE_PID: Record<string, number> = { [PANE]: identityProcesses.ids.inPane, [OTHER_PANE]: identityProcesses.ids.otherInPane }
const { processTable } = identityProcesses

function paneRunner(paneIds: string[]): TmuxRunner {
  return (args: ReadonlyArray<string>) => {
    if (args[0] === 'list-panes') {
      if (args.includes(IDENTITY_PANE_FORMAT)) return {
        status: 0, stderr: '',
        stdout: paneIds.map((paneId, index) => `${paneId}|1|${index}|${PANE_ROOT_PID[paneId]}|0|tns-adopt`).join('\n')
      }
      const stdout = paneIds.map((paneId, index) => `${paneId}\ttns-adopt\t1\t${index}\tpane\t/tmp/ws\tclaude\t${PANE_ROOT_PID[paneId]}\t0`).join('\n')
      return { status: 0, stdout, stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_pid}')) {
      const paneId = args[args.indexOf('-t') + 1]
      return paneIds.includes(paneId)
        ? { status: 0, stdout: `${PANE_ROOT_PID[paneId]}\n`, stderr: '' }
        : { status: 1, stdout: '', stderr: `can't find pane: ${paneId}` }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

function pathTabsRunner(): TmuxRunner {
  const normal = paneRunner([PANE, OTHER_PANE])
  return (args) => {
    if (args[0] !== 'list-panes' || !args.some((arg) => arg.includes('#{pane_current_path}'))) return normal(args)
    // Exact general snapshot shape produced by a valid cwd ending in a<TAB><TAB><TAB>1.
    return { status: 0, stderr: '', stdout: [
      `${PANE}\ttns-adopt\t1\t0\tpane\t/tmp/a\t\t\t1\tclaude\t${PANE_ROOT_PID[PANE]}\t0`,
      `${OTHER_PANE}\ttns-adopt\t1\t1\tpane\t/tmp/ws\tclaude\t${PANE_ROOT_PID[OTHER_PANE]}\t0`
    ].join('\n') }
  }
}

async function mcpCall(base: string, sessionId: string | null, id: number, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connection': 'close',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

function toolPayload(response: { json: any }): any {
  const text = response.json.result.content[0].text
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`non-JSON MCP tool response: ${text}`)
  }
}

async function openTransport(base: string): Promise<string> {
  const init = await mcpCall(base, null, 1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' }
  })
  return init.sessionId as string
}

async function callTool(base: string, transportId: string, name: string, args: Record<string, unknown>) {
  return toolPayload(await mcpCall(base, transportId, 2, 'tools/call', { name, arguments: args }))
}

function registeredAgentId(payload: any): string {
  const agentId = payload.kind === 'file-ref'
    ? payload.summary?.agentId
    : (payload.data?.agentId || payload.agentId || payload.agent?.id)
  assert.ok(agentId, JSON.stringify(payload))
  return agentId
}

interface Harness {
  service: MemoryService
  base: string
  workspaceId: string
  logDir: string
  setProcessFamily: (family: string) => void
  // An agent registered the way the SessionStart hook's CLI registers it: runtime session id =
  // hook session id, terminal binding on the given stable pane id.
  hookRegister: (sessionId: string, paneId: string, roles?: AgentRole[]) => Promise<string>
}

async function withHarness<T>(fn: (h: Harness) => Promise<T>, dbOverrides: Partial<MemoryConfig> = {}, family = 'claude', migratedDb?: MemoryDb): Promise<T> {
  const db = migratedDb ?? await createTestMemoryDb(dbOverrides)
  let processFamily = family
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    tmuxRunner: paneRunner([PANE, OTHER_PANE]),
    processLister: (root) => processTable(root, processFamily),
    processStartTimeReader: () => new Date(1792010000000).toISOString(),
    hostMachineIdReader: () => LOCAL_MACHINE
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-identity-adopt-'))
  const logDir = join(dataDir, 'logs')
  const previousLogging = { dir: process.env.CODORQ_LOGGING_DIR, enabled: process.env.CODORQ_LOGGING_ENABLED, level: process.env.CODORQ_LOGGING_LEVEL }
  process.env.CODORQ_LOGGING_DIR = logDir
  process.env.CODORQ_LOGGING_ENABLED = 'true'
  process.env.CODORQ_LOGGING_LEVEL = 'info'
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const workspaceId = 'ws-adopt'
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/ws-adopt'] })
  const hookRegister = async (sessionId: string, paneId: string, roles: AgentRole[] = ['dev']) => {
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles, sessionId })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId,
      primaryPaneId: paneId,
      tmuxSessionName: 'tns-adopt',
      primaryWindowIndex: 1
    })
    return agent.id
  }
  try {
    return await fn({ service, base: `http://${runtime.host}:${runtime.port}${runtime.path}`, workspaceId, logDir, setProcessFamily: (value) => { processFamily = value }, hookRegister })
  } finally {
    for (const [key, value] of Object.entries({ CODORQ_LOGGING_DIR: previousLogging.dir, CODORQ_LOGGING_ENABLED: previousLogging.enabled, CODORQ_LOGGING_LEVEL: previousLogging.level })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await runtime.close()
    if (migratedDb) await service.close()
    else await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

// Explicit per-file opt-in; every other identity harness consumer retains its
// existing fresh-schema lifecycle. SQLite remains fresh per case as before.
function createIdentityHarnessSuite() {
  const postgres = createIdentityPostgresFixture()
  return <T>(fn: (h: Harness) => Promise<T>, dbOverrides: Partial<MemoryConfig> = {}, family = 'claude'): Promise<T> => {
    if (dbOverrides.dbEngine !== 'postgres') return withHarness(fn, dbOverrides, family)
    assert.deepEqual(Object.keys(dbOverrides), ['dbEngine'], 'review additional fixture configuration before sharing its schema')
    return postgres(db => withHarness(fn, dbOverrides, family, db))
  }
}

const structuredCheckpoint = (workspaceId: string, taskId: string) => ({
  workspaceId,
  trigger: 'pre_compact',
  activeTaskId: taskId,
  status: 'in_progress',
  nextSteps: [`continue ${taskId}`]
})

async function seedVictim(h: Harness): Promise<string> {
  const victimId = await h.hookRegister('victim-hook-session', OTHER_PANE)
  await h.service.captureCheckpoint({ ...structuredCheckpoint(h.workspaceId, 'victim-task'), actorAgentId: victimId })
  return victimId
}

async function mint(h: Harness, agentId: string, paneId: string, hookSessionId: string, callerPid = IN_PANE_PID[paneId]) {
  return h.service.mintIdentityProofAsync({ workspaceId: h.workspaceId, agentId, tmuxPaneId: paneId, hookSessionId, callerPid })
}

// An idle pane stops heartbeating and expires within one TTL while it is still alive, so a lapsed
// identity needs the same pane proof as a live one (finding 6a27b469).
function expireAgent(h: Harness, agentId: string): void {
  ;(h.service as any).db.prepare("UPDATE agent_instances SET status = 'expired' WHERE id = ?").run(agentId)
}

async function setAgentStatus(h: Harness, agentId: string, status: string): Promise<void> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('UPDATE agent_instances SET status = ? WHERE id = ?').run(status, agentId)
  } else {
    await adapter.requirePostgres().query('UPDATE agent_instances SET status = $1 WHERE id = $2', [status, agentId])
  }
}

async function removeIdentityBinding(h: Harness, agentId: string): Promise<void> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('DELETE FROM terminal_bindings WHERE agent_id = ?').run(agentId)
  } else {
    await adapter.requirePostgres().query('DELETE FROM terminal_bindings WHERE agent_id = $1', [agentId])
  }
}

async function removeRuntimeSession(h: Harness, sessionId: string): Promise<void> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
  } else {
    await adapter.requirePostgres().query('DELETE FROM sessions WHERE id = $1', [sessionId])
  }
}

async function setBindingStatus(h: Harness, agentId: string, status: string): Promise<void> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('UPDATE terminal_bindings SET status = ? WHERE agent_id = ?').run(status, agentId)
  } else {
    await adapter.requirePostgres().query('UPDATE terminal_bindings SET status = $1 WHERE agent_id = $2', [status, agentId])
  }
}

async function makeBindingLegacyOnly(h: Harness, agentId: string): Promise<void> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(`
      UPDATE terminal_bindings
      SET tmux_pane_id = NULL, tmux_session_name = 'tns-adopt', tmux_window_index = 1, tmux_pane_index = 0
      WHERE agent_id = ?
    `).run(agentId)
  } else {
    await adapter.requirePostgres().query(`
      UPDATE terminal_bindings
      SET tmux_pane_id = NULL, tmux_session_name = 'tns-adopt', tmux_window_index = 1, tmux_pane_index = 0
      WHERE agent_id = $1
    `, [agentId])
  }
}

async function recordPreBootProcess(h: Harness, agentId: string, sessionId: string, bootTime: number): Promise<void> {
  const oldTime = new Date(bootTime - 10_000).toISOString()
  const adapter = h.service.getAdapter()
  // Reused PID is intentional: the kernel boot boundary, not kill(pid, 0), proves that
  // this recorded process is gone. It must not be confused with today's process of that PID.
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('UPDATE sessions SET pid = ?, process_start_time = ?, host_id = ? WHERE id = ?')
      .run(process.pid, oldTime, hostname(), sessionId)
    adapter.requireSqlite().prepare('UPDATE terminal_bindings SET created_at = ? WHERE agent_id = ?').run(oldTime, agentId)
  } else {
    await adapter.requirePostgres().query('UPDATE sessions SET pid = $1, process_start_time = $2, host_id = $3 WHERE id = $4',
      [process.pid, oldTime, hostname(), sessionId])
    await adapter.requirePostgres().query('UPDATE terminal_bindings SET created_at = $1 WHERE agent_id = $2', [oldTime, agentId])
  }
}

// One statement on either engine; `?` placeholders become `$n` for Postgres.
async function runSql(h: Harness, sql: string, params: unknown[]): Promise<void> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(sql).run(...params)
  } else {
    let n = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++n}`), params)
  }
}

// Every machine with uid 501 names its default tmux socket identically, so only the reservation's
// recorded machine identity can tell whose server lifetime it belonged to.
const SHARED_SOCKET = '/private/tmp/tmux-501/default'

function sharedSocketRunner(serverStart: number): TmuxRunner {
  const normal = paneRunner([PANE, OTHER_PANE])
  return (args) => {
    if (args.includes('#{socket_path}')) return { status: 0, stdout: SHARED_SOCKET, stderr: '' }
    if (args.includes('#{start_time}')) return { status: 0, stdout: String(serverStart / 1000), stderr: '' }
    return normal(args)
  }
}

// An expired agent in another workspace whose unreplaced transport_dead binding still names
// OTHER_PANE on the shared socket path, recorded by `machineId` and last seen at `lastSeenAt`.
async function seedForeignWorkspaceReservation(h: Harness, machineId: string, lastSeenAt: number): Promise<void> {
  await h.service.upsertWorkspaceAsync({ id: 'other-workspace', title: 'other', paths: ['/tmp/other'] })
  const owner = await h.service.registerAgentInstance({ workspaceId: 'other-workspace', family: 'antigravity', roles: ['dev'], sessionId: 'reservation-owner-session' })
  const normalProcesses = (h.service as any).options.processLister
  // This historical reservation was originally created by its actual provider, before the
  // modeled server lifetime ended. Do not seed it by borrowing the current Claude process.
  ;(h.service as any).options.processLister = (root: number) => processTable(root).map(row => row.pid === process.pid ? { ...row, command: 'antigravity' } : row)
  try {
  await h.service.startRuntimeSessionAsync({ workspaceId: 'other-workspace', agentId: owner.id, sessionId: 'reservation-owner-session', primaryPaneId: OTHER_PANE })
  } finally { (h.service as any).options.processLister = normalProcesses }
  await runSql(h, 'UPDATE sessions SET host_machine_id = ? WHERE id = ?', [machineId, 'reservation-owner-session'])
  await runSql(h, 'UPDATE sessions SET pid = ?, process_start_time = ?, started_at = ? WHERE id = ?',
    [2_147_483_000, new Date(lastSeenAt).toISOString(), new Date(lastSeenAt).toISOString(), 'reservation-owner-session'])
  await runSql(h, "UPDATE terminal_bindings SET status = 'transport_dead', tmux_socket_path = ?, created_at = ?, last_heartbeat_at = ? WHERE agent_id = ?",
    [SHARED_SOCKET, new Date(lastSeenAt).toISOString(), new Date(lastSeenAt).toISOString(), owner.id])
  await setAgentStatus(h, owner.id, 'expired')
}

// Mirrors expireBoundDeadAgents for one agent, including the exit reason that marks the expiry.
async function reapBoundDeadSession(h: Harness, agentId: string, sessionId: string, exitReason: string): Promise<void> {
  const adapter = h.service.getAdapter()
  const now = new Date().toISOString()
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    db.prepare("UPDATE agent_instances SET status = 'expired', expires_at = ?, exit_reason = ? WHERE id = ?").run(now, exitReason, agentId)
    db.prepare("UPDATE sessions SET agent_id = NULL, status = 'detached', updated_at = ? WHERE id = ?").run(now, sessionId)
    db.prepare("UPDATE terminal_bindings SET status = 'transport_dead', updated_at = ? WHERE agent_id = ?").run(now, agentId)
  } else {
    const pool = adapter.requirePostgres()
    await pool.query("UPDATE agent_instances SET status = 'expired', expires_at = $1, exit_reason = $2 WHERE id = $3", [now, exitReason, agentId])
    await pool.query("UPDATE sessions SET agent_id = NULL, status = 'detached', updated_at = $1 WHERE id = $2", [now, sessionId])
    await pool.query("UPDATE terminal_bindings SET status = 'transport_dead', updated_at = $1 WHERE agent_id = $2", [now, agentId])
  }
}

async function countAgents(h: Harness): Promise<number> {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    return (adapter.requireSqlite().prepare('SELECT COUNT(*) as n FROM agent_instances WHERE workspace_id = ?').get(h.workspaceId) as { n: number }).n
  }
  const result = await adapter.requirePostgres().query<{ n: string }>('SELECT COUNT(*) as n FROM agent_instances WHERE workspace_id = $1', [h.workspaceId])
  return Number(result.rows[0]?.n ?? 0)
}

export {
  countAgents,
  semanticDisabled,
  PANE,
  LOCAL_MACHINE,
  FOREIGN_MACHINE,
  OTHER_PANE,
  PANE_ROOT_PID,
  IN_PANE_PID,
  processTable,
  paneRunner,
  pathTabsRunner,
  mcpCall,
  toolPayload,
  openTransport,
  callTool,
  registeredAgentId,
  withHarness,
  createIdentityHarnessSuite,
  structuredCheckpoint,
  seedVictim,
  mint,
  expireAgent,
  setAgentStatus,
  removeIdentityBinding,
  removeRuntimeSession,
  setBindingStatus,
  makeBindingLegacyOnly,
  recordPreBootProcess,
  runSql,
  SHARED_SOCKET,
  sharedSocketRunner,
  seedForeignWorkspaceReservation,
  reapBoundDeadSession
}
export type { Harness }
