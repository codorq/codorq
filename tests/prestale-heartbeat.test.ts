import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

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

type TmuxResult = { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }
type TmuxRunner = (args: ReadonlyArray<string>) => TmuxResult

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// Default presence TTL is 10 min; refresh margin defaults to 4 min, so anything
// older than ~6 min is "approaching expiry". 8 minutes is comfortably past that.
const AGED_MS = 8 * 60 * 1000

async function newService(opts: {
  tmuxRunner?: TmuxRunner
  preStaleHeartbeatDisabled?: boolean
  dataDir?: string
} = {}) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%900001', session: 'tns-codorq', family: 'claude', index: 1 }])
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    ...opts,
    processLister: () => {
      const rows = provider.processLister()
      if (provider.starting) return rows
      const observed = opts.tmuxRunner?.(['display-message', '-p', '-t', '%900001', '#{pane_current_command}'])
      const command = observed?.stdout.trim()
      // After setup, model the actual replacement foreground program too. A live
      // recorded client may sit behind a shell; vim/another provider is not that client.
      return command && command !== 'zsh' && command !== 'bash'
        ? rows.map(row => row.command === 'zsh' ? row : { ...row, command }) : rows
    },
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: args => {
      const observed = opts.tmuxRunner?.(args) ?? { status: 0, stdout: '', stderr: '' }
      if (provider.starting) return provider.evidence(args) ?? observed
      if (args[0] === 'list-panes') {
        const target = 'tns-codorq:0.1'
        const probe = opts.tmuxRunner?.(['display-message', '-p', '-t', target, '#{pane_current_command}'])
        if (probe?.status === 0) return provider.evidence(args)!
      }
      return observed.status === 0 ? provider.evidence(args) ?? observed : observed
    }
  })
  provider.bindStartup(service)
  providers.set(service, provider)
  return { db, service }
}

