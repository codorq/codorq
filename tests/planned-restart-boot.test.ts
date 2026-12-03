import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService, AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import {
  writeRestartManifest,
  readRestartManifest,
  listPendingRestartManifestWorkspaceIds,
  type RestartManifestEntry
} from '../src/core/restart-manifest.js'
import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { partialMemoryConfig } from './support/memory-db.js'
import {
  assertCompleteRuntimeForPendingRestart,
  type PlannedRestartBootRecoveryOutcome
} from '../src/core/planned-restart-boot.js'

import { installRestartProcessFixtures, registerRestartProcessFixture, restartPaneRootPid } from './support/restart-process-fixture.js'

installRestartProcessFixtures()

async function mcpCall(base: string, sessionId: string | null, id: number, name: string, args: Record<string, unknown>) {
  const response = await fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      // A keep-alive socket the server has already closed fails the next POST with 'fetch failed'.
      Connection: 'close',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {})
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id,
      method: name === 'initialize' ? name : 'tools/call',
      params: name === 'initialize' ? args : { name, arguments: args }
    })
  })
  const raw = await response.text()
  const payload = raw.startsWith('event: message')
    ? JSON.parse((raw.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').slice(6))
    : JSON.parse(raw)
  if (payload.error) throw new Error(JSON.stringify(payload.error))
  return { payload, sessionId: response.headers.get('mcp-session-id') || sessionId }
}

function toolPayload(response: { payload: any }): any {
  const parsed = JSON.parse(response.payload.result.content[0].text)
  return parsed.kind === 'inline' ? parsed.data : parsed
}

// Task 8c0ead77: everything below the boot caller already shipped in 4b15c039 and is covered by
// tests/planned-restart-web.test.ts through the operator routes. What is unique here is that the
// PRODUCTION boot sequence, startWebServer, reaches that machinery by itself. So these tests drive
// startWebServer and never call the recovery service directly: a test that called it directly would
// pass even if the boot wiring were deleted, which is the failure this task exists to prevent.

function entry(overrides: Partial<RestartManifestEntry> = {}): RestartManifestEntry {
  return {
    slotId: 'slot-boot',
    callsign: 'cx-boot',
    family: 'codex',
    roles: ['dev'],
    cwd: '/tmp/boot-a',
    priorAgentId: 'codex-boot-a',
    priorSessionId: 'session-boot-a',
    tmuxSessionName: 'tns-boot',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 0,
    tmuxPaneId: '%900031',
    isLead: false,
    ...overrides
  }
}

function paneLine(pane: { paneId: string; sessionName: string; windowIndex: number; paneIndex: number }, command: string): string {
  // A shell root and its injected provider child exist before drain and after launch.
  return `${pane.paneId}\t${pane.sessionName}\t${pane.windowIndex}\t${pane.paneIndex}\ttitle\t/tmp\t${command}\t${restartPaneRootPid(pane.paneIndex)}\t0`
}

/** Records every tmux call so a test can prove a normal boot performed no pane work at all. */
function recordingRunner(panes: Array<{ paneId: string; sessionName: string; windowIndex: number; paneIndex: number }>) {
  const calls: string[] = []
  const submittedCommands: string[] = []
  let pendingInput = ''
  let bufferText = ''
  let launched = false
  const launchedPanes = new Set<string>()
  const wakeSubmittedPanes = new Set<string>()
  const familyFor = (pane: (typeof panes)[number]) => pane.sessionName === 'codorq-four-role'
    ? ['claude', 'codex', 'agy', 'opencode'][pane.paneIndex]! : 'codex'
  const runner: TmuxRunner = (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'has-session') return { status: 0, stdout: '', stderr: '' }
    if (args[0] === 'list-panes') {
      if (args.includes(IDENTITY_PANE_FORMAT)) return {
        status: 0, stderr: '',
        stdout: panes.map((pane) => `${pane.paneId}|${pane.windowIndex}|${pane.paneIndex}|${restartPaneRootPid(pane.paneIndex)}|0|${pane.sessionName}`).join('\n') + '\n'
      }
      if (args.includes('-F') && args[args.length - 1] === '#{pane_id}') {
        return { status: 0, stdout: panes.map((pane) => pane.paneId).join('\n') + '\n', stderr: '' }
      }
      if (args.includes('-F')) return { status: 0, stdout: panes.map((pane) => paneLine(pane, familyFor(pane))).join('\n') + '\n', stderr: '' }
      return { status: 0, stdout: panes.map((pane) => pane.paneId).join('\n') + '\n', stderr: '' }
    }
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_current_command}') {
      const target = String(args[args.indexOf('-t') + 1] || '')
      const pane = panes.find(pane => target === pane.paneId || target === `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`)
      return { status: 0, stdout: pane ? `${familyFor(pane)}\n` : 'bash\n', stderr: '' }
    }
    if (args[0] === 'display-message' && args.at(-1) === '#{cursor_y}') {
      return { status: 0, stdout: '0\n', stderr: '' }
    }
    if (args[0] === 'display-message' && ['#{pane_pid}', '#{pane_id}|#{pane_pid}'].includes(String(args.at(-1)))) {
      const target = String(args[args.indexOf('-t') + 1] || '')
      const pane = panes.find(pane => target === pane.paneId || target === `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`)
      return pane ? { status: 0, stdout: args.at(-1) === '#{pane_pid}'
        ? String(restartPaneRootPid(pane.paneIndex)) : `${pane.paneId}|${restartPaneRootPid(pane.paneIndex)}`, stderr: '' }
        : { status: 1, stdout: '', stderr: 'fixture pane missing' }
    }
    if (args[0] === 'capture-pane') {
      const target = String(args[args.indexOf('-t') + 1] || '')
      const pane = panes.find(pane => target === pane.paneId || target === `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`)
      if (pane && wakeSubmittedPanes.has(pane.paneId)) return { status: 0, stdout: `› ${AUTOMATED_WAKE_PROMPT}\n\n• Working (1s · esc to interrupt)\n\n› \n`, stderr: '' }
      // Codex ownership checks require its actual composer marker and footer, not Claude's ❯.
      if (pane && familyFor(pane) === 'codex' && launchedPanes.has(pane.paneId)) {
        return { status: 0, stdout: `› ${pendingInput}\n\n? for shortcuts\n`, stderr: '' }
      }
      return { status: 0, stdout: pendingInput ? `❯ ${pendingInput}\n` : launched ? '❯\n' : '$\n', stderr: '' }
    }
    if (args[0] === 'set-buffer') {
      bufferText = String(args[args.length - 1] || '')
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'paste-buffer') {
      pendingInput += bufferText
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'send-keys' && args.includes('C-u')) {
      pendingInput = ''
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'send-keys' && args.includes('C-m')) {
      submittedCommands.push(pendingInput)
      const submittedWake = pendingInput === AUTOMATED_WAKE_PROMPT
      pendingInput = ''
      launched = true
      const target = String(args[args.indexOf('-t') + 1] || '')
      const pane = panes.find(pane => target === pane.paneId || target === `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`)
      if (pane) {
        launchedPanes.add(pane.paneId)
        if (submittedWake) wakeSubmittedPanes.add(pane.paneId)
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  registerRestartProcessFixture(runner, () => panes.map(pane => ({ ...pane, family: familyFor(pane), providerPid: launchedPanes.has(pane.paneId) ? process.pid : process.ppid })))
  return { runner, calls, submittedCommands }
}

async function withDataDir<T>(dataDir: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.CODORQ_DIR
  process.env.CODORQ_DIR = dataDir
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = previous
  }
}

