process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService, EXPIRED_AGENT_REVIVAL_PROMPT } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

type TmuxPane = { name: string; win: number; pane: number }

// Provider-process proof is shown only while the agent registers, so every later
// expired/stale/fresh delivery scenario still sees the same tmux evidence as before.
async function newService(tmux: TmuxPane) {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => provider.familyOf(target) === 'claude' })
  const provider = providerProcessFixture([{ id: namespacedPaneId(tmux.pane), session: tmux.name, family: 'claude', index: tmux.pane, window: tmux.win }])
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      calls.push([...args])
      const evidence = provider.starting ? provider.evidence(args) : null
      if (evidence) return evidence
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  provider.bindStartup(service)
  return { db, service, calls }
}

async function registerBoundAgent(
  service: MemoryService,
  wsId: string,
  session: string,
  tmux: TmuxPane
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: session })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    primaryWindowIndex: tmux.win,
    primaryPaneId: namespacedPaneId(tmux.pane)
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    tmuxWindowIndex: tmux.win,
    tmuxPaneIndex: tmux.pane
  })
  return agent
}

function withChannelStateDir(): { dir: string; restore: () => void } {
  const previous = process.env.CODORQ_CHANNEL_STATE_DIR
  const dir = join(tmpdir(), `codorq-agent-prompt-stale-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  process.env.CODORQ_CHANNEL_STATE_DIR = dir
  return {
    dir,
    restore: () => {
      if (previous === undefined) delete process.env.CODORQ_CHANNEL_STATE_DIR
      else process.env.CODORQ_CHANNEL_STATE_DIR = previous
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function writeChannelState(
  dir: string,
  name: string,
  state: { workspaceId: string; agentId: string; sessionId: string; tmuxPane: string }
): void {
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ watchPid: 1, ...state }))
}

function expireAgent(db: Awaited<ReturnType<typeof createTestMemoryDb>>, agentId: string): void {
  const staleIso = new Date(Date.now() - 20 * 60 * 1000).toISOString()
  db.raw().prepare(`
    UPDATE sessions
    SET last_heartbeat_at = ?,
        updated_at = ?
    WHERE agent_id = ?
  `).run(staleIso, staleIso, agentId)
  db.raw().prepare(`
    UPDATE agent_instances
    SET status = 'expired', updated_at = ?
    WHERE id = ?
  `).run(staleIso, agentId)
}

// Fake tmux runner for the AC1/AC2 binding self-heal tests: reports a live pane whose
// tmux session name differs from what the binding/caller was told (simulating a tmux
// session rename), and fails paste-buffer specifically for the stale session name so a
// "can't find session" TmuxCommandFailed surfaces exactly like the real bug repro.
function makeStaleSessionRunner(calls: string[][], opts: {
  paneId: string
  liveSessionName: string
  windowIndex: number
  paneIndex: number
  staleSessionName: string
}) {
  // The pane runs Claude Code (pane_current_command below), so it renders Claude's composer.
  const capturePane = createPaneCaptureStub({ claudeTargets: true })
  return (args: ReadonlyArray<string>) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: 'claude\n', stderr: '' }
    }
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: `${opts.paneId}\t${opts.liveSessionName}\t${opts.windowIndex}\t${opts.paneIndex}\ttns-\t/tmp\tclaude`,
        stderr: ''
      }
    }
    if (args[0] === 'paste-buffer') {
      const targetIndex = args.indexOf('-t')
      const target = targetIndex >= 0 ? args[targetIndex + 1] : ''
      if (target.startsWith(`${opts.staleSessionName}:`)) {
        return { status: 1, stdout: '', stderr: `can't find session: ${opts.staleSessionName}` }
      }
    }
    return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
  }
}

test('ensureTerminalBindingFromPaneEvidenceAsync prefers the live-resolved tmux session name over a stale caller-supplied one', async () => {
  const db = await createTestMemoryDb()
  const calls: string[][] = []
  try {
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      tmuxRunner: makeStaleSessionRunner(calls, {
        paneId: '%900042',
        liveSessionName: 'tns-renamed-session',
        windowIndex: 0,
        paneIndex: 3,
        staleSessionName: 'default'
      })
    })
    const wsId = 'ws-binding-self-heal'
    service.upsertWorkspace({ id: wsId, title: 'Binding self heal', paths: ['/tmp/ws-binding-self-heal'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-heal' })

    const binding = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-heal',
      primaryPaneId: '%900042',
      tmuxSessionName: 'default',
      tmuxWindowIndex: 0
    })

    assert.ok(binding, 'a binding is created from live pane evidence')
    assert.equal(binding?.tmuxSessionName, 'tns-renamed-session', 'the live-resolved session name wins over the stale caller-supplied one')
    assert.equal(binding?.tmuxPaneIndex, 3)
  } finally {
    await db.close()
  }
})