function paneAliveRunner(calls: string[][], alive: boolean): TmuxRunner {
  return (args) => {
    calls.push([...args])
    if (args[0] === 'display-message') {
      if (alive && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
      return alive ? { status: 0, stdout: '0', stderr: '' } : { status: 1, stdout: '', stderr: 'no such pane' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

// The pane still exists and is busy, but with whatever the operator left running there
// after the agent CLI exited. `vim` is not a shell, so a pane-command check reads it as a
// live agent; only the bound session's process tells the truth.
function occupiedPaneRunner(calls: string[][], command: string): TmuxRunner {
  return (args) => {
    calls.push([...args])
    if (args[0] === 'display-message') {
      if (args.includes('#{pane_current_command}')) return { status: 0, stdout: command, stderr: '' }
      return { status: 0, stdout: '0', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
}

// No process can hold this: it is above the OS pid ceiling, so process.kill always reports ESRCH.
const DEAD_PID = 2_147_483_646

async function registerAgent(
  service: MemoryService,
  wsId: string,
  roles: string[],
  session: string,
  pid: number | null = process.pid,
  family: 'claude' | 'codex' | 'antigravity' | 'opencode' = 'claude'
) {
  providers.get(service)!.configure('%900001', { family })
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family, roles: roles as any, sessionId: session })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: 'tns-codorq',
    primaryPaneId: '%900001',
    pid: process.pid
  })
  if (pid !== process.pid) {
    // Model a process loss after its valid registration, never a false fresh binding.
    const db = (service as any).getAdapter().requireSqlite()
    db.prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(pid, session)
  }
  return agent
}

async function bindAndAge(service: MemoryService, db: any, wsId: string, agentId: string, session: string, tmux: { name: string; win: number; pane: number }) {
  providers.get(service)!.configure('%900001', { session: tmux.name, window: tmux.win, index: tmux.pane })
  await service.createTerminalBinding({
    tmuxPaneId: '%900001',
    workspaceId: wsId,
    agentId,
    sessionId: session,
    tmuxSessionName: tmux.name,
    tmuxWindowIndex: tmux.win,
    tmuxPaneIndex: tmux.pane
  })
  const aged = new Date(Date.now() - AGED_MS).toISOString()
  db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ? AND workspace_id = ?`)
    .run(aged, aged, agentId, wsId)
}

const injectedC = (calls: string[][]) => calls.some((c) => c[0] === 'set-buffer' || c[0] === 'paste-buffer' || (c[0] === 'send-keys' && c.includes('C-m')))

test('pre-stale heartbeat refreshes a live bound pane without injecting c', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: paneAliveRunner(calls, true) })
  try {
    const wsId = 'ws-ph-refresh'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale refresh', paths: ['/tmp/ws-ph-refresh'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-ph', win: 0, pane: 1 })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    assert.ok(calls.some((c) => c[0] === 'display-message' && c.includes('tns-codorq-ph:0.1')), 'should probe pane liveness')
    assert.equal(injectedC(calls), false, 'heartbeat path must not inject c into a live pane')

    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(binding && binding.lastHeartbeatAt, 'binding heartbeat present')
    assert.ok(new Date(binding!.lastHeartbeatAt!).getTime() > Date.now() - 60_000, 'presence heartbeat refreshed to ~now')

    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(rows.some((r) =>
      typeof r.message === 'string' &&
      r.message.includes('Scheduler wake heartbeat') &&
      r.message.includes('reason prestale_heartbeat_refresh') &&
      r.message.includes(dev.displayName || dev.id)
    ), 'pre-stale heartbeat refresh should be operator-visible')
  } finally {
    await db.close()
  }
})

test('agent not yet approaching TTL is left alone (no probe, no refresh)', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: paneAliveRunner(calls, true) })
  try {
    const wsId = 'ws-ph-fresh'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale fresh', paths: ['/tmp/ws-ph-fresh'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')
    await service.createTerminalBinding({
    tmuxPaneId: '%900001',
      workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-fresh', tmuxWindowIndex: 0, tmuxPaneIndex: 1
  })
    // lastHeartbeatAt left fresh (set by createTerminalBinding) -> not approaching TTL

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    assert.equal(calls.length, 0, 'fresh agent should not even be probed')
    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.equal(rows.length, 0, 'no scheduler evidence for a fresh agent')
  } finally {
    await db.close()
  }
})

test('probe failure with actionable work fails closed without injecting a recovery wake', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: paneAliveRunner(calls, false) })
  try {
    const wsId = 'ws-ph-recover'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale recover', paths: ['/tmp/ws-ph-recover'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')

    // Create actionable ready work BEFORE binding so the task-create wake no-ops (no binding yet).
    service.createTask({
      listId, title: 'Recover actionable task', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-rec', win: 0, pane: 0 })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    assert.ok(calls.some((c) => c[0] === 'display-message'), 'should probe first')
    assert.equal(injectedC(calls), false, 'a failed pane probe cannot authorize recovery injection')
    const pasteCount = calls.filter((c) => c[0] === 'paste-buffer').length
    assert.equal(pasteCount, 0, 'no text is pasted into an unverified pane')

    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(rows.some((r) =>
      typeof r.message === 'string' &&
      r.message.includes('Scheduler wake skipped') &&
      r.message.includes('reason dead_session')
    ), 'the failed recovery is operator-visible as a dead session')
  } finally {
    await db.close()
  }
})

test('probe failure with no actionable work records a held reason and injects no c', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: paneAliveRunner(calls, false) })
  try {
    const wsId = 'ws-ph-held'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale held', paths: ['/tmp/ws-ph-held'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-held', win: 0, pane: 0 })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    assert.equal(injectedC(calls), false, 'no actionable work -> no c injection')
    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(rows.some((r) =>
      typeof r.message === 'string' &&
      r.message.includes('Scheduler wake held') &&
      r.message.includes('reason prestale_probe_failed_no_actionable_work')
    ), 'held reason should be operator-visible when probe fails with no actionable work')
  } finally {
    await db.close()
  }
})

test('repeated pre-stale recovery attempts remain fail-closed without reserving the dead pane', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: paneAliveRunner(calls, false) })
  try {
    const wsId = 'ws-ph-dedupe'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale dedupe', paths: ['/tmp/ws-ph-dedupe'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')
    service.createTask({
      listId, title: 'Dedupe actionable task', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-dd', win: 0, pane: 0 })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'neither attempt may paste into the unverified pane')
    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(rows.filter((r) =>
      typeof r.message === 'string' &&
      r.message.includes('Scheduler wake skipped') &&
      r.message.includes('reason dead_session')
    ).length >= 2, 'each bounded attempt records why delivery was refused')
    assert.equal((service as any).pendingAcks.size, 0)
    assert.equal((service as any).pendingWakeTargets.size, 0)
  } finally {
    await db.close()
  }
})

test('probe failure is held (no recovery c) when the actor is waiting for human approval', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: paneAliveRunner(calls, false) })
  try {
    const wsId = 'ws-ph-human'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale human gate', paths: ['/tmp/ws-ph-human'] })
    const listId = `work::workspace-${wsId}`
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')
    service.createTask({
      listId, title: 'Human-gate actionable task', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await tick()
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-hum', win: 0, pane: 0 })
    service.updateAgentInstance({ agentId: dev.id, metadata: { activityState: 'waiting_for_human', waitingForHumanReason: 'Pending approval' } })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    assert.equal(injectedC(calls), false, 'an actor awaiting human approval must not receive a recovery c even with actionable work')
    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(rows.some((r) =>
      typeof r.message === 'string' &&
      r.message.includes('Scheduler wake held') &&
      r.message.includes('reason prestale_probe_failed_waiting_for_human')
    ), 'waiting_for_human probe failure should be held with explicit evidence')
  } finally {
    await db.close()
  }
})

test('a pane whose agent CLI exited is not kept alive by the keepalive', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'vim') })
  try {
    const wsId = 'ws-ph-shell'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale shell pane', paths: ['/tmp/ws-ph-shell'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev', DEAD_PID)
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-shell', win: 0, pane: 1 })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(binding?.lastHeartbeatAt, 'binding heartbeat present')
    assert.ok(
      Date.now() - new Date(binding!.lastHeartbeatAt!).getTime() > AGED_MS - 60_000,
      'presence must stay aged so the identity can go stale on schedule'
    )
    assert.equal(injectedC(calls), false, 'a bare shell pane must not receive a recovery c')

    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(rows.some((r) =>
      typeof r.message === 'string' &&
      r.message.includes('Scheduler wake held') &&
      r.message.includes('reason prestale_no_live_session_process')
    ), 'withheld keepalive should be operator-visible')
  } finally {
    await db.close()
  }
})

// A session started without a pid can only be vouched for by the presence daemon's
// channel-state file. Write one the way session-channel-presence does.
function writePresenceClaim(dataDir: string, claim: { agentId: string; sessionId: string | null; watchPid: number }) {
  mkdirSync(join(dataDir, 'channel-state'), { recursive: true })
  writeFileSync(
    join(dataDir, 'channel-state', 'claim.json'),
    JSON.stringify({ agentId: claim.agentId, tmuxPane: '%900001', watchPid: claim.watchPid, ...(claim.sessionId ? { sessionId: claim.sessionId } : {}) })
  )
}

test('a presence claim that does not name the bound session vouches for nothing', async () => {
  for (const claimSessionId of ['sess-other', null]) {
    const calls: string[][] = []
    const dataDir = mkdtempSync(join(tmpdir(), 'codorq-prestale-'))
    const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'vim'), dataDir })
    try {
      const wsId = `ws-ph-claim-${claimSessionId ?? 'none'}`
      service.upsertWorkspace({ id: wsId, title: 'Pre-stale foreign claim', paths: [`/tmp/${wsId}`] })
      const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev', null)
      await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-claim', win: 0, pane: 1 })
      writePresenceClaim(dataDir, { agentId: dev.id, sessionId: claimSessionId, watchPid: process.pid })

      await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
      await tick()

      const binding = await service.getTerminalBinding(dev.id, wsId)
      assert.ok(
        Date.now() - new Date(binding!.lastHeartbeatAt!).getTime() > AGED_MS - 60_000,
        `a claim naming ${claimSessionId ?? 'no session'} must not keep the bound session alive`
      )
    } finally {
      await db.close()
    }
  }
})

// Renewal is fail-closed on provider-process provenance (touchLivenessAsync), separately from the
// liveness decision. An exact-session presence claim passes the decision, but with a pane that no
// longer runs the recorded provider (vim here) no provider proof exists, so the binding must not be
// renewed. Contrast the controls below: a pid-less session in a pane that does run its provider is
// renewed, and a claim naming another session is refused at the decision itself.
test('a live presence claim cannot renew a bound session whose pane no longer runs the provider', async () => {
  const calls: string[][] = []
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-prestale-'))
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'vim'), dataDir })
  try {
    const wsId = 'ws-ph-claim-ok'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale matching claim', paths: ['/tmp/ws-ph-claim-ok'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev', null)
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-claim-ok', win: 0, pane: 1 })
    writePresenceClaim(dataDir, { agentId: dev.id, sessionId: 'sess-dev', watchPid: process.pid })

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(binding?.lastHeartbeatAt, 'binding heartbeat present')
    assert.ok(
      Date.now() - new Date(binding!.lastHeartbeatAt!).getTime() > AGED_MS - 60_000,
      'a presence watcher alone cannot renew a session whose pane has no provider process'
    )
    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(!rows.some((r) =>
      typeof r.message === 'string' && r.message.includes('reason prestale_no_live_session_process')
    ), 'the exact-session claim passes the liveness decision; it is renewal that fails closed')
  } finally {
    await db.close()
  }
})

// Same topology as the live-pid control below (a shell in the foreground with the recorded provider
// process behind it), so provider provenance succeeds. Only the recorded pid differs: renewal
// requires the pane's live provider process to be the session's recorded pid, and a dead recorded
// pid can never match. The exact-session claim still passes the liveness decision.
test('a live presence claim cannot renew a session whose recorded pid is dead even when the provider runs in the pane', async () => {
  const calls: string[][] = []
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-prestale-'))
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'zsh'), dataDir })
  try {
    const wsId = 'ws-ph-claim-dead-pid'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale dead pid with claim', paths: ['/tmp/ws-ph-claim-dead-pid'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev', DEAD_PID)
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-claim-dead', win: 0, pane: 1 })
    writePresenceClaim(dataDir, { agentId: dev.id, sessionId: 'sess-dev', watchPid: process.pid })

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(binding?.lastHeartbeatAt, 'binding heartbeat present')
    assert.ok(
      Date.now() - new Date(binding!.lastHeartbeatAt!).getTime() > AGED_MS - 60_000,
      'a live claim cannot renew a session whose recorded pid is dead, even with a legitimate provider in the pane'
    )
    const rows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(!rows.some((r) =>
      typeof r.message === 'string' && r.message.includes('reason prestale_no_live_session_process')
    ), 'the exact-session claim passes the liveness decision; it is renewal that fails closed')
  } finally {
    await db.close()
  }
})

test('a dead session pid without a matching live claim does not keep the identity fresh', async () => {
  const calls: string[][] = []
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-prestale-'))
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'vim'), dataDir })
  try {
    const wsId = 'ws-ph-dead-pid-no-claim'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale dead pid without claim', paths: ['/tmp/ws-ph-dead-pid-no-claim'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev', DEAD_PID)
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-dead-no-claim', win: 0, pane: 1 })

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(
      Date.now() - new Date(binding!.lastHeartbeatAt!).getTime() > AGED_MS - 60_000,
      'a dead child pid without a live exact-session claim must not revive the identity'
    )
  } finally {
    await db.close()
  }
})

test('a pid-less idle Antigravity session stays fresh while its bound pane runs agy', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'agy') })
  try {
    const wsId = 'ws-ph-antigravity-cli'
    service.upsertWorkspace({ id: wsId, title: 'Antigravity CLI keepalive', paths: ['/tmp/ws-ph-antigravity-cli'] })
    const agent = await registerAgent(service, wsId, ['dev'], 'sess-agy', null, 'antigravity')
    await bindAndAge(service, db, wsId, agent.id, 'sess-agy', { name: 'tns-codorq-agy', win: 0, pane: 1 })
    db.raw().prepare(`UPDATE agent_instances SET status = 'idle' WHERE id = ?`).run(agent.id)

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(
      binding?.lastHeartbeatAt && new Date(binding.lastHeartbeatAt).getTime() > Date.now() - 60_000,
      'the exact Antigravity CLI executable is process evidence for its pid-less manual session'
    )
  } finally {
    await db.close()
  }
})

test('a pid-less busy Codex session stays fresh while its bound pane runs codex', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'codex') })
  try {
    const wsId = 'ws-ph-codex-cli'
    service.upsertWorkspace({ id: wsId, title: 'Codex CLI keepalive', paths: ['/tmp/ws-ph-codex-cli'] })
    const agent = await registerAgent(service, wsId, ['dev'], 'sess-codex-cli', null, 'codex')
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Busy Codex work',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Agent remains live while working'],
        testPlan: ['Run the pre-stale heartbeat']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: agent.id })
    await bindAndAge(service, db, wsId, agent.id, 'sess-codex-cli', { name: 'tns-codorq-codex', win: 0, pane: 1 })

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(
      binding?.lastHeartbeatAt && new Date(binding.lastHeartbeatAt).getTime() > Date.now() - 60_000,
      'the exact Codex CLI executable keeps a working pid-less session live'
    )
  } finally {
    await db.close()
  }
})

test('a different family CLI cannot keep a pid-less bound session fresh', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'codex') })
  try {
    const wsId = 'ws-ph-cross-family-cli'
    service.upsertWorkspace({ id: wsId, title: 'Cross-family CLI guard', paths: ['/tmp/ws-ph-cross-family-cli'] })
    const agent = await registerAgent(service, wsId, ['dev'], 'sess-agy', null, 'antigravity')
    await bindAndAge(service, db, wsId, agent.id, 'sess-agy', { name: 'tns-codorq-cross', win: 0, pane: 1 })

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(
      binding?.lastHeartbeatAt && Date.now() - new Date(binding.lastHeartbeatAt).getTime() > AGED_MS - 60_000,
      'a Codex executable must not vouch for an Antigravity identity'
    )
  } finally {
    await db.close()
  }
})

test('a live session process keeps the identity fresh even when the pane shows a shell', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'zsh') })
  try {
    const wsId = 'ws-ph-live-pid'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale live pid', paths: ['/tmp/ws-ph-live-pid'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-live', win: 0, pane: 1 })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    const binding = await service.getTerminalBinding(dev.id, wsId)
    assert.ok(
      binding?.lastHeartbeatAt && new Date(binding.lastHeartbeatAt).getTime() > Date.now() - 60_000,
      'a running session process is the identity evidence; a momentarily shell-looking pane must not strand it'
    )
  } finally {
    await db.close()
  }
})

test('an exited codex pane ages out of the roster instead of being re-armed forever', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'vim') })
  try {
    const wsId = 'ws-ph-exited-codex'
    service.upsertWorkspace({ id: wsId, title: 'Exited codex pane', paths: ['/tmp/ws-ph-exited-codex'] })
    providers.get(service)!.configure('%900001', { family: 'codex' })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['qa'], sessionId: 'sess-codex' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId, agentId: agent.id, sessionId: 'sess-codex',
      tmuxSessionName: 'tns-codorq', primaryPaneId: '%900001'
    })
    await bindAndAge(service, db, wsId, agent.id, 'sess-codex', { name: 'tns-codorq', win: 0, pane: 1 })
    // The operator exited the CLI: its process is gone and nothing has touched the session since,
    // so presence is now past the 10-minute TTL the reaper expires on.
    const aged = new Date(Date.now() - 20 * 60 * 1000).toISOString()
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ?, pid = ? WHERE id = ?`).run(aged, aged, DEAD_PID, 'sess-codex')
    providers.get(service)!.configure('%900001', { family: 'vim' })

    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()
    await service.expireStaleAgents(wsId)

    const refreshed = await service.getAgentInstanceByIdAsync(agent.id)
    assert.notEqual(refreshed?.status, 'active', 'an exited codex agent must not stay active')
    const { dispatchable } = await service.getDispatchableAgentsAsync(wsId)
    assert.equal(dispatchable.some((a) => a.id === agent.id), false, 'the ghost must drop out of dispatch candidates')
  } finally {
    await db.close()
  }
})

test('pre-stale heartbeat can be disabled independently of the scheduler', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({ preStaleHeartbeatDisabled: true, tmuxRunner: paneAliveRunner(calls, true) })
  try {
    const wsId = 'ws-ph-off'
    service.upsertWorkspace({ id: wsId, title: 'Pre-stale off', paths: ['/tmp/ws-ph-off'] })
    const dev = await registerAgent(service, wsId, ['dev'], 'sess-dev')
    await bindAndAge(service, db, wsId, dev.id, 'sess-dev', { name: 'tns-codorq-off', win: 0, pane: 0 })

    calls.length = 0
    await (service as any).runPreStaleHeartbeatForWorkspaceAsync(wsId)
    await tick()

    assert.equal(calls.length, 0, 'disabled pre-stale heartbeat does nothing')
  } finally {
    await db.close()
  }
})

