import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import Database from 'better-sqlite3'
import { createTestMemoryDb } from './support/memory-db.js'

// Task a932afc2: a resumed Codex conversation keeps the session id of the identity it started
// under (A, old pane gone) while the pane it now runs in is owned by a recovery successor (B,
// own runtime session, transport_dead binding). The pane decides; A must not be selected.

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

const OLD_PANE = '%972201'
const PANE = '%972202'
const LEAD_PANE = '%972203'
const PANE_ROOT_PID: Record<string, number> = { [OLD_PANE]: 72010, [PANE]: 72020, [LEAD_PANE]: 72030 }
const PANE_INDEX: Record<string, number> = { [OLD_PANE]: 0, [PANE]: 1, [LEAD_PANE]: 2 }
const IN_PANE_PID = 72021
// Each declared pane has a shell root and a live, family-matching provider child. The generic
// Node row remains the hook caller, never the provider ownership proof.
const processTable = (rootPid?: number) => {
  const panes = [
    { root: 72010, provider: process.ppid, session: CONVERSATION_SESSION },
    { root: 72020, provider: process.pid, session: OWNER_SESSION }
  ].filter(pane => rootPid === undefined || pane.root === rootPid)
  return panes.flatMap(pane => [
    { pid: pane.root, ppid: 1, command: 'zsh' },
    { pid: pane.provider, ppid: pane.root, command: `codex resume ${pane.session}` },
    ...(pane.root === 72020 ? [{ pid: IN_PANE_PID, ppid: pane.provider, command: 'node' }] : [])
  ])
}

