import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import type { MemoryConfig } from '../src/config.js'
import { createTestMemoryDb } from './support/memory-db.js'

// Task f97337d3: agent_register checked only the ids and session the caller passed, while the
// service went on to resolve pane, clean-exit, display-name and logical-label candidates of its
// own. A fresh transport naming nothing (or only a display name) reclaimed an expired identity,
// was bound to its session, and could overwrite its continuation checkpoint.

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

const VICTIM_PANE = '%7201'
const PANE_ROOT_PID = 72010
const IN_PANE_PID = 72011
// The provider is this live test process, so session_start can verify its family and lifetime;
// the in-pane caller is its child, as an MCP hook process runs under its CLI.
const processTable = () => [
  { pid: PANE_ROOT_PID, ppid: 1, command: 'zsh' },
  { pid: process.pid, ppid: PANE_ROOT_PID, command: 'claude' },
  { pid: IN_PANE_PID, ppid: process.pid, command: 'node' }
]

const paneRunner: TmuxRunner = (args: ReadonlyArray<string>) => {
  if (args[0] === 'list-panes') {
    if (args.includes(IDENTITY_PANE_FORMAT)) return { status: 0, stdout: `${VICTIM_PANE}|1|0|${PANE_ROOT_PID}|0|tns-reclaim`, stderr: '' }
    return { status: 0, stdout: `${VICTIM_PANE}\ttns-reclaim\t1\t0\tpane\t/tmp/ws\tclaude\t${PANE_ROOT_PID}\t0`, stderr: '' }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) {
    const paneId = args[args.indexOf('-t') + 1]
    return paneId === VICTIM_PANE
      ? { status: 0, stdout: `${PANE_ROOT_PID}\n`, stderr: '' }
      : { status: 1, stdout: '', stderr: `can't find pane: ${paneId}` }
  }
  return { status: 0, stdout: '', stderr: '' }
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

async function openTransport(base: string): Promise<string> {
  const init = await mcpCall(base, null, 1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' }
  })
  return init.sessionId as string
}

async function callTool(base: string, transportId: string, name: string, args: Record<string, unknown>) {
  const response = await mcpCall(base, transportId, 2, 'tools/call', { name, arguments: args })
  const payload = JSON.parse(response.json.result.content[0].text)
  return payload.data || payload
}

interface Harness {
  service: MemoryService
  base: string
  workspaceId: string
}

async function withHarness(dbEngine: MemoryConfig['dbEngine'], fn: (h: Harness) => Promise<void>): Promise<void> {
  const db = await createTestMemoryDb({ dbEngine })
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    tmuxRunner: paneRunner,
    processLister: processTable,
    processStartTimeReader: () => '2020-01-01T00:00:00.000Z'
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-implicit-reclaim-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const workspaceId = 'ws-reclaim'
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/ws-reclaim'] })
  try {
    await fn({ service, base: `http://${runtime.host}:${runtime.port}${runtime.path}`, workspaceId })
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

const structuredCheckpoint = (workspaceId: string, taskId: string) => ({
  workspaceId,
  trigger: 'pre_compact',
  activeTaskId: taskId,
  status: 'in_progress',
  nextSteps: [`continue ${taskId}`]
})

async function setAgentState(h: Harness, agentId: string, status: string, exitReason: string | null = null) {
  const adapter = h.service.getAdapter()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('UPDATE agent_instances SET status = ?, exit_reason = ? WHERE id = ?').run(status, exitReason, agentId)
  } else {
    await adapter.requirePostgres().query('UPDATE agent_instances SET status = $1, exit_reason = $2 WHERE id = $3', [status, exitReason, agentId])
  }
}

// Registered the way the SessionStart hook's CLI registers a pane, then lapsed: runtime session id =
// hook session id, terminal binding on the victim pane, a per-agent checkpoint, status expired.
async function seedExpiredVictim(h: Harness, exitReason: string | null = null) {
  const victim = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'victim-hook-session' })
  await h.service.startRuntimeSessionAsync({
    workspaceId: h.workspaceId,
    agentId: victim.id,
    sessionId: 'victim-hook-session',
    primaryPaneId: VICTIM_PANE,
    tmuxSessionName: 'tns-reclaim',
    primaryWindowIndex: 1
  })
  await h.service.captureCheckpoint({ ...structuredCheckpoint(h.workspaceId, 'victim-task'), actorAgentId: victim.id })
  await setAgentState(h, victim.id, 'expired', exitReason)
  return (await h.service.getAgentInstanceByIdAsync(victim.id))!
}