test('sendCheckInPromptAsync self-heals a terminal binding whose bound tmux session no longer exists', async () => {
  const db = await createTestMemoryDb()
  const calls: string[][] = []
  try {
    const provider = providerProcessFixture([{ id: '%900077', session: 'tns-renamed-session', family: 'claude', index: 5 }])
    const staleSessionRunner = makeStaleSessionRunner(calls, {
      paneId: '%900077',
      liveSessionName: 'tns-renamed-session',
      windowIndex: 0,
      paneIndex: 5,
      staleSessionName: 'tns-stale-session'
    })
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled,
      wakeAckTimeoutMs: 0,
      processLister: provider.processLister,
      processStartTimeReader: provider.processStartTimeReader,
      tmuxRunner: (args) => {
        const result = staleSessionRunner(args)
        return (provider.starting ? provider.evidence(args) : null) ?? result
      }
    })
    provider.bindStartup(service)
    const wsId = 'ws-stale-session-self-heal'
    service.upsertWorkspace({ id: wsId, title: 'Stale session self heal', paths: ['/tmp/ws-stale-session-self-heal'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-heal' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-heal',
      tmuxSessionName: 'tns-stale-session',
      primaryWindowIndex: 0,
      primaryPaneId: '%900077'
    })
    // startRuntimeSessionAsync already materializes a binding from the live pane evidence
    // (which this fake runner reports as 'tns-renamed-session'). Force the persisted binding
    // back to the stale session name to model the real-world case: the binding was correct
    // when created, then the underlying tmux session was renamed out from under it.
    db.raw().prepare(`
      UPDATE terminal_bindings SET tmux_session_name = ? WHERE agent_id = ? AND workspace_id = ?
    `).run('tns-stale-session', agent.id, wsId)
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    // The binding is healed from the runtime session's live pane before delivery, so the wake
    // never reaches the stale session name.
    const first = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: false })
    assert.deepEqual(first.refused, [], 'the wake is not refused once the binding heals before delivery')
    assert.deepEqual(first.sent, [agent.id])
    assert.equal(calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-stale-session:0.5')), false, 'nothing is pasted into the stale session')
    assert.ok(calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-renamed-session:0.5')), 'the wake is pasted into the live-resolved pane')

    const healed = await service.getTerminalBinding(agent.id, wsId)
    assert.equal(healed?.tmuxSessionName, 'tns-renamed-session', 'the binding is repaired to the live-resolved session name')

    calls.length = 0
    const second = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: false })
    assert.deepEqual(second.refused, [], 'the next wake attempt succeeds against the self-healed binding')
    assert.deepEqual(second.sent, [agent.id])
  } finally {
    await db.close()
  }
})