function paneRunner(paneIds: string[], serverStartedAtMs?: number): TmuxRunner {
  return (args: ReadonlyArray<string>) => {
    if (args[0] === 'list-sessions' && args.includes('#{start_time}')) {
      return serverStartedAtMs ? { status: 0, stdout: `${Math.floor(serverStartedAtMs / 1000)}\n`, stderr: '' } : { status: 1, stdout: '', stderr: 'no server running' }
    }
    if (args[0] === 'list-panes') {
      if (args.includes(IDENTITY_PANE_FORMAT)) return {
        status: 0, stderr: '',
        stdout: paneIds.map((paneId) => `${paneId}|1|${PANE_INDEX[paneId]}|${PANE_ROOT_PID[paneId]}|0|tns-own`).join('\n')
      }
      return { status: 0, stderr: '', stdout: paneIds.map((paneId) => `${paneId}\ttns-own\t1\t${PANE_INDEX[paneId]}\tpane\t/tmp/ws\tcodex\t${PANE_ROOT_PID[paneId]}\t0`).join('\n') }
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

async function mcpCall(base: string, sessionId: string | null, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}

async function openTransport(base: string): Promise<string> {
  return (await mcpCall(base, null, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).sessionId as string
}

async function callTool(base: string, transport: string, name: string, args: Record<string, unknown>) {
  return JSON.parse((await mcpCall(base, transport, 'tools/call', { name, arguments: args })).json.result.content[0].text)
}

async function exec(service: MemoryService, sql: { sqlite: string; postgres: string }, params: unknown[]) {
  const adapter = service.getAdapter()
  if (adapter.engine === 'sqlite') adapter.requireSqlite().prepare(sql.sqlite).run(...params)
  else await adapter.requirePostgres().query(sql.postgres, params)
}

interface Scenario {
  service: MemoryService
  base: string
  workspaceId: string
  conversationAgentId: string
  ownerAgentId: string
}

const CONVERSATION_SESSION = 'codex-thread-s1'
const OWNER_SESSION = 'runtime-session-s2'

// A: conversation S1, pane OLD_PANE (now gone), session row still active.
// B: runtime session S2 on PANE, expired the way the reaper leaves a dead bound process:
//    agent expired, session row detached with no agent, binding transport_dead.
async function withScenario(dbEngine: 'sqlite' | 'postgres', fn: (s: Scenario) => Promise<void>) {
  const db = await createTestMemoryDb({ dbEngine })
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    tmuxRunner: paneRunner([OLD_PANE, PANE]),
    processLister: processTable,
    processStartTimeReader: () => '2026-10-03T00:00:00.000Z'
  })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-pane-ownership-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const workspaceId = 'ws-pane-ownership'
  await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp/ws-pane-ownership'] })
  const register = async (sessionId: string, paneId: string) => {
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['backend_dev'], sessionId })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId, primaryPaneId: paneId, tmuxSessionName: 'tns-own', primaryWindowIndex: 1 })
    return agent.id
  }
  try {
    const conversationAgentId = await register(CONVERSATION_SESSION, OLD_PANE)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const ownerAgentId = await register(OWNER_SESSION, PANE)
    await exec(service, {
      sqlite: "UPDATE agent_instances SET status = 'expired' WHERE id = ?",
      postgres: "UPDATE agent_instances SET status = 'expired' WHERE id = $1"
    }, [ownerAgentId])
    await exec(service, {
      sqlite: "UPDATE sessions SET agent_id = NULL, status = 'detached' WHERE id = ?",
      postgres: "UPDATE sessions SET agent_id = NULL, status = 'detached' WHERE id = $1"
    }, [OWNER_SESSION])
    await exec(service, {
      sqlite: "UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = ?",
      postgres: "UPDATE terminal_bindings SET status = 'transport_dead' WHERE agent_id = $1"
    }, [ownerAgentId])
    ;(service as any).options.tmuxRunner = paneRunner([PANE])
    await fn({ service, base: `http://${runtime.host}:${runtime.port}${runtime.path}`, workspaceId, conversationAgentId, ownerAgentId })
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function agentIds(s: Scenario): Promise<string[]> {
  const all: Array<{ id: string }> = await (s.service as any).listAgentInstancesAsync(s.workspaceId)
  return all.map((agent) => agent.id).sort()
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`pane ownership, not the conversation session id, selects the Codex identity (${dbEngine})`, async () => {
    await withScenario(dbEngine, async (s) => {
      const before = await agentIds(s)
      const conversationBefore = await s.service.getAgentInstanceByIdAsync(s.conversationAgentId)

      const conflict = await s.service.findPaneOwnershipConflictAsync({
        workspaceId: s.workspaceId, tmuxPaneId: PANE, family: 'codex', sessionId: CONVERSATION_SESSION
      })
      assert.equal(conflict?.conversationAgentId, s.conversationAgentId)
      assert.equal(conflict?.paneOwnerAgentId, s.ownerAgentId)
      assert.equal(conflict?.authoritativeAgentId, s.ownerAgentId)
      assert.equal(conflict?.paneOwnerSessionId, OWNER_SESSION)
      assert.match(conflict!.message, new RegExp(`--agent-id ${s.ownerAgentId} --tmux-pane ${PANE} --session ${OWNER_SESSION}`))
      assert.equal(await s.service.findPaneOwnershipConflictAsync({
        workspaceId: s.workspaceId, tmuxPaneId: PANE, family: 'codex', sessionId: OWNER_SESSION
      }), null, 'the owner itself is not in conflict')

      await assert.rejects(
        s.service.registerAgentInstance({ workspaceId: s.workspaceId, family: 'codex', roles: ['backend_dev'], sessionId: CONVERSATION_SESSION, primaryPaneId: PANE }),
        /pane_identity_conflict/
      )

      const transport = await openTransport(s.base)
      const diagnosed = await callTool(s.base, transport, 'workspace_my_work', { workspaceId: s.workspaceId, agentId: s.conversationAgentId, tmuxPaneId: PANE })
      assert.equal(diagnosed.error, 'pane_identity_conflict', JSON.stringify(diagnosed))
      assert.equal(diagnosed.conversationAgentId, s.conversationAgentId)
      assert.equal(diagnosed.authoritativeAgentId, s.ownerAgentId)
      assert.equal((await callTool(s.base, transport, 'workspace_my_work', { workspaceId: s.workspaceId, agentId: s.conversationAgentId })).error, 'unbound_caller')

      const refused = await s.service.mintIdentityProofAsync({
        workspaceId: s.workspaceId, agentId: s.conversationAgentId, tmuxPaneId: PANE, hookSessionId: CONVERSATION_SESSION, callerPid: IN_PANE_PID
      })
      assert.equal(refused.ok, false)
      assert.deepEqual(await agentIds(s), before, 'no third identity')
      const conversationAfter = await s.service.getAgentInstanceByIdAsync(s.conversationAgentId)
      assert.equal(conversationAfter?.status, conversationBefore?.status)
      assert.equal(conversationAfter?.sessionId, CONVERSATION_SESSION)

      const proof = await s.service.mintIdentityProofAsync({
        workspaceId: s.workspaceId, agentId: s.ownerAgentId, tmuxPaneId: PANE, hookSessionId: OWNER_SESSION, callerPid: IN_PANE_PID
      })
      assert.ok(proof.ok, JSON.stringify(proof))
      const adopted = await callTool(s.base, transport, 'identity_adopt', { workspaceId: s.workspaceId, agentId: s.ownerAgentId, proof: proof.proof })
      assert.equal(adopted.ok, true, JSON.stringify(adopted))
      assert.equal(adopted.sessionId, OWNER_SESSION)
      assert.equal((await s.service.getTerminalBinding(s.ownerAgentId, s.workspaceId))?.status, 'live')
      assert.equal((await callTool(s.base, transport, 'workspace_my_work', { workspaceId: s.workspaceId, agentId: s.ownerAgentId })).data?.ok, true)
      assert.deepEqual(await agentIds(s), before, 'recovery reuses the owner identity')
    })
  })

  test(`a retired pane-moved identity is neither dispatchable nor reclaimed by its session (${dbEngine})`, async () => {
    await withScenario(dbEngine, async (s) => {
      assert.equal(await s.service.unregisterAgentInstanceAsync(s.conversationAgentId, 'pane_moved'), true)
      const retired = await s.service.getAgentInstanceByIdAsync(s.conversationAgentId)
      assert.equal(retired?.status, 'expired')
      const active = await s.service.listActiveAgentInstancesAsync(s.workspaceId)
      assert.equal(active.some((agent) => agent.id === s.conversationAgentId), false)
      const replacement = await s.service.mintIdentityProofAsync({
        workspaceId: s.workspaceId, agentId: s.conversationAgentId, tmuxPaneId: PANE, hookSessionId: CONVERSATION_SESSION, callerPid: IN_PANE_PID
      })
      assert.equal(replacement.ok, false)
      assert.equal(!replacement.ok && replacement.reason, 'pane_identity_conflict', 'a lapsed owner blocks a replacement identity')
      await assert.rejects(
        s.service.registerAgentInstance({ workspaceId: s.workspaceId, family: 'codex', roles: ['backend_dev'], sessionId: CONVERSATION_SESSION, primaryPaneId: PANE }),
        /pane_identity_conflict/
      )
      assert.equal((await s.service.getAgentInstanceByIdAsync(s.conversationAgentId))?.status, 'expired')
    })
  })

  // Review finding 197fdf2c: tmux reuses pane ids after a server restart, and a transport_dead
  // binding from an earlier pane lifetime never ages out. It must not outrank a newer identity.
  test(`a binding from before the tmux server restart does not own a reused pane id (${dbEngine})`, async () => {
    await withScenario(dbEngine, async (s) => {
      ;(s.service as any).options.tmuxRunner = paneRunner([PANE], Date.now() + 60_000)
      assert.equal(await s.service.findPaneOwnershipConflictAsync({
        workspaceId: s.workspaceId, tmuxPaneId: PANE, family: 'codex', sessionId: CONVERSATION_SESSION
      }), null, 'the owner held an earlier server\'s pane that merely shared this id')
      ;(s.service as any).options.tmuxRunner = paneRunner([PANE], Date.now() - 60 * 60_000)
      assert.equal((await s.service.findPaneOwnershipConflictAsync({
        workspaceId: s.workspaceId, tmuxPaneId: PANE, family: 'codex', sessionId: CONVERSATION_SESSION
      }))?.authoritativeAgentId, s.ownerAgentId, 'the same server lifetime keeps the owner')
    })
  })

  // QA finding c2ab43ee and review note 6177e437: where the conversation identity was last seen
  // elsewhere never outranks the pane owner, live or transport_dead.
  test(`the pane owner stays authoritative when the conversation identity is fresher elsewhere (${dbEngine})`, async () => {
    for (const ownerStatus of ['live', 'transport_dead'] as const) {
      await withScenario(dbEngine, async (s) => {
        ;(s.service as any).options.tmuxRunner = paneRunner([PANE], Date.now() - 60 * 60_000)
        const now = Date.now()
        const setBinding = (agentId: string, status: string, heartbeat: number) => exec(s.service, {
          sqlite: 'UPDATE terminal_bindings SET status = ?, last_heartbeat_at = ? WHERE agent_id = ?',
          postgres: 'UPDATE terminal_bindings SET status = $1, last_heartbeat_at = $2 WHERE agent_id = $3'
        }, [status, new Date(heartbeat).toISOString(), agentId])
        await setBinding(s.ownerAgentId, ownerStatus, now)
        await setBinding(s.conversationAgentId, 'live', now + 5_000)
        const conflict = await s.service.findPaneOwnershipConflictAsync({
          workspaceId: s.workspaceId, tmuxPaneId: PANE, family: 'codex', sessionId: CONVERSATION_SESSION
        })
        assert.equal(conflict?.authoritativeAgentId, s.ownerAgentId, ownerStatus)
        assert.equal(conflict?.conversationAgentId, s.conversationAgentId, ownerStatus)
      })
    }
  })

  // Live evidence 2026-10-01T17:00:02Z: a CLI registration naming the retired 346 rewrote the Codex
  // lead's runtime session to 346. A lapsed identity must not reclaim another agent's session.
  test(`a retired identity cannot reclaim another agent's live session (${dbEngine})`, async () => {
    await withScenario(dbEngine, async (s) => {
      const leadSession = 'lead-runtime-session'
      // This scenario introduces a third, live provider pane after the old pane disappeared.
      ;(s.service as any).options.tmuxRunner = paneRunner([PANE, LEAD_PANE])
      ;(s.service as any).options.processLister = (rootPid?: number) => rootPid === PANE_ROOT_PID[LEAD_PANE]
        ? [{ pid: PANE_ROOT_PID[LEAD_PANE], ppid: 1, command: 'zsh' },
          { pid: process.pid, ppid: PANE_ROOT_PID[LEAD_PANE], command: `codex resume ${leadSession}` }]
        : processTable(rootPid)
      const lead = await s.service.registerAgentInstance({ workspaceId: s.workspaceId, family: 'codex', roles: ['lead'], sessionId: leadSession })
      await s.service.startRuntimeSessionAsync({ workspaceId: s.workspaceId, agentId: lead.id, sessionId: leadSession, primaryPaneId: '%972203', tmuxSessionName: 'tns-own', primaryWindowIndex: 1 })
      assert.equal(await s.service.unregisterAgentInstanceAsync(s.conversationAgentId, 'pane_moved'), true)
      const before = await agentIds(s)

      await assert.rejects(
        s.service.registerAgentInstance({
          workspaceId: s.workspaceId, family: 'codex', roles: ['backend_dev'], sessionId: leadSession,
          metadata: { warmStartFrom: s.conversationAgentId }
        }),
        /session_owned_by_other_identity/
      )
      assert.equal((await s.service.getRuntimeSessionByIdAsync(leadSession))?.agentId, lead.id)
      const retired = await s.service.getAgentInstanceByIdAsync(s.conversationAgentId)
      assert.equal(retired?.status, 'expired')
      assert.notEqual(retired?.sessionId, leadSession)
      assert.equal((await s.service.getAgentInstanceByIdAsync(lead.id))?.sessionId, leadSession)
      assert.deepEqual(await agentIds(s), before)
    })
  })
}