async function assertVictimUntouched(h: Harness, victim: { id: string; sessionId?: string | null }, agentCountBefore: number) {
  const after = await h.service.getAgentInstanceByIdAsync(victim.id)
  assert.equal(after?.status, 'expired', 'a refused reclaim must not reactivate the victim')
  assert.equal(after?.sessionId, victim.sessionId, 'a refused reclaim must not move the victim session')
  const checkpoint = await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victim.id })
  assert.equal(checkpoint?.activeTaskId, 'victim-task')
  const roster = await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })
  assert.equal(roster.length, agentCountBefore, 'a refused reclaim must not mint a replacement identity')
}

async function attemptCheckpointOverwrite(h: Harness, transport: string, victimId: string) {
  const payload = await callTool(h.base, transport, 'capture_checkpoint', {
    ...structuredCheckpoint(h.workspaceId, 'attacker-overwrite'),
    actorAgentId: victimId
  })
  assert.notEqual(payload.perAgentCheckpoint, 'written')
  const stored = await h.service.getLatestAgentCheckpoint({ workspaceId: h.workspaceId, agentId: victimId })
  assert.equal(stored?.activeTaskId, 'victim-task', 'an unverified transport must not overwrite the victim checkpoint')
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`logical-label reclaim does not give a fresh transport an expired identity; it registers fresh (${dbEngine})`, async () => {
    await withHarness(dbEngine, async (h) => {
      const victim = await seedExpiredVictim(h)
      const attacker = await openTransport(h.base)
      const registered = await callTool(h.base, attacker, 'agent_register', { workspaceId: h.workspaceId, family: 'claude', roles: ['dev'] })
      assert.equal(registered.ok, true, JSON.stringify(registered))
      assert.notEqual(registered.agentId, victim.id)
      const after = await h.service.getAgentInstanceByIdAsync(victim.id)
      assert.equal(after?.status, 'expired')
      assert.equal(after?.sessionId, victim.sessionId)
      await attemptCheckpointOverwrite(h, attacker, victim.id)
    })
  })

  for (const [mode, exitReason] of [['display-name', null], ['clean-exit', 'exit']] as const) {
    test(`${mode} reclaim of an expired identity is refused and changes nothing (${dbEngine})`, async () => {
      await withHarness(dbEngine, async (h) => {
        const victim = await seedExpiredVictim(h, exitReason)
        const agentCountBefore = (await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })).length
        const attacker = await openTransport(h.base)
        const registered = await callTool(h.base, attacker, 'agent_register', {
          workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], metadata: { displayName: victim.displayName }
        })
        assert.equal(registered.ok, false, JSON.stringify(registered))
        assert.equal(registered.error, 'agent_attach_refused')
        assert.equal(registered.agentId, victim.id)
        await assertVictimUntouched(h, victim, agentCountBefore)
        await attemptCheckpointOverwrite(h, attacker, victim.id)
      })
    })
  }

  test(`pane-derived reclaim of an expired identity is refused and changes nothing (${dbEngine})`, async () => {
    await withHarness(dbEngine, async (h) => {
      const victim = await seedExpiredVictim(h)
      const agentCountBefore = (await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })).length
      const attacker = await openTransport(h.base)
      const registered = await callTool(h.base, attacker, 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], primaryPaneId: VICTIM_PANE
      })
      assert.equal(registered.ok, false, JSON.stringify(registered))
      // Task 5ecd903c: the pane guard answers before the reclaim is even resolved, naming the
      // still-recoverable owner and its mint command instead of a bare attach refusal.
      assert.equal(registered.error, 'pane_identity_conflict')
      assert.equal(registered.authoritativeAgentId, victim.id)
      assert.equal(registered.conversationAgentId, null)
      await assertVictimUntouched(h, victim, agentCountBefore)
      await attemptCheckpointOverwrite(h, attacker, victim.id)
    })
  })

  test(`control: the transport that bound an identity still reclaims it after expiry (${dbEngine})`, async () => {
    await withHarness(dbEngine, async (h) => {
      const own = await openTransport(h.base)
      const first = await callTool(h.base, own, 'agent_register', { workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], sessionId: 'own-mcp-session' })
      assert.equal(first.ok, true, JSON.stringify(first))
      await setAgentState(h, first.agentId, 'expired')
      const again = await callTool(h.base, own, 'agent_register', { workspaceId: h.workspaceId, family: 'claude', roles: ['dev'] })
      assert.equal(again.ok, true, JSON.stringify(again))
      assert.equal(again.agentId, first.agentId)
      const checkpoint = await callTool(h.base, own, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'own-task'), actorAgentId: first.agentId })
      assert.equal(checkpoint.perAgentCheckpoint, 'written')
    })
  })

  test(`control: identity_adopt still recovers the expired identity after a refused reclaim (${dbEngine})`, async () => {
    await withHarness(dbEngine, async (h) => {
      const victim = await seedExpiredVictim(h)
      const attacker = await openTransport(h.base)
      const refused = await callTool(h.base, attacker, 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], metadata: { displayName: victim.displayName }
      })
      assert.equal(refused.error, 'agent_attach_refused')
      const minted = await h.service.mintIdentityProofAsync({
        workspaceId: h.workspaceId, agentId: victim.id, tmuxPaneId: VICTIM_PANE, hookSessionId: 'victim-hook-session', callerPid: IN_PANE_PID
      })
      assert.equal(minted.ok, true, JSON.stringify(minted))
      const owner = await openTransport(h.base)
      const adopted = await callTool(h.base, owner, 'identity_adopt', { workspaceId: h.workspaceId, agentId: victim.id, proof: (minted as any).proof })
      assert.equal(adopted.ok, true, JSON.stringify(adopted))
      const checkpoint = await callTool(h.base, owner, 'capture_checkpoint', { ...structuredCheckpoint(h.workspaceId, 'owner-task'), actorAgentId: victim.id })
      assert.equal(checkpoint.perAgentCheckpoint, 'written')
    })
  })

  test(`a reaped sessionless identity is refused to a fresh transport even when named by priorAgentId (${dbEngine})`, async () => {
    await withHarness(dbEngine, async (h) => {
      const victim = await seedExpiredVictim(h)
      const adapter = h.service.getAdapter()
      if (adapter.engine === 'sqlite') {
        adapter.requireSqlite().prepare("UPDATE agent_instances SET status = 'transport_dead', session_id = NULL WHERE id = ?").run(victim.id)
      } else {
        await adapter.requirePostgres().query("UPDATE agent_instances SET status = 'transport_dead', session_id = NULL WHERE id = $1", [victim.id])
      }
      const attacker = await openTransport(h.base)
      const refused = await callTool(h.base, attacker, 'agent_register', {
        workspaceId: h.workspaceId, family: 'claude', roles: ['dev'], priorAgentId: victim.id
      })
      assert.equal(refused.error, 'agent_attach_refused', JSON.stringify(refused))
      assert.equal((await h.service.getAgentInstanceByIdAsync(victim.id))?.status, 'transport_dead')
      await attemptCheckpointOverwrite(h, attacker, victim.id)
    })
  })

  test(`control: fresh registration and unclaimed active slots are unaffected (${dbEngine})`, async () => {
    await withHarness(dbEngine, async (h) => {
      const slot = await h.service.registerAgentInstance({ workspaceId: h.workspaceId, family: 'claude', roles: ['dev'] })
      assert.equal(slot.sessionId ?? null, null)
      const transport = await openTransport(h.base)
      const registered = await callTool(h.base, transport, 'agent_register', { workspaceId: h.workspaceId, family: 'claude', roles: ['dev'] })
      assert.equal(registered.ok, true, JSON.stringify(registered))
      assert.equal(registered.agentId, slot.id, 'an unclaimed active sessionless slot is still claimable')
      const other = await openTransport(h.base)
      const fresh = await callTool(h.base, other, 'agent_register', { workspaceId: h.workspaceId, family: 'codex', roles: ['dev'] })
      assert.equal(fresh.ok, true, JSON.stringify(fresh))
    })
  })
}