async function newService(dataDir: string, runner: TmuxRunner) {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    dataDir,
    tmuxRunner: runner,
    semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, vectorWeight: 0.7, ftsWeight: 0.3, commandTimeoutMs: 8000, httpTimeoutMs: 8000 }
  })
  return { db, service }
}

test('standalone runtime entrypoints fail closed while planned restart recovery is pending', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tns-boot-topology-'))
  try {
    assert.doesNotThrow(() => assertCompleteRuntimeForPendingRestart('mcp-http', dataDir))
    writeRestartManifest({
      workspaceId: 'ws-topology',
      fleetRevision: 'fleet-topology',
      restartGeneration: 1,
      capturedAt: new Date().toISOString(),
      entries: [entry()]
    }, dataDir)

    for (const entrypoint of ['mcp-http', 'web'] as const) {
      assert.throws(
        () => assertCompleteRuntimeForPendingRestart(entrypoint, dataDir),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, new RegExp(`standalone ${entrypoint}`))
          assert.match(error.message, /ws-topology/)
          assert.match(error.message, /npm run up/)
          assert.match(error.message, /MCP, Web, and Channel transport/)
          return true
        }
      )
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a normal boot with no manifest performs no recovery, no tmux pane work, and no workspace mutation', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tns-boot-clean-'))
  const { runner, calls, submittedCommands } = recordingRunner([])
  const { db, service } = await newService(dataDir, runner)
  try {
    const workspaceId = 'ws-boot-clean'
    await service.upsertWorkspace({ id: workspaceId, title: 'Clean boot', paths: ['/tmp/boot-clean'] })
    const before = await service.getWorkspaceByIdAsync(workspaceId)

    let outcomes: PlannedRestartBootRecoveryOutcome[] | undefined
    const runtime = await withDataDir(dataDir, () => startWebServer({
      host: '127.0.0.1',
      port: 0,
      db,
      startIdleWakeTimer: false,
      tmuxRunner: runner,
      onBootRestartRecovery: (result) => { outcomes = result }
    }))
    try {
      assert.deepEqual(outcomes, [], 'a boot with no manifest recovers nothing')
      // The strongest statement available: boot touched no pane at all, so it cannot have
      // launched, bound, or rebound anything.
      assert.deepEqual(submittedCommands, [], 'no command may be submitted on a normal boot')
      assert.equal(
        calls.filter((call) => call.startsWith('new-session') || call.startsWith('split-window') || call.startsWith('send-keys')).length,
        0,
        'no pane may be created or driven on a normal boot'
      )
      const after = await service.getWorkspaceByIdAsync(workspaceId)
      assert.equal(after?.status, before?.status, 'workspace status must be untouched by a normal boot')
      assert.deepEqual(listPendingRestartManifestWorkspaceIds(dataDir), [], 'no manifest is created by booting')
    } finally {
      await runtime.close()
    }
  } finally {
    db.close?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

async function bootRuntime(dataDir: string, db: MemoryDb, runner: TmuxRunner) {
  let outcomes: PlannedRestartBootRecoveryOutcome[] | undefined
  const runtime = await withDataDir(dataDir, () => startWebServer({
    host: '127.0.0.1',
    port: 0,
    db,
    startIdleWakeTimer: false,
    tmuxRunner: runner,
    onBootRestartRecovery: (result) => { outcomes = result }
  }))
  return { runtime, outcomes: () => outcomes }
}

/**
 * The real sequence, not a shortcut: drain through the operator prepare route on one runtime, stop
 * it, then boot a second runtime against the same data directory. Writing the manifest by hand
 * would skip what the drain does to the sessions, and the single-use lease is only spent when a
 * session that was marked planned_offline is restarted, so a hand-written manifest quietly tests a
 * different path than a real restart takes.
 */
async function drainThroughPrepareRoute(input: {
  dataDir: string
  db: MemoryDb
  runner: TmuxRunner
  workspaceId: string
  manifest: unknown
}) {
  const { runtime } = await bootRuntime(input.dataDir, input.db, input.runner)
  try {
    const prepare = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/prepare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: input.workspaceId, dataDir: input.dataDir, manifest: input.manifest, checkpointTimeoutMs: 1 })
    })
    assert.equal(prepare.status, 200, 'the drain must succeed before a restart can be rehearsed')
  } finally {
    await runtime.close()
  }
}