const repo = fileURLToPath(new URL('../', import.meta.url))

function runNotifyStartup(conflict: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-notify-pane-'))
  try {
    for (const dir of ['scripts', 'dist', 'bin', 'state']) mkdirSync(join(root, dir), { recursive: true })
    copyFileSync(join(repo, 'scripts/codex-notify.mjs'), join(root, 'scripts/codex-notify.mjs'))
    cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
    writeFileSync(join(root, 'bin/tmux'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(root, 'bin/tmux'), 0o755)
    writeFileSync(join(root, 'dist/index.js'), `
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.TEST_CALLS, JSON.stringify(args) + '\\n')
if (args[0] === 'pane-identity-check') console.log(JSON.stringify({ ok: true, conflict: ${conflict} ? { conversationAgentId: 'codex-a', paneOwnerAgentId: 'codex-b', authoritativeAgentId: 'codex-b', message: 'pane belongs to codex-b' } : null }))
else if (args[0] === 'workspace-bootstrap') console.log(JSON.stringify({ bootstrap: { agents: [{ id: 'codex-a', family: 'codex', status: 'active', sessionId: 'thread-s1' }] } }))
else console.log('{}')
`)
    const payload = JSON.stringify({ type: 'startup', 'thread-id': 'thread-s1', cwd: root })
    const result = spawnSync(process.execPath, [join(root, 'scripts/codex-notify.mjs'), payload], {
      encoding: 'utf8', timeout: 20000,
      env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, TMUX: '/missing-codorq-notify-test,0,0', TMUX_PANE: '%900002',
        CODORQ_WORKSPACE_ID: 'ws-notify', CODORQ_AGENT_ROLES: 'backend_dev', CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), TEST_CALLS: join(root, 'calls.jsonl') }
    })
    assert.equal(result.status, 0, result.stderr)
    const calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])
    return { calls, stderr: result.stderr }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('notify startup defers to the pane owner instead of the thread id identity', () => {
  const { calls, stderr } = runNotifyStartup(true)
  const check = calls.find((args) => args[0] === 'pane-identity-check')!
  assert.equal(check[check.indexOf('--tmux-pane') + 1], '%900002')
  assert.equal(check[check.indexOf('--session') + 1], 'thread-s1')
  assert.equal(calls.some((args) => args[0] === 'workspace-bootstrap' || args[0] === 'agent-register'), false)
  assert.match(stderr, /pane_identity_conflict: pane belongs to codex-b/)
})