for (const ageMs of [10_001, 60_001, 120_001]) {
  test(`full default idle tick keeps verified idle availability separate from heartbeat age ${ageMs}ms`, async (t) => {
    const calls: string[][] = []
    const { db, service } = await newService({ tmuxRunner: occupiedPaneRunner(calls, 'claude') })
    try {
      const wsId = `ws-availability-${ageMs}`
      service.upsertWorkspace({ id: wsId, title: 'Availability', paths: [`/tmp/${wsId}`] })
      const dev = await registerAgent(service, wsId, ['dev'], `sess-${ageMs}`)
      await service.createTerminalBinding({ workspaceId: wsId, agentId: dev.id, sessionId: `sess-${ageMs}`,
        tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900001' })
      const aged = new Date(Date.now() - ageMs).toISOString()
      db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?').run(aged, dev.id)
      const before = await service.getTerminalBindingAvailability(dev.id, wsId)
      assert.equal(before.binding?.status, 'stale')
      assert.equal(before.availability, 'verified')
      const pending = (service as any).pendingAcks as Map<string, number>
      pending.set(before.binding!.id, Date.now())
      calls.length = 0
      await (service as any).runIdleWakeTick()
      assert.equal(injectedC(calls), false, 'keepalive must not alter operator input or send a prompt')
      assert.equal(pending.has(before.binding!.id), true, 'synthetic heartbeat does not acknowledge a wake')
      const after = await service.getTerminalBindingAvailability(dev.id, wsId)
      assert.equal(after.availability, 'verified')
      assert.ok(after.binding?.lastHeartbeatAt)
      // The accepted main recovery pass can refresh any stale binding once this fixture
      // supplies complete process/pane evidence; it is independent of the 60s keepalive floor.
      assert.equal(after.binding?.status, 'live', 'verified native recovery refreshes the same binding without acknowledging work')
      db.raw().prepare('UPDATE sessions SET pid = NULL WHERE id = ?').run(`sess-${ageMs}`)
      assert.equal((await service.getTerminalBindingAvailability(dev.id, wsId)).availability, 'unverified', 'PID absent is not proof of death')
      db.raw().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(process.pid, `sess-${ageMs}`)
      const originalKill = process.kill.bind(process)
      const killProbe = t.mock.method(process, 'kill', (...args: Parameters<typeof process.kill>) => {
        if (args[0] === process.pid) throw Object.assign(new Error('Indeterminate test probe'), { code: 'EIO' })
        return originalKill(...args)
      })
      try {
        assert.equal((await service.getTerminalBindingAvailability(dev.id, wsId)).availability, 'unverified', 'Indeterminate PID probe is not proof of death')
      } finally {
        killProbe.mock.restore()
      }
      const originalClaims = (service as any).getActiveChannelStateFiles.bind(service)
      Object.assign(service, { getActiveChannelStateFiles: () => [{ agentId: 'foreign-agent', sessionId: 'foreign-session', tmuxPane: 'tns-codorq:0.1' }] })
      assert.equal((await service.getTerminalBindingAvailability(dev.id, wsId)).availability, 'unverified', 'foreign pane proof cannot verify availability')
      Object.assign(service, { getActiveChannelStateFiles: originalClaims })
      db.raw().prepare('UPDATE sessions SET status = ? WHERE id = ?').run('dead', `sess-${ageMs}`)
      assert.equal((await service.getTerminalBindingAvailability(dev.id, wsId)).availability, 'unverified')
      db.raw().prepare('UPDATE sessions SET status = ? WHERE id = ?').run('active', `sess-${ageMs}`)
      db.raw().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(DEAD_PID, `sess-${ageMs}`)
      assert.equal((await service.getTerminalBindingAvailability(dev.id, wsId)).availability, 'unavailable')
      db.raw().prepare("UPDATE sessions SET pid = ?, metadata_json = json_set(metadata_json, '$.primaryPaneId', ?) WHERE id = ?").run(process.pid, '%900002', `sess-${ageMs}`)
      assert.equal((await service.getTerminalBindingAvailability(dev.id, wsId)).availability, 'unverified')
      db.raw().prepare('UPDATE terminal_bindings SET status = ? WHERE id = ?').run('replaced', before.binding!.id)
      assert.equal((await service.getTerminalBindingAvailability(dev.id, wsId)).availability, 'unavailable')
    } finally {
      await db.close()
    }
  })
}