test('boot detects a pending manifest, recovers the slot through the production path, and is idempotent on the next boot', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tns-boot-recover-'))
  const panes = [{ paneId: '%900031', sessionName: 'tns-boot', windowIndex: 0, paneIndex: 0 }]
  const { runner, submittedCommands } = recordingRunner(panes)
  const { db, service } = await newService(dataDir, runner)
  try {
    const workspaceId = 'ws-boot-recover'
    const priorSessionId = 'session-boot-recover'
    await service.upsertWorkspace({ id: workspaceId, title: 'Boot recovery', paths: ['/tmp/boot-a'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: priorSessionId })
    const originalSession = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: priorSessionId,
      primaryPaneId: '%900031',
      tmuxSessionName: 'tns-boot',
      primaryWindowIndex: 0
    })

    await drainThroughPrepareRoute({
      dataDir,
      db,
      runner,
      workspaceId,
      manifest: {
        workspaceId,
        fleetRevision: 'fleet-boot-1',
        restartGeneration: 1,
        capturedAt: new Date().toISOString(),
        entries: [entry({ priorAgentId: agent.id, priorSessionId })]
      }
    })
    assert.deepEqual(listPendingRestartManifestWorkspaceIds(dataDir), [workspaceId], 'the drain leaves a pending manifest')
    const commandsAfterDrain = submittedCommands.length

    // The restart itself: a fresh runtime comes up against the same data directory.
    const first = await bootRuntime(dataDir, db, runner)
    try {
      const outcomes = first.outcomes()
      assert.equal(outcomes?.length, 1, 'boot must find and act on the pending manifest')
      const outcome = outcomes![0]
      assert.equal(outcome.workspaceId, workspaceId)
      assert.equal(outcome.error, undefined, 'recovery must not error')
      assert.deepEqual(outcome.result?.failed, [], 'the exact-match slot must restore')
      assert.deepEqual(outcome.result?.restoredSlotIds, ['slot-boot'])
      assert.equal(outcome.result?.dispatchGate.canResume, true, 'dispatch reopens once every required slot is back')
      const recoveredSession = await service.getRuntimeSessionByIdAsync(priorSessionId)
      assert.equal(recoveredSession?.pid, process.pid, 'dispatch resumes only after the launched process is verified')
      assert.match(
        recoveredSession?.processStartTime || '',
        /^\d{4}-\d{2}-\d{2}T/,
        'the verified process generation stores its OS process start time'
      )
      assert.notEqual(
        recoveredSession?.startedAt,
        originalSession.startedAt,
        'the reused conversation records a fresh process-generation start time'
      )
      assert.equal(
        readRestartManifest(workspaceId, dataDir)?.entries.some((candidate) => candidate.slotId === 'slot-boot') ?? false,
        false,
        'a completed recovery spends that slot lease'
      )
      assert.equal(submittedCommands.length, commandsAfterDrain + 1, 'exactly one launch command reaches the pane')
      assert.ok(
        (submittedCommands.at(-1) || '').includes(`resume ${priorSessionId}`),
        'managed recovery must resume the exact captured conversation instead of launching a new one'
      )
    } finally {
      await first.runtime.close()
    }

    // AC3: booting again against the same data directory must add nothing.
    const agentsAfterFirst = (await service.listRegisteredAgentsAsync(workspaceId)).map((candidate) => candidate.id).sort()
    const sessionsAfterFirst = (db.getAdapter().requireSqlite()
      .prepare('SELECT id FROM sessions WHERE workspace_id = ? ORDER BY id')
      .all(workspaceId) as Array<{ id: string }>).map((row) => row.id)
    const commandsAfterFirst = submittedCommands.length

    const second = await bootRuntime(dataDir, db, runner)
    try {
      assert.deepEqual(second.outcomes(), [], 'the second boot finds no pending manifest')
      assert.equal(submittedCommands.length, commandsAfterFirst, 'no second launch command')
      assert.deepEqual(
        (await service.listRegisteredAgentsAsync(workspaceId)).map((candidate) => candidate.id).sort(),
        agentsAfterFirst,
        'no duplicate agent identities'
      )
      assert.deepEqual(
        (db.getAdapter().requireSqlite()
          .prepare('SELECT id FROM sessions WHERE workspace_id = ? ORDER BY id')
          .all(workspaceId) as Array<{ id: string }>).map((row) => row.id),
        sessionsAfterFirst,
        'no duplicate sessions'
      )
    } finally {
      await second.runtime.close()
    }
  } finally {
    db.close?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('real boot restores lead, dev, reviewer, and QA slots with their exact conversations and process generations', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tns-boot-four-role-'))
  const panes = [0, 1, 2, 3].map((paneIndex) => ({
    paneId: `%${41 + paneIndex}`,
    sessionName: 'codorq-four-role',
    windowIndex: 0,
    paneIndex
  }))
  const { runner, calls, submittedCommands } = recordingRunner(panes)
  const { db, service } = await newService(dataDir, runner)
  try {
    const workspaceId = 'ws-boot-four-role'
    await service.upsertWorkspace({ id: workspaceId, title: 'Four-role recovery', paths: ['/tmp/four-role'] })
    const slots = [
      { slotId: 'lead', family: 'claude', roles: ['lead', 'dev'] as const, isLead: true },
      { slotId: 'dev', family: 'codex', roles: ['dev'] as const, isLead: false },
      { slotId: 'reviewer', family: 'antigravity', roles: ['reviewer'] as const, isLead: false },
      { slotId: 'qa', family: 'opencode', roles: ['qa'] as const, isLead: false }
    ]
    const agents = []
    for (const [index, slot] of slots.entries()) {
      const sessionId = `conversation-${slot.slotId}`
      const agent = await service.registerAgentInstance({
        workspaceId,
        family: slot.family,
        roles: [...slot.roles],
        sessionId,
        ...(slot.isLead ? { claimLeadIfMissing: true } : {})
      })
      await service.startRuntimeSessionAsync({
        workspaceId,
        agentId: agent.id,
        sessionId,
        primaryPaneId: panes[index].paneId,
        tmuxSessionName: panes[index].sessionName,
        primaryWindowIndex: 0
      })
      agents.push({ ...slot, agent, sessionId, pane: panes[index] })
    }
    await service.setWorkspaceLeadAsync({
      workspaceId,
      agentId: agents[0].agent.id,
      actorAgentId: 'operator'
    })
    const leadBefore = await service.getWorkspaceByIdAsync(workspaceId)
    assert.equal(leadBefore?.leadAgentId, agents[0].agent.id)
    const assignedTask = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Recovered Codex wake probe',
      status: 'ready',
      metadata: {
        workspaceId,
        assignedAgentId: agents[1].agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['wake once after recovery'],
        testPlan: ['age heartbeat and run the production scheduler tick']
      }
    })

    await drainThroughPrepareRoute({
      dataDir,
      db,
      runner,
      workspaceId,
      manifest: {
        workspaceId,
        fleetRevision: 'fleet-four-role-1',
        restartGeneration: 1,
        capturedAt: new Date().toISOString(),
        entries: agents.map(({ slotId, family, roles, isLead, agent, sessionId, pane }) => entry({
          slotId,
          family,
          callsign: agent.displayName,
          roles: [...roles],
          priorAgentId: agent.id,
          priorSessionId: sessionId,
          tmuxSessionName: pane.sessionName,
          tmuxWindowIndex: pane.windowIndex,
          tmuxPaneIndex: pane.paneIndex,
          tmuxPaneId: pane.paneId,
          isLead
        }))
      }
    })
    const commandsAfterDrain = submittedCommands.length
    const boot = await bootRuntime(dataDir, db, runner)
    try {
      assert.deepEqual(boot.outcomes()?.[0]?.result?.restoredSlotIds.sort(), slots.map(({ slotId }) => slotId).sort())
      assert.equal(boot.outcomes()?.[0]?.result?.dispatchGate.canResume, true)
      const workspace = await service.getWorkspaceByIdAsync(workspaceId)
      assert.deepEqual([workspace?.leadAgentId, workspace?.leadState], [agents[0].agent.id, 'locked'])
      const expectedResumeSyntax: Record<string, string> = {
        codex: 'resume',
        claude: '--resume',
        antigravity: '--conversation',
        opencode: '--session'
      }
      for (const { agent, family, sessionId, roles } of agents) {
        const recovered = await service.getRuntimeSessionByIdAsync(sessionId)
        assert.equal(recovered?.agentId, agent.id)
        assert.equal(recovered?.pid, process.pid)
        assert.match(recovered?.processStartTime || '', /^\d{4}-\d{2}-\d{2}T/)
        assert.deepEqual((await service.getAgentInstanceByIdAsync(agent.id))?.roles, [...roles])
        assert.ok(submittedCommands.slice(commandsAfterDrain).some((command) =>
          command.includes(`${expectedResumeSyntax[family]} ${sessionId}`)
        ))
      }

      const mcp = await startMcpHttpServer(
        service,
        { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
        { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
      )
      try {
        const base = `http://${mcp.host}:${mcp.port}${mcp.path}`
        const initialized = await mcpCall(base, null, 1, 'initialize', {
          protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'restart-rehearsal', version: '1' }
        })
        const lead = agents[0]
        const unverified = toolPayload(await mcpCall(base, initialized.sessionId, 2, 'session_start', {
          workspaceId, agentId: lead.agent.id, sessionId: lead.sessionId,
          primaryPaneId: lead.pane.paneId, tmuxSessionName: lead.pane.sessionName, primaryWindowIndex: 0
        }))
        assert.equal(unverified.error, 'agent_attach_refused', 'restored identity ids alone do not authenticate a new transport')
        // The recovered pane's hook proves process ownership before binding its new MCP transport.
        const minted = await service.mintIdentityProofAsync({
          workspaceId, agentId: lead.agent.id, hookSessionId: lead.sessionId,
          tmuxPaneId: lead.pane.paneId, callerPid: process.pid
        })
        assert.ok(minted.ok, JSON.stringify(minted))
        const adopted = toolPayload(await mcpCall(base, initialized.sessionId, 3, 'identity_adopt', {
          workspaceId, agentId: lead.agent.id, proof: minted.proof
        }))
        assert.equal(adopted.ok, true, JSON.stringify(adopted))
        const prompted = toolPayload(await mcpCall(base, initialized.sessionId, 4, 'workspace_agent_prompt', {
          workspaceId, agentIds: [agents[1].agent.id], prompt: 'c', dryRun: true
        }))
        assert.deepEqual(prompted.refused, [], 'the restored lead transport remains authorized to prompt a recovered peer')
        assert.deepEqual(prompted.simulated, [agents[1].agent.id])
      } finally {
        await mcp.close()
      }

      const codex = agents[1]
      const stale = new Date(Date.now() - 20 * 60_000).toISOString()
      db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?')
        .run(stale, stale, codex.sessionId)
      db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, codex.agent.id)
      db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?')
        .run(stale, stale, codex.agent.id)
      ;(service as any).pendingAcks.clear()
      ;(service as any).pendingWakeTargets.clear()
      ;(service as any).wakeAcknowledgements.clear()
      ;(service as any).options.wakeAssignedNotClaimedTimeoutMs = 1
      const wakeStart = submittedCommands.length
      const wakeCallStart = calls.length
      await (service as any).runIdleWakeTick()
      await new Promise((resolve) => setTimeout(resolve, 5))
      await (service as any).runIdleWakeTick()
      const wakeCommands = submittedCommands.slice(wakeStart)
      const taskAfterWake = await service.getTaskByIdAsync(assignedTask.id)
      assert.equal(
        wakeCommands.filter((command) => command === AUTOMATED_WAKE_PROMPT).length,
        1,
        `the recovered stale Codex session must receive exactly one autonomous scheduler wake: ${JSON.stringify({ wakeCommands, wakeCalls: calls.slice(-20), metadata: taskAfterWake?.metadata })}`
      )
      assert.equal(wakeCommands.length, 1, 'recovery submits exactly one total autonomous wake')
      assert.equal(calls.slice(wakeCallStart).filter(call => call.startsWith('send-keys ') && / (?:C-m|Enter)$/.test(call)).length,
        1, 'recovery sends exactly one Enter for that wake')
      assert.equal(wakeCommands.includes('c'), false, 'the recovery must not depend on an operator-typed c')
      assert.equal(taskAfterWake?.metadata?.assignedAgentId, codex.agent.id)
      assert.equal((await service.getRuntimeSessionByIdAsync(codex.sessionId))?.pid, process.pid)
      assert.equal((await service.getAgentInstanceByIdAsync(codex.agent.id))?.id, codex.agent.id)
    } finally {
      await boot.runtime.close()
    }
  } finally {
    db.close?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a slot whose pane no longer matches stays gated: boot holds dispatch and leaves an operator decision', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tns-boot-mismatch-'))
  // The pane the drain recorded is %900031. Between drain and boot it is gone and %900099 occupies those
  // coordinates instead, so the exact-pane evidence the recovery lease requires is absent.
  const panes = [{ paneId: '%900031', sessionName: 'tns-boot', windowIndex: 0, paneIndex: 0 }]
  const { runner, submittedCommands } = recordingRunner(panes)
  const { db, service } = await newService(dataDir, runner)
  try {
    const workspaceId = 'ws-boot-mismatch'
    const priorSessionId = 'session-boot-mismatch'
    await service.upsertWorkspace({ id: workspaceId, title: 'Boot mismatch', paths: ['/tmp/boot-a'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: priorSessionId })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: priorSessionId,
      primaryPaneId: '%900031',
      tmuxSessionName: 'tns-boot',
      primaryWindowIndex: 0
    })
    await drainThroughPrepareRoute({
      dataDir,
      db,
      runner,
      workspaceId,
      manifest: {
        workspaceId,
        fleetRevision: 'fleet-boot-1',
        restartGeneration: 1,
        capturedAt: new Date().toISOString(),
        entries: [entry({ priorAgentId: agent.id, priorSessionId })]
      }
    })
    const commandsAfterDrain = submittedCommands.length

    // The pane identity changes across the restart.
    panes[0] = { paneId: '%900099', sessionName: 'tns-boot', windowIndex: 0, paneIndex: 0 }

    const booted = await bootRuntime(dataDir, db, runner)
    try {
      const outcomes = booted.outcomes()
      assert.equal(outcomes?.length, 1)
      const result = outcomes![0].result
      assert.ok(result, 'a mismatch still produces a recovery result rather than throwing')
      assert.deepEqual(result!.restoredSlotIds, [], 'a mismatched slot must not be restored')
      // A pane that no longer matches is an operator decision, not a crash: the runtime cannot tell
      // a moved pane from a hostile one, so it records a gate and waits. This is the AC4
      // "recovery progress/operator decisions" half.
      assert.equal(
        result!.operatorGates.length + result!.failed.length,
        1,
        'the mismatch is surfaced to the operator rather than silently skipped'
      )
      assert.equal(result!.dispatchGate.canResume, false, 'dispatch must not reopen while a required slot is unrecovered')
      assert.equal((await service.getWorkspaceByIdAsync(workspaceId))?.status, 'draining', 'the workspace stays draining for the operator')
      assert.equal(submittedCommands.length, commandsAfterDrain, 'no command may be launched into an unverified pane')
      // The lease is not spent by a failure, so the operator can still retry through the routes.
      assert.ok(
        readRestartManifest(workspaceId, dataDir)?.entries.some((candidate) => candidate.slotId === 'slot-boot'),
        'an unrecovered slot keeps its lease for an operator decision'
      )
    } finally {
      await booted.runtime.close()
    }
  } finally {
    db.close?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('listPendingRestartManifestWorkspaceIds ignores staging files and a missing directory', () => {
  assert.deepEqual(
    listPendingRestartManifestWorkspaceIds(join(tmpdir(), `tns-boot-absent-${Date.now()}`)),
    [],
    'a data directory with no restart-manifests directory is the normal case, not an error'
  )

  const dataDir = mkdtempSync(join(tmpdir(), 'tns-boot-listing-'))
  try {
    writeRestartManifest({
      workspaceId: 'ws-listing-b',
      fleetRevision: 'fleet-1',
      restartGeneration: 1,
      capturedAt: new Date().toISOString(),
      entries: [entry()]
    }, dataDir)
    writeRestartManifest({
      workspaceId: 'ws-listing-a',
      fleetRevision: 'fleet-1',
      restartGeneration: 1,
      capturedAt: new Date().toISOString(),
      entries: [entry()]
    }, dataDir)
    // A crash between writeFileSync and renameSync leaves this behind; it is not a manifest.
    const dir = join(dataDir, 'restart-manifests')
    writeFileSync(join(dir, 'ws-half-written.json.writing'), '{}', 'utf-8')

    assert.deepEqual(
      listPendingRestartManifestWorkspaceIds(dataDir),
      ['ws-listing-a', 'ws-listing-b'],
      'only complete manifests are listed, in a stable order'
    )
    assert.ok(readdirSync(dir).includes('ws-half-written.json.writing'), 'the staging file is left alone, not deleted')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('boot recovery completes before the execution scheduler is armed, so a due plan cannot dispatch into a half-restored fleet', async () => {
  // Finding 9b410777: the first implementation ran recovery AFTER startExecutionScheduler, which
  // arms a 10-second interval immediately and whose launch path does not consult workspace draining
  // state. A recovery lasting longer than one tick could therefore let a due plan register an agent
  // and launch a process while the fleet was still half-restored, which AC4 forbids. Ordering is the
  // only thing preventing that, so the ordering itself is what this asserts.
  const dataDir = mkdtempSync(join(tmpdir(), 'tns-boot-order-'))
  const panes = [{ paneId: '%900031', sessionName: 'tns-boot', windowIndex: 0, paneIndex: 0 }]
  const { runner } = recordingRunner(panes)
  const { db, service } = await newService(dataDir, runner)
  try {
    const workspaceId = 'ws-boot-order'
    const priorSessionId = 'session-boot-order'
    await service.upsertWorkspace({ id: workspaceId, title: 'Boot order', paths: ['/tmp/boot-a'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: priorSessionId })
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: priorSessionId,
      primaryPaneId: '%900031',
      tmuxSessionName: 'tns-boot',
      primaryWindowIndex: 0
    })
    await drainThroughPrepareRoute({
      dataDir,
      db,
      runner,
      workspaceId,
      manifest: {
        workspaceId,
        fleetRevision: 'fleet-boot-1',
        restartGeneration: 1,
        capturedAt: new Date().toISOString(),
        entries: [entry({ priorAgentId: agent.id, priorSessionId })]
      }
    })

    const order: string[] = []
    const runtime = await withDataDir(dataDir, () => startWebServer({
      host: '127.0.0.1',
      port: 0,
      db,
      startIdleWakeTimer: false,
      tmuxRunner: runner,
      onBootRestartRecovery: () => { order.push('recovery') },
      onExecutionSchedulerStarted: () => { order.push('scheduler') }
    }))
    try {
      assert.deepEqual(
        order,
        ['recovery', 'scheduler'],
        'planned-restart recovery must finish before the execution scheduler is armed'
      )
    } finally {
      await runtime.close()
    }
  } finally {
    db.close?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
