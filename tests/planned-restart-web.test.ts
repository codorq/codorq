import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { plannedRestartTmuxExecutor } from '../src/web/server.js'
import { writeRestartManifest, readRestartManifest, type RestartManifestEntry } from '../src/core/restart-manifest.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { buildAgentLaunchCommand } from '../src/terminal/command-builder.js'
import { partialMemoryConfig } from './support/memory-db.js'

import { installRestartProcessFixtures, registerRestartProcessFixture, restartPaneRootPid } from './support/restart-process-fixture.js'

installRestartProcessFixtures()

function entry(overrides: Partial<RestartManifestEntry> = {}): RestartManifestEntry {
  return {
    slotId: 'slot-a',
    callsign: 'cx-restart-a',
    family: 'codex',
    roles: ['dev'],
    cwd: '/tmp/restart-a',
    priorAgentId: 'codex-restart-a',
    priorSessionId: 'session-restart-a',
    tmuxSessionName: 'tns-restart-a',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 0,
    tmuxPaneId: '%900001',
    isLead: false,
    ...overrides
  }
}

function paneLine(pane: { paneId: string; sessionName: string; windowIndex: number; paneIndex: number }, launched = false): string {
  return `${pane.paneId}\t${pane.sessionName}\t${pane.windowIndex}\t${pane.paneIndex}\ttitle\t/tmp\t${launched ? 'node' : 'bash'}\t${launched ? process.pid : 0}\t0`
}

test('planned restart tmux executor creates, verifies, binds, and launches a missing pane', async () => {
  const panes = new Map<string, { paneId: string; sessionName: string; windowIndex: number; paneIndex: number }>()
  const calls: string[] = []
  let launched = false
  const runner: TmuxRunner = (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'has-session') return { status: 1, stdout: '', stderr: 'missing' }
    if (args[0] === 'new-session') {
      panes.set('0', { paneId: '%900001', sessionName: 'tns-restart-a', windowIndex: 0, paneIndex: 0 })
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'list-panes') {
      const rows = [...panes.values()]
      if (args.includes('-F') && args[args.length - 1] === '#{pane_id}') {
        return { status: 0, stdout: rows.map((pane) => pane.paneId).join('\n') + '\n', stderr: '' }
      }
      if (args.includes('-F')) return { status: 0, stdout: rows.map((pane) => paneLine(pane, launched)).join('\n') + '\n', stderr: '' }
      return { status: 0, stdout: rows.map((pane) => pane.paneId).join('\n') + '\n', stderr: '' }
    }
    if (args[0] === 'send-keys' && args.includes('C-m')) launched = true
    return { status: 0, stdout: '', stderr: '' }
  }
  const starts: unknown[] = []
  const service = {
    createTerminalBinding: async () => ({}),
    startRuntimeSessionAsync: async (input: unknown) => { starts.push(input); return { pid: process.pid } }
  } as any
  const executor = plannedRestartTmuxExecutor(service, 'ws-restart', 'fleet-1', 1, runner)
  const action = { kind: 'create_pane', slotId: 'slot-a', tmuxSessionName: 'tns-restart-a', tmuxWindowIndex: 0, tmuxPaneIndex: 0, isLead: false } as const
  const created = await executor.createPane(action, entry())
  assert.equal(created.paneId, '%900001')
  await executor.bindBeforeStart({ kind: 'bind_before_start', slotId: 'slot-a', paneId: '%900001', tmuxSessionName: 'tns-restart-a', tmuxWindowIndex: 0, tmuxPaneIndex: 0, isLead: false }, entry({ launchRecipe: 'printf REVIEW_ONLY_SENTINEL' }))
  assert.equal(starts.length, 1)
  assert.match(calls.join('\n'), /new-session/)
  assert.match(calls.join('\n'), /send-keys -t %900001/)
  assert.doesNotMatch(calls.join('\n'), /REVIEW_ONLY_SENTINEL/)
})