test('workspace_agent_prompt refuses an expired (stale-heartbeat) agent target instead of pasting into its stale binding', async () => {
  const state = withChannelStateDir()
  const tmux = { name: 'tns-codorq-prompt-stale', win: 0, pane: 1 }
  const { db, service, calls } = await newService(tmux)
  try {
    const wsId = 'ws-prompt-stale'
    service.upsertWorkspace({ id: wsId, title: 'Prompt stale target', paths: ['/tmp/ws-prompt-stale'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-stale', tmux)

    // Expire the agent identity: its lastHeartbeatAt derives from the active
    // session's updated_at, so age the session (and agent row) well past the
    // 10-minute heartbeat TTL while leaving the binding row 'live' and the
    // agent status 'active'. Use a TZ-correct ISO-8601 (UTC) timestamp:
    // SQLite's naive datetime('now', ...) strings parse as LOCAL time in JS,
    // so the fixture's apparent age would depend on the runner's timezone.
    const staleIso = new Date(Date.now() - 20 * 60 * 1000).toISOString()
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?,
          updated_at = ?
      WHERE agent_id = ?
    `).run(staleIso, staleIso, dev.id)
    db.raw().prepare(`
      UPDATE agent_instances
      SET updated_at = ?
      WHERE id = ?
    `).run(staleIso, dev.id)
    writeChannelState(state.dir, 'dev', {
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-stale',
      tmuxPane: 'tns-codorq-prompt-stale:0.1'
    })
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [dev.id], prompt: 'c', dryRun: false })

    assert.deepEqual(result.sent, [], 'a stale/expired target must not be reported as sent')
    assert.equal(result.refused.length, 1, 'the stale target is refused')
    assert.equal(result.refused[0].agentId, dev.id)
    assert.match(result.refused[0].reason, /stale_identity/, 'refusal diagnostic identifies the stale evidence')
    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer').length,
      0,
      'no terminal injection is attempted against a stale/expired binding target'
    )
  } finally {
    await db.close()
    state.restore()
  }
})

test('workspace_agent_prompt still delivers to a fresh, occupant-confirmed agent target', async () => {
  const tmux = { name: 'tns-codorq-prompt-fresh', win: 0, pane: 2 }
  const { db, service, calls } = await newService(tmux)
  try {
    const wsId = 'ws-prompt-fresh'
    service.upsertWorkspace({ id: wsId, title: 'Prompt fresh target', paths: ['/tmp/ws-prompt-fresh'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-fresh', tmux)
    calls.length = 0

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [dev.id], prompt: 'c', dryRun: false })

    assert.deepEqual(result.refused, [], 'a fresh, current target is not refused')
    assert.deepEqual(result.sent, [dev.id], 'a fresh target receives the prompt')
    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer').length,
      1,
      'exactly one wake paste is injected for a fresh, current target'
    )
  } finally {
    await db.close()
  }
})

test('workspace_agent_prompt sends a revival nudge to an expired agent whose pane occupancy is confirmed by channel-state evidence', async () => {
  const state = withChannelStateDir()
  const tmux = { name: 'tns-codorq-prompt-expired-revival', win: 0, pane: 6 }
  const { db, service, calls } = await newService(tmux)
  try {
    const wsId = 'ws-prompt-expired-revival'
    service.upsertWorkspace({ id: wsId, title: 'Prompt expired revival', paths: ['/tmp/ws-prompt-expired-revival'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-expired-revival', tmux)

    expireAgent(db, dev.id)
    writeChannelState(state.dir, 'dev', {
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-expired-revival',
      tmuxPane: 'tns-codorq-prompt-expired-revival:0.6'
    })
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [dev.id], prompt: 'c', dryRun: false })

    assert.deepEqual(result.refused, [], 'occupancy-confirmed expired target is not refused')
    assert.deepEqual(result.sent, [dev.id], 'the expired target receives the revival nudge')
    const pasteCalls = calls.filter((c) => c[0] === 'paste-buffer')
    assert.equal(pasteCalls.length, 1, 'exactly one wake paste is injected for the revival nudge')
    const setBufferCalls = calls.filter((c) => c[0] === 'set-buffer')
    assert.ok(
      setBufferCalls.some((c) => c.includes(EXPIRED_AGENT_REVIVAL_PROMPT)),
      'the revival nudge uses the distinct low-privilege revival prompt, not a generic wake prompt'
    )
  } finally {
    await db.close()
    state.restore()
  }
})

test('workspace_agent_prompt still refuses an expired agent target with no occupancy evidence', async () => {
  const tmux = { name: 'tns-codorq-prompt-expired-no-evidence', win: 0, pane: 7 }
  const { db, service, calls } = await newService(tmux)
  try {
    const wsId = 'ws-prompt-expired-no-evidence'
    service.upsertWorkspace({ id: wsId, title: 'Prompt expired no evidence', paths: ['/tmp/ws-prompt-expired-no-evidence'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-expired-no-evidence', tmux)

    expireAgent(db, dev.id)
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [dev.id], prompt: 'c', dryRun: false })

    assert.deepEqual(result.sent, [], 'an expired target with no occupancy evidence is never reported as sent')
    assert.equal(result.refused.length, 1, 'the expired target is refused')
    assert.equal(result.refused[0].agentId, dev.id)
    assert.equal(result.refused[0].reason, 'agent_status_expired', 'the original refusal reason is unchanged')
    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer').length,
      0,
      'no terminal injection is attempted without confirmed occupancy evidence'
    )
  } finally {
    await db.close()
  }
})