test('notify startup without a pane conflict keeps the session-matched identity', () => {
  const { calls } = runNotifyStartup(false)
  assert.equal(calls.some((args) => args[0] === 'workspace-bootstrap'), true)
  assert.equal(calls.some((args) => args[0] === 'agent-register'), false)
})

function cli(args: string[], dir: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, CODORQ_DIR: dir, CODORQ_DB_ENGINE: 'sqlite', NODE_ENV: 'test', TMUX_TMPDIR: dir }
  for (const key of ['TMUX', 'TMUX_PANE', 'CODORQ_WORKSPACE_ID', 'CODORQ_AGENT_ID', 'CODORQ_SESSION_ID']) delete env[key]
  return spawnSync('npx', ['tsx', 'src/index.ts', ...args], { cwd: repo, encoding: 'utf-8', env })
}

test('the agent-register CLI refuses a conversation session in a pane another identity owns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cq-pane-cli-'))
  try {
    assert.equal(cli(['workspace-upsert', '--id', 'ws-cli', '--title', 'WS', '--path', join(dir, 'proj')], dir).status, 0)
    const register = (session: string, pane?: string) =>
      cli(['agent-register', '--workspace', 'ws-cli', '--family', 'codex', '--roles', 'dev', '--session', session, ...(pane ? ['--primary-pane-id', pane] : [])], dir)
    const conversation = register('thread-s1')
    assert.equal(conversation.status, 0, conversation.stderr)
    const owner = register('runtime-s2')
    assert.equal(owner.status, 0, owner.stderr)
    const conversationId = JSON.parse(conversation.stdout).agent.id
    const ownerId = JSON.parse(owner.stdout).agent.id
    const sqlite = new Database(join(dir, 'memory.db'))
    const earlier = new Date(Date.now() - 60_000).toISOString()
    const now = new Date().toISOString()
    const bind = sqlite.prepare(`INSERT INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_pane_id, status, last_heartbeat_at, created_at, updated_at)
      VALUES (?, 'ws-cli', ?, ?, ?, ?, ?, ?, ?)`)
    bind.run('tb-conversation', conversationId, 'thread-s1', '%973301', 'live', now, now, now)
    bind.run('tb-owner', ownerId, 'runtime-s2', '%973302', 'transport_dead', earlier, earlier, earlier)
    sqlite.close()

    const check = cli(['pane-identity-check', '--workspace', 'ws-cli', '--family', 'codex', '--tmux-pane', '%973302', '--session', 'thread-s1'], dir)
    assert.equal(check.status, 0, check.stderr)
    assert.equal(JSON.parse(check.stdout).conflict?.authoritativeAgentId, ownerId)

    const moved = register('thread-s1', '%973302')
    assert.equal(moved.status, 1, moved.stdout + moved.stderr)
    const refusal = JSON.parse(moved.stdout)
    assert.equal(refusal.error, 'pane_identity_conflict')
    assert.equal(refusal.conflict.conversationAgentId, conversationId)
    assert.equal(refusal.conflict.paneOwnerAgentId, ownerId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