test('planned restart tmux executor fails closed for non-contiguous or missing-session coordinates', async () => {
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'has-session') return { status: 1, stdout: '', stderr: 'missing' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const executor = plannedRestartTmuxExecutor({ startRuntimeSessionAsync: async () => ({}) } as any, 'ws-restart', 'fleet-1', 1, runner)
  await assert.rejects(
    () => executor.createPane({ kind: 'create_pane', slotId: 'slot-a', tmuxSessionName: 'tns-restart-a', tmuxWindowIndex: 1, tmuxPaneIndex: 2, isLead: false }, entry()),
    /requires_existing_tmux_coordinates/
  )

  const existingRunner: TmuxRunner = (args) => {
    if (args[0] === 'has-session') return { status: 0, stdout: '', stderr: '' }
    if (args[0] === 'list-panes') return {
      status: 0,
      stdout: '%900001\ttns-restart-a\t0\t0\ttitle\t/tmp\tbash\t123\t0\n%900003\ttns-restart-a\t0\t2\ttitle\t/tmp\tbash\t123\t0\n',
      stderr: ''
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const existingExecutor = plannedRestartTmuxExecutor({ startRuntimeSessionAsync: async () => ({}) } as any, 'ws-restart', 'fleet-1', 1, existingRunner)
  await assert.rejects(
    () => existingExecutor.createPane({ kind: 'create_pane', slotId: 'slot-a', tmuxSessionName: 'tns-restart-a', tmuxWindowIndex: 0, tmuxPaneIndex: 1, isLead: false }, entry()),
    /requires_contiguous_tmux_pane/
  )
})

test('planned restart tmux executor never reports a missing verified target as restored', async () => {
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'list-panes') return { status: 0, stdout: '', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const starts: unknown[] = []
  const executor = plannedRestartTmuxExecutor({ startRuntimeSessionAsync: async (input: unknown) => { starts.push(input); return {} } } as any, 'ws-restart', 'fleet-1', 1, runner)
  await assert.rejects(
    () => executor.bindBeforeStart({ kind: 'bind_before_start', slotId: 'slot-a', paneId: '%missing', tmuxSessionName: 'tns-restart-a', tmuxWindowIndex: 1, tmuxPaneIndex: 0, isLead: false }, entry()),
    /restart_launch_target_missing_or_mismatched/
  )
  assert.equal(starts.length, 0, 'missing target is rejected before consuming the recovery lease or binding an identity')
})

test('planned restart POST routes validate their operator payloads before any recovery work', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
  try {
    const prepare = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/prepare`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({})
    })
    assert.equal(prepare.status, 400)
    const apply = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({})
    })
    assert.equal(apply.status, 400)
    const missing = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId: 'tns-missing-restart-workspace' })
    })
    assert.equal(missing.status, 404)
  } finally {
    await runtime.close()
    await db.close()
  }
})

test('planned restart POST apply returns durable failed-slot evidence through the injected tmux runner', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-restart-web-'))
  const previousDir = process.env.CODORQ_DIR
  process.env.CODORQ_DIR = dataDir
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const workspaceId = 'tns-web-restart-failure'
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'has-session') return { status: 1, stdout: '', stderr: 'missing' }
    if (args[0] === 'new-session') return { status: 1, stdout: '', stderr: 'injected failure' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false, tmuxRunner: runner })
  // Written after boot on purpose (task 8c0ead77): boot now recovers a manifest that is already
  // pending, so a manifest present before startWebServer would be attempted by the boot path and
  // this route would then see an operator gate instead of the first failure. This test is about the
  // operator apply route, so the manifest starts pending only once the runtime is up.
  writeRestartManifest({
    workspaceId,
    fleetRevision: 'fleet-1',
    restartGeneration: 1,
    capturedAt: new Date().toISOString(),
    entries: [entry({ slotId: 'slot-failure', tmuxSessionName: 'tns-missing-restart', tmuxPaneIndex: 0, tmuxPaneId: '%900009' })]
  }, dataDir)
  try {
    const response = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, dataDir, requiredSlotIds: ['slot-failure'] })
    })
    assert.equal(response.status, 200)
    const payload = await response.json() as { result: { failed: Array<{ slotId: string; reason: string }> } }
    assert.equal(payload.result.failed[0]?.slotId, 'slot-failure')
    assert.match(payload.result.failed[0]?.reason || '', /tmux new-session .*failed: injected failure/)
    assert.equal(readRestartManifest(workspaceId, dataDir)?.recoveryDecisions?.['slot-failure']?.decision, 'abort')
  } finally {
    await runtime.close()
    await db.close()
    if (previousDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = previousDir
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('planned restart routes rehearse stateful paste/Enter failures, explicit retries, and duplicate-free apply', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-restart-web-rehearsal-'))
  const previous = {
    dir: process.env.CODORQ_DIR,
    events: process.env.CODORQ_EVENTS_DIR,
    logs: process.env.CODORQ_LOGGING_DIR,
    logging: process.env.CODORQ_LOGGING_ENABLED
  }
  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_EVENTS_DIR = join(dataDir, 'events')
  process.env.CODORQ_LOGGING_DIR = join(dataDir, 'logs')
  process.env.CODORQ_LOGGING_ENABLED = 'true'
  const panes = new Map([['%900021', { paneId: '%900021', sessionName: 'tns-web-restart', windowIndex: 0, paneIndex: 0 }]])
  let failureMode: 'paste' | 'enter' | null = 'paste'
  let successfulEnters = 0
  let clearInputCount = 0
  let bufferText = ''
  let pendingInput = ''
  let launched = false
  const submittedCommands: string[] = []
  const calls: string[] = []
  const runner: TmuxRunner = (args) => {
    calls.push(args.join(' '))
    if (args[0] === 'has-session') return { status: 0, stdout: '', stderr: '' }
    if (args[0] === 'list-panes') {
      const rows = [...panes.values()]
      if (args.includes('#{pane_id}')) return { status: 0, stdout: rows.map((p) => p.paneId).join('\n') + '\n', stderr: '' }
      return { status: 0, stdout: rows.map((p) => `${p.paneId}\t${p.sessionName}\t${p.windowIndex}\t${p.paneIndex}\ttitle\t/tmp\t${launched ? 'node' : 'bash'}\t${restartPaneRootPid(p.paneIndex)}\t0`).join('\n') + '\n', stderr: '' }
    }
    if (args[0] === 'display-message' && ['#{pane_pid}', '#{pane_id}|#{pane_pid}'].includes(String(args.at(-1)))) {
      const target = String(args[args.indexOf('-t') + 1] || '')
      const pane = [...panes.values()].find(pane => target === pane.paneId || target === `${pane.sessionName}:${pane.windowIndex}.${pane.paneIndex}`)
      return pane ? { status: 0, stdout: args.at(-1) === '#{pane_pid}'
        ? String(restartPaneRootPid(pane.paneIndex)) : `${pane.paneId}|${restartPaneRootPid(pane.paneIndex)}`, stderr: '' }
        : { status: 1, stdout: '', stderr: 'fixture pane missing' }
    }
    if (args[0] === 'set-buffer') {
      bufferText = String(args[args.length - 1] || '')
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'paste-buffer' && failureMode === 'paste') {
      failureMode = 'enter'
      return { status: 1, stdout: '', stderr: 'injected paste failure' }
    }
    if (args[0] === 'paste-buffer') {
      pendingInput += bufferText
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'delete-buffer') return { status: 0, stdout: '', stderr: '' }
    if (args[0] === 'send-keys' && args.includes('C-u')) {
      clearInputCount += 1
      pendingInput = ''
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'send-keys' && args.includes('C-m') && failureMode === 'enter') {
      failureMode = null
      return { status: 1, stdout: '', stderr: 'injected enter failure' }
    }
    if (args[0] === 'send-keys' && args.includes('C-m')) {
      successfulEnters += 1
      submittedCommands.push(pendingInput)
      pendingInput = ''
      launched = true
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  registerRestartProcessFixture(runner, () => [...panes.values()].map(pane => ({ ...pane, family: 'codex' })))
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
  const workspaceId = 'tns-web-restart-rehearsal'
  const priorSessionId = 'tns-web-restart-session'
  await service.upsertWorkspace({ id: workspaceId, title: 'Web restart rehearsal', paths: ['/tmp/restart-a'] })
  const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: priorSessionId })
  await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: priorSessionId, primaryPaneId: '%900021', tmuxSessionName: 'tns-web-restart', primaryWindowIndex: 0 })
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false, tmuxRunner: runner })
  try {
    const manifest = {
      workspaceId,
      fleetRevision: 'fleet-1',
      restartGeneration: 1,
      capturedAt: new Date().toISOString(),
      entries: [entry({ slotId: 'slot-rehearsal', priorAgentId: agent.id, priorSessionId, tmuxSessionName: 'tns-web-restart', tmuxPaneId: '%900021', tmuxPaneIndex: 0 })]
    }
    const prepare = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/prepare`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, dataDir, manifest, checkpointTimeoutMs: 1 })
    })
    assert.equal(prepare.status, 200)
    const durableSnapshot = async () => ({
      agents: (await service.listRegisteredAgentsAsync(workspaceId)).map((candidate) => candidate.id).sort(),
      sessions: (db.getAdapter().requireSqlite().prepare('SELECT id FROM sessions WHERE workspace_id = ? ORDER BY id').all(workspaceId) as Array<{ id: string }>).map((row) => row.id),
      bindings: (await service.listTerminalBindings(workspaceId)).map((binding) => binding.id).sort(),
      paneCreateCalls: calls.filter((call) => call.startsWith('new-session ') || call.startsWith('split-window ')).length,
      leadAgentId: (await service.getWorkspaceByIdAsync(workspaceId))?.leadAgentId || null,
      leadState: (await service.getWorkspaceByIdAsync(workspaceId))?.leadState || null
    })
    const baselineSnapshot = await durableSnapshot()
    const expectedCommand = buildAgentLaunchCommand({ family: 'codex', model: agent.model, resumeId: priorSessionId, workspaceId, agentId: agent.id, codorqSessionId: priorSessionId, cwd: undefined })
    const first = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, dataDir, requiredSlotIds: ['slot-rehearsal'] })
    })
    assert.equal(first.status, 200)
    const firstPayload = await first.json() as { result: { failed: Array<{ slotId: string; reason: string }>; dispatchGate: { canResume: boolean } } }
    assert.equal(firstPayload.result.failed[0]?.slotId, 'slot-rehearsal')
    assert.match(firstPayload.result.failed[0]?.reason || '', /tmux paste-buffer .*failed \(exit 1\): injected paste failure/)
    assert.equal((await service.getRuntimeSessionByIdAsync(priorSessionId))?.status, 'planned_offline')
    const failedManifest = readRestartManifest(workspaceId, dataDir)
    assert.equal(failedManifest?.recoveryDecisions?.['slot-rehearsal']?.decision, 'abort')
    assert.equal(failedManifest?.entries.filter((candidate) => candidate.slotId === 'slot-rehearsal').length, 1)
    assert.equal((await service.listTerminalBindings(workspaceId)).filter((binding) => binding.agentId === agent.id && binding.status === 'stale').length, 1)
    assert.equal((await service.getWorkspaceByIdAsync(workspaceId))?.status, 'draining')
    assert.equal(firstPayload.result.failed.length, 1)
    assert.equal(firstPayload.result.dispatchGate.canResume, false)
    assert.deepEqual(await durableSnapshot(), baselineSnapshot, 'paste failure must not create extra durable identities or panes')

    const retry = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, slotId: 'slot-rehearsal', decision: 'retry' })
    })
    assert.equal(retry.status, 200)
    const second = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, dataDir, requiredSlotIds: ['slot-rehearsal'] })
    })
    assert.equal(second.status, 200)
    const secondPayload = await second.json() as { result: { failed: Array<{ slotId: string; reason: string }>; restoredSlotIds: string[]; dispatchGate: { canResume: boolean } } }
    assert.equal(secondPayload.result.failed[0]?.slotId, 'slot-rehearsal')
    assert.match(secondPayload.result.failed[0]?.reason || '', /restart_launch_delivery_failed/)
    assert.equal((await service.getRuntimeSessionByIdAsync(priorSessionId))?.status, 'planned_offline')
    assert.equal(secondPayload.result.dispatchGate.canResume, false)
    assert.equal(readRestartManifest(workspaceId, dataDir)?.entries.filter((candidate) => candidate.slotId === 'slot-rehearsal').length, 1)
    assert.equal(readRestartManifest(workspaceId, dataDir)?.recoveryDecisions?.['slot-rehearsal']?.decision, 'abort')
    assert.equal((await service.listTerminalBindings(workspaceId)).filter((binding) => binding.agentId === agent.id && binding.status === 'stale').length, 1)
    assert.equal((await service.getWorkspaceByIdAsync(workspaceId))?.status, 'draining')
    assert.deepEqual(await durableSnapshot(), baselineSnapshot, 'Enter failure must not create extra durable identities or panes')
    const retryAgain = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/decision`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, slotId: 'slot-rehearsal', decision: 'retry' })
    })
    assert.equal(retryAgain.status, 200)
    const third = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, dataDir, requiredSlotIds: ['slot-rehearsal'] })
    })
    assert.equal(third.status, 200, 'the retried manifest should recover the slot')
    const thirdPayload = await third.json() as { result: { failed: unknown[]; restoredSlotIds: string[]; dispatchGate: { canResume: boolean } } }
    assert.deepEqual(thirdPayload.result.failed, [])
    assert.deepEqual(thirdPayload.result.restoredSlotIds, ['slot-rehearsal'])
    assert.equal(thirdPayload.result.dispatchGate.canResume, true)
    assert.equal(readRestartManifest(workspaceId, dataDir)?.entries.some((candidate) => candidate.slotId === 'slot-rehearsal'), false, 'successful recovery consumes the slot lease')
    assert.ok(calls.filter((call) => call.startsWith('paste-buffer -p -b')).length >= 2)
    assert.ok(calls.filter((call) => call.startsWith('send-keys -t %900021')).length >= 2)
    assert.equal((await service.listRegisteredAgentsAsync(workspaceId)).filter((candidate) => candidate.id === agent.id).length, 1)
    assert.equal((await service.listTerminalBindings(workspaceId)).filter((binding) => binding.agentId === agent.id).length, 1)
    const sessionCount = db.getAdapter().requireSqlite().prepare('SELECT COUNT(*) AS count FROM sessions WHERE id = ?').get(priorSessionId) as { count: number }
    assert.equal(sessionCount.count, 1)
    assert.equal(successfulEnters, 1, 'only one Enter submission may succeed across retries')
    assert.equal(clearInputCount, 3, 'every attempt clears pending shell input before pasting')
    assert.equal(submittedCommands.length, 1)
    assert.ok(submittedCommands[0].trim().length > 0, 'the effective launch command must be non-empty')
    assert.deepEqual(submittedCommands, [expectedCommand], 'exactly the derived launch command must be submitted once')
    assert.equal((await service.getWorkspaceByIdAsync(workspaceId))?.status, 'active')
    const finalSnapshot = await durableSnapshot()
    assert.deepEqual(finalSnapshot.agents, baselineSnapshot.agents)
    assert.deepEqual(finalSnapshot.sessions, baselineSnapshot.sessions)
    assert.deepEqual(finalSnapshot.bindings, baselineSnapshot.bindings)
    assert.equal(finalSnapshot.paneCreateCalls, baselineSnapshot.paneCreateCalls)
    assert.deepEqual([finalSnapshot.leadAgentId, finalSnapshot.leadState], [baselineSnapshot.leadAgentId, baselineSnapshot.leadState])
    const fourth = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/restart/recovery/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, dataDir, requiredSlotIds: ['slot-rehearsal'] })
    })
    assert.equal(fourth.status, 200, 'an empty manifest remains an idempotent no-op')
    const fourthPayload = await fourth.json() as { result: { failed: unknown[]; restoredSlotIds: string[]; dispatchGate: { canResume: boolean } } }
    assert.deepEqual(fourthPayload.result.failed, [])
    assert.deepEqual(fourthPayload.result.restoredSlotIds, [])
    assert.equal(fourthPayload.result.dispatchGate.canResume, true)
    assert.deepEqual(await durableSnapshot(), finalSnapshot, 'idempotent apply must not add panes, sessions, agents, bindings, or lead state')
    assert.deepEqual(submittedCommands, [expectedCommand], 'idempotent apply must not submit another launch command')
    assert.equal(successfulEnters, 1, 'idempotent apply must not submit another Enter')
    assert.equal(clearInputCount, 3, 'idempotent apply must not touch pane input')
    assert.equal((await service.getRuntimeSessionByIdAsync(priorSessionId))?.status, 'active')
  } finally {
    await runtime.close()
    await db.close()
    if (previous.dir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = previous.dir
    if (previous.events === undefined) delete process.env.CODORQ_EVENTS_DIR
    else process.env.CODORQ_EVENTS_DIR = previous.events
    if (previous.logs === undefined) delete process.env.CODORQ_LOGGING_DIR
    else process.env.CODORQ_LOGGING_DIR = previous.logs
    if (previous.logging === undefined) delete process.env.CODORQ_LOGGING_ENABLED
    else process.env.CODORQ_LOGGING_ENABLED = previous.logging
    rmSync(dataDir, { recursive: true, force: true })
  }
})
