import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, rmSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { partialServiceOptions } from './support/service-options.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const TEST_DATA_DIR = mkdtempSync(join(tmpdir(), 'codorq-binding-continuity-'))

async function newService(opts: { tmuxRunner?: TmuxRunner; schedulerDisabled?: boolean; provider?: ReturnType<typeof providerProcessFixture> } = {}) {
  const db = await createTestMemoryDb()
  const tmuxRunner: TmuxRunner | undefined = opts.tmuxRunner
    ? ((args) => {
      const result = opts.provider ? opts.provider.merge(args, opts.tmuxRunner!(args)) : opts.tmuxRunner!(args)
      if (result.status === 0 && !result.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { ...result, stdout: 'claude\n' }
      }
      return result
    })
    : undefined
  const service = new MemoryService(db, partialServiceOptions({
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    tmuxRunner,
    processLister: opts.provider?.processLister,
    processStartTimeReader: opts.provider?.processStartTimeReader,
    schedulerDisabled: opts.schedulerDisabled,
    dataDir: TEST_DATA_DIR
  }))
  return { db, service }
}

test('scheduler repairs a binding after the registration pane lookup transiently misses', async () => {
  let listPanesCalls = 0
  const provider = providerProcessFixture()
  const pane = { id: '%900042', session: 'tns-codorq-transient', window: 0, index: 3, family: 'codex' }
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'list-panes') {
      listPanesCalls++
      // Session validation sees the pane first; the following binding materialization
      // hits the transient miss. Every later lookup sees the same stable pane.
      if (listPanesCalls === 3) {
        provider.retire(pane.id)
        return { status: 0, stdout: '', stderr: '' }
      }
      provider.declare(pane)
      return {
        status: 0,
        // Omit pane_pid so the harness exercises the durable session PID evidence
        // without requiring a host `ps` process-tree probe in the sandbox.
        stdout: '%900042\ttns-codorq-transient\t0\t3\tcx-transient dev\t/tmp/transient\tnode\n',
        stderr: ''
      }
    }
    if (args[0] === 'display-message') {
      if (args.at(-1) === '#{pane_dead}') return { status: 0, stdout: '0', stderr: '' }
      if (args.at(-1) === '#{pane_current_command}') return { status: 0, stdout: 'node', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  provider.declare(pane)
  const { db, service } = await newService({ tmuxRunner: runner, provider })
  try {
    const wsId = 'ws-transient-binding-recovery'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Transient binding recovery', paths: ['/tmp/transient'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'session-transient-binding',
      metadata: { displayName: 'cx-transient' }
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'session-transient-binding',
      pid: process.pid,
      tmuxSessionName: 'tns-codorq-transient',
      primaryWindowIndex: 0,
      primaryPaneId: '%900042'
    })


    assert.equal(await service.getTerminalBinding(agent.id, wsId), null, 'the injected first miss leaves no fabricated binding')

    // This is the production scheduler path. It must recover the exact identity from
    // the durable runtime session without another register/session_start/operator action.
    await (service as any).runIdleWakeTick()
    const recovered = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(recovered, 'a later scheduler cycle materializes the binding')
    assert.equal(recovered?.tmuxPaneId, '%900042')
    assert.equal(recovered?.tmuxSessionName, 'tns-codorq-transient')
    assert.equal(recovered?.tmuxPaneIndex, 3)
    assert.equal(recovered?.status, 'live')

    const prompt = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'c',
      dryRun: true
    })
    assert.deepEqual(prompt.refused, [], 'the repaired binding is immediately wakeable')
    assert.deepEqual(prompt.simulated, [agent.id])
    assert.equal(listPanesCalls >= 2, true, 'the test exercised miss then later pane resolution')
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: same operator-facing agent re-binds to new backend agent ID', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-continuity-1'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Continuity WS 1', paths: ['/tmp/c1'] })

    // 1. Register first agent instance
    const agent1 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-operator-alpha' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent1.id, sessionId: 'session-old' })

    const binding1 = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent1.id,
      tmuxSessionName: 'tns-codorq-ws-c1',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 44,
      paneTitle: 'cl-operator-alpha dev'
    })
    assert.equal(binding1.agentId, agent1.id)
    assert.equal(binding1.status, 'live')

    // Simulate agent1 session expiring / going stale
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(agent1.id)

    // 2. Register agent2 as a new agent (use a different displayName initially to avoid reclaim)
    const agent2 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-operator-alpha-temp' }
    })

    // Now manually change agent2's display_name and metadata in the database to cl-operator-alpha to simulate the same operator identity!
    db.raw().prepare(`
      UPDATE agent_instances
      SET display_name = 'cl-operator-alpha',
          metadata_json = ?
      WHERE id = ?
    `).run(
      JSON.stringify({
        displayName: 'cl-operator-alpha',
        logicalDisplayName: 'cl-operator-alpha',
        operatorLabel: 'cl-operator-alpha',
        operatorCallsign: 'cl-operator-alpha',
        onboarding: { roles: ['dev'], roleSource: 'explicit' }
      }),
      agent2.id
    )

    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent2.id, sessionId: 'session-new' })
    assert.notEqual(agent1.id, agent2.id, 'Should register under a new backend ID')

    // 3. Create binding for new agent ID on the same pane
    // This should trigger the rebind logic and reuse/reattach the existing terminal binding row!
    const binding2 = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent2.id,
      tmuxSessionName: 'tns-codorq-ws-c1',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 44,
      paneTitle: 'cl-operator-alpha dev'
    })

    assert.equal(binding2.id, binding1.id, 'Should rebind by updating the same database row')
    assert.equal(binding2.agentId, agent2.id, 'Should reattach row agentId to agent2')
    assert.equal(binding2.status, 'live', 'Binding should remain live')

    // Direct check of old agentId binding
    const checkOld = await service.getTerminalBinding(agent1.id, wsId)
    assert.equal(checkOld, null, 'Old agentId should no longer own this binding')
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: replacement marks old binding as replaced explicitly', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-continuity-2'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Continuity WS 2', paths: ['/tmp/c2'] })

    const dev = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'dev-agent' }
    })
    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer'],
      metadata: { displayName: 'reviewer-agent' }
    })

    const bindingDev = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: dev.id,
      tmuxSessionName: 'tns-codorq-ws-c2',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 5,
      paneTitle: 'dev-agent dev'
    })
    assert.equal(bindingDev.status, 'live')

    // Reviewer takes over pane 5 (different agent replacement)
    const bindingRev = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: reviewer.id,
      tmuxSessionName: 'tns-codorq-ws-c2',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 5,
      paneTitle: 'reviewer-agent reviewer'
    })

    assert.equal(bindingRev.status, 'live')
    assert.notEqual(bindingDev.id, bindingRev.id)

    // Verify dev's binding has status='replaced' and replaced_by_agent_id is set
    const devUpdated = db.raw().prepare('SELECT * FROM terminal_bindings WHERE id = ?').get(bindingDev.id) as any
    assert.ok(devUpdated, 'Binding should still exist in DB')
    assert.equal(devUpdated?.status, 'replaced', 'Prior binding must be marked replaced')
    assert.equal(devUpdated?.replaced_by_agent_id, reviewer.id, 'Should explicitly record replacing agent ID')
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: workspace_agent_prompt repair and fallback rebind', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-continuity-3'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Continuity WS 3', paths: ['/tmp/c3'] })

    // 1. Register cl-operator-beta and bind it to pane 10
    const agent1 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-operator-beta' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent1.id, sessionId: 'session-old' })

    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent1.id,
      tmuxSessionName: 'tns-codorq-ws-c3',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 10,
      paneTitle: 'cl-operator-beta'
    })

    // Simulate agent1 expiring and set its heartbeat to a past timestamp to bypass duplicate tick rate limits
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`
      UPDATE agent_instances
      SET status = 'expired', updated_at = ?, registered_at = ?
      WHERE id = ?
    `).run(past, past, agent1.id)
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?, updated_at = ?
      WHERE agent_id = ?
    `).run(past, past, agent1.id)
    db.raw().prepare(`
      UPDATE terminal_bindings
      SET last_heartbeat_at = ?, updated_at = ?
      WHERE agent_id = ?
    `).run(past, past, agent1.id)

    // 2. Re-register cl-operator-beta (gets a new backend ID, e.g. agent2)
    // We use a temp name initially to avoid reclaiming the same backend ID, faking a different agentId
    const agent2 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-operator-beta-temp' }
    })

    // Now manually change agent2's display_name and metadata in the database to cl-operator-beta to simulate the same operator identity!
    db.raw().prepare(`
      UPDATE agent_instances
      SET display_name = 'cl-operator-beta',
          metadata_json = ?
      WHERE id = ?
    `).run(
      JSON.stringify({
        displayName: 'cl-operator-beta',
        logicalDisplayName: 'cl-operator-beta',
        operatorLabel: 'cl-operator-beta',
        operatorCallsign: 'cl-operator-beta',
        onboarding: { roles: ['dev'], roleSource: 'explicit' }
      }),
      agent2.id
    )

    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent2.id, sessionId: 'session-new' })

    // Set agent2 session's last_heartbeat_at to past to bypass duplicate tick rate limits on prompt injection!
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = ?, updated_at = ?
      WHERE agent_id = ?
    `).run(past, past, agent2.id)

    // 3. Trigger sendCheckInPromptAsync for the new agent ID
    // Since getTerminalBinding will be called for agent2.id, it should trigger the dynamic repair,
    // reattach the pane binding to agent2.id, and successfully send the check-in prompt
    // instead of throwing missing_binding!
    const promptResult = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent2.id],
      prompt: 'c',
      dryRun: true // dryRun: true will run all checks without doing actual tmux key injection
    })

    assert.deepEqual(promptResult.refused, [], 'Should not have any refused prompts')
    // Since c370a51 (task 86113e38) a dryRun push reports the deliverable target under `simulated`
    // and leaves `sent` empty, so that telemetry cannot record a wake nobody typed.
    assert.deepEqual(promptResult.sent, [], 'a dryRun never reports a real send')
    assert.deepEqual(promptResult.simulated, [agent2.id], 'Should successfully deliver the prompt to the restored agent')

    // Verify binding is now repaired and owned by agent2
    const repairedBinding = await service.getTerminalBinding(agent2.id, wsId)
    assert.ok(repairedBinding)
    assert.equal(repairedBinding?.agentId, agent2.id)
    assert.equal(repairedBinding?.status, 'live')
  } finally {
    await db.close()
  }
})
test('workspace_agent_prompt refuses (not sent) when tmux injection cannot be verified on the target pane', async () => {
  // Regression for 8cb1824e false-sent semantics: a target with a resolvable live binding,
  // but the pane never accepts the injected prompt (capture-pane still shows it pending after
  // the Enter retries). sendCheckInPromptAsync must report the agent as refused/delivery_failed,
  // not sent.
  const PROMPT = 'codorq-wake-verify-regression-8cb1824e'
  const IDLE_PANE = '╭──────────────╮\n│ >            │\n╰──────────────╯\n  ? for shortcuts\n'
  const PENDING_PANE = `╭────────────────────────────────────────────────╮\n│ > ${PROMPT}        │\n╰────────────────────────────────────────────────╯\n  ? for shortcuts\n`
  const tmuxRunner: TmuxRunner = (args) => {
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) {
      return { status: 0, stdout: '120\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      // Preflight input/busy checks (no -J) see an idle pane so injection
      // proceeds; the post-injection verification captures (-J) keep showing the
      // prompt as still pending, so delivery verification fails.
      return { status: 0, stdout: args.includes('-J') ? PENDING_PANE : IDLE_PANE, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner, schedulerDisabled: true })
  try {
    const wsId = 'ws-false-sent'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'False Sent WS', paths: ['/tmp/fs'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'] })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'session-fs' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'session-fs',
      tmuxSessionName: 'tns-codorq-ws-fs',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2,
      paneTitle: 'cl-fs'
    })
    const stateDir = join(TEST_DATA_DIR, 'channel-state')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, `claude-session-fs.json`), JSON.stringify({
      agent: 'claude',
      agentId: agent.id,
      sessionId: 'session-fs',
      workspaceId: wsId,
      tmuxPane: '%900002',
      watchPid: process.pid
    }))
    // Age heartbeat so the 10s duplicate-tick rate limit does not pre-empt injection.
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(past, past, agent.id)
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(past, agent.id)

    const result = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: PROMPT,
      dryRun: false
    })

    assert.deepEqual(result.sent, [], 'must NOT report sent when tmux delivery cannot be verified')
    assert.equal(result.refused.length, 1, 'the agent must be refused with a delivery diagnostic')
    assert.equal(result.refused[0].agentId, agent.id)
    assert.match(result.refused[0].reason, /pending|delivery|unsubmitted/i, `expected a delivery-failure reason; got: ${result.refused[0].reason}`)
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: replaced agent can bind to a new pane successfully', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-replacement-uniqueness'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Replacement Uniqueness WS', paths: ['/tmp/r1'] })

    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: {
        displayName: 'agent-A',
        logicalDisplayName: 'agent-A',
        operatorLabel: 'agent-A'
      }
    })
    const agentB = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: {
        displayName: 'agent-B',
        logicalDisplayName: 'agent-B',
        operatorLabel: 'agent-B'
      }
    })

    // 1. Agent A binds to pane 1
    const binding1 = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agentA.id,
      tmuxSessionName: 'tns-codorq-ws-r1',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1,
      paneTitle: 'agent-A dev'
    })
    assert.equal(binding1.status, 'live')

    // 2. Agent B replaces Agent A on pane 1
    const binding2 = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agentB.id,
      tmuxSessionName: 'tns-codorq-ws-r1',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1,
      paneTitle: 'agent-B dev'
    })
    assert.equal(binding2.status, 'live')

    // Check that Agent A's old binding is indeed status='replaced' in the DB directly
    const checkA = db.raw().prepare('SELECT * FROM terminal_bindings WHERE id = ?').get(binding1.id) as any
    assert.equal(checkA?.status, 'replaced')

    // 3. Agent A should be able to create a fresh binding on a DIFFERENT pane (pane 2) without unique constraint failure!
    const binding3 = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agentA.id,
      tmuxSessionName: 'tns-codorq-ws-r1',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2,
      paneTitle: 'agent-A fresh dev'
    })
    assert.equal(binding3.status, 'live')
    assert.equal(binding3.tmuxPaneIndex, 2)
  } finally {
    await db.close()
  }
})
test('Terminal binding continuity: fallback rebind detects ambiguity and refuses prompt', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-ambiguity'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Ambiguity WS', paths: ['/tmp/amb'] })

    // Create a target agent with operator identity 'cl-operator-omega'
    const agentNew = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-operator-omega' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agentNew.id, sessionId: 'session-omega-new' })

    // Create TWO separate older agents sharing the same operator displayName
    const old1 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-operator-omega-old1' }
    })
    const old2 = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-operator-omega-old2' }
    })

    // Manually force their display names in the DB to match
    db.raw().prepare(`UPDATE agent_instances SET display_name = 'cl-operator-omega' WHERE id = ?`).run(old1.id)
    db.raw().prepare(`UPDATE agent_instances SET display_name = 'cl-operator-omega' WHERE id = ?`).run(old2.id)

    // Bind both older agents to different panes in the workspace
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: old1.id,
      tmuxSessionName: 'tns-codorq-ws-amb',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 11,
      paneTitle: 'old1 dev'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: old2.id,
      tmuxSessionName: 'tns-codorq-ws-amb',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 22,
      paneTitle: 'old2 dev'
    })

    // Set them to active to make them eligible fallback candidates,
    // and stamp heartbeat/sessions to past times
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE agent_instances SET status = 'active' WHERE id IN (?, ?)`).run(old1.id, old2.id)

    // Now trigger check-in prompt for agentNew.id.
    // getTerminalBinding should detect that multiple bindings match 'cl-operator-omega',
    // return an ambiguous binding, and refuse with 'ambiguous_binding' without performing any repair!
    const promptResult = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agentNew.id],
      prompt: 'c',
      dryRun: true
    })

    assert.deepEqual(promptResult.sent, [], 'Should not send prompt to ambiguous target')
    assert.equal(promptResult.refused.length, 1)
    assert.equal(promptResult.refused[0].agentId, agentNew.id)
    assert.equal(promptResult.refused[0].reason, 'ambiguous_binding')

    // Confirm neither old binding was repaired/mutated to agentNew.id
    const bindingNew = await db.raw().prepare('SELECT * FROM terminal_bindings WHERE agent_id = ?').get(agentNew.id)
    assert.equal(bindingNew, undefined, 'Should not have created or repaired any binding for agentNew')
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: fallback rebind refuses pane title owned by stale foreign binding', async () => {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: '%900009\ttns-codorq-ws-stale\t0\t9\tcl-target dev\t/tmp/stale-ws\n',
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner, schedulerDisabled: true })
  try {
    const wsId = 'ws-stale-foreign-pane'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Stale Foreign Pane WS', paths: ['/tmp/stale-ws'] })

    const target = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-target' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'session-target' })

    const foreign = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-foreign' }
    })
    db.raw().prepare(`
      UPDATE agent_instances
      SET display_name = ?, metadata_json = ?
      WHERE id = ?
    `).run(
      'cl-target',
      JSON.stringify({
        displayName: 'cl-target',
        logicalDisplayName: 'cl-target',
        operatorLabel: 'cl-target'
      }),
      target.id
    )
    db.raw().prepare(`
      UPDATE agent_instances
      SET display_name = ?, metadata_json = ?
      WHERE id = ?
    `).run(
      'cl-foreign',
      JSON.stringify({
        displayName: 'cl-foreign',
        logicalDisplayName: 'cl-foreign',
        operatorLabel: 'cl-foreign'
      }),
      foreign.id
    )
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: foreign.id, sessionId: 'session-foreign' })
    const foreignBinding = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: foreign.id,
      tmuxSessionName: 'tns-codorq-ws-stale',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 9,
      paneTitle: 'cl-foreign dev'
    })
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'stale' WHERE id = ?`).run(foreignBinding.id)

    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Target assigned work',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: target.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const promptResult = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'c',
      dryRun: false
    })

    assert.deepEqual(promptResult.sent, [], 'stale foreign-owned pane must not be repaired to the target agent')
    assert.equal(promptResult.refused.length, 1)
    assert.equal(promptResult.refused[0].reason, 'missing_binding_no_candidate_panes')
    assert.equal(
      calls.some((call) => call[0] === 'paste-buffer'),
      false,
      'refused fallback must not paste into a physically ambiguous pane'
    )
    const bindingTarget = await service.getTerminalBinding(target.id, wsId)
    assert.equal(bindingTarget, null, 'target agent must not gain a binding from stale pane title alone')
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: replaced agent without fresh binding is not prompted, but with fresh binding is prompted', async () => {
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: [
          '%900001\ttns-codorq-ws-pr\t0\t1\tagent-B dev\t/tmp/pr2',
          '%900002\ttns-codorq-ws-pr\t0\t2\tagent-A fresh\t/tmp/pr2'
        ].join('\n'),
        stderr: ''
      }
    }
    if (args[0] === 'capture-pane') return { status: 0, stdout: '› Implement {feature}\n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner, schedulerDisabled: true })
  try {
    const wsId = 'ws-prompt-replaced'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Prompt Replaced WS', paths: ['/tmp/pr2'] })

    const agentA = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'agent-A' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agentA.id, sessionId: 'session-A' })

    const agentB = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'agent-B' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agentB.id, sessionId: 'session-B' })

    // Set them to active and backdate heartbeat to bypass tick rate limits
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE agent_instances SET status = 'active', updated_at = ? WHERE id IN (?, ?)`).run(past, agentA.id, agentB.id)
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id IN (?, ?)`).run(past, past, agentA.id, agentB.id)

    // 1. Agent A binds to pane 1
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agentA.id,
      tmuxSessionName: 'tns-codorq-ws-pr',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1,
      paneTitle: 'agent-A dev'
    })

    // 2. Agent B replaces Agent A on pane 1
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agentB.id,
      tmuxSessionName: 'tns-codorq-ws-pr',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1,
      paneTitle: 'agent-B dev'
    })

    // Backdate the replaced binding and Agent B's binding heartbeat
    const stateDir = join(TEST_DATA_DIR, 'channel-state')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, `claude-session-B.json`), JSON.stringify({
      agent: 'claude',
      agentId: agentB.id,
      sessionId: 'session-B',
      workspaceId: wsId,
      tmuxPane: '%900001',
      watchPid: process.pid
    }))
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?`).run(past)

    // Part 1: Replaced agent A without fresh binding should be refused
    const promptResult1 = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agentA.id],
      prompt: 'c',
      dryRun: true
    })
    assert.deepEqual(promptResult1.sent, [], 'Should not send to replaced agent A without fresh binding')
    assert.equal(promptResult1.refused.length, 1)
    assert.equal(promptResult1.refused[0].agentId, agentA.id)
    // Replacing A with B on the same pane retires A's identity (replacement-link
    // cleanup, 12cb461/786ab26), so the prompt is refused for the more precise
    // agent_status_expired before the binding check is even reached.
    assert.equal(promptResult1.refused[0].reason, 'agent_status_expired')

    // Part 2: Agent A relaunches on a fresh pane (pane 2). A real relaunch re-establishes
    // identity via session_start/agent_register, which reactivates the retired instance
    // (sessions.ts sets status='active' on session bind); simulate that revival so the
    // fresh binding can be prompted.
    db.raw().prepare(`UPDATE agent_instances SET status = 'active' WHERE id = ?`).run(agentA.id)
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agentA.id,
      tmuxSessionName: 'tns-codorq-ws-pr',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2,
      paneTitle: 'agent-A fresh'
    })
    writeFileSync(join(stateDir, `claude-session-A.json`), JSON.stringify({
      agent: 'claude',
      agentId: agentA.id,
      sessionId: 'session-A',
      workspaceId: wsId,
      tmuxPane: '%900002',
      watchPid: process.pid
    }))

    // Backdate all bindings again to clear rate-limits
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?`).run(past)
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ?`).run(past, past)
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ?`).run(past)

    const promptResult2 = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agentA.id],
      prompt: 'c',
      dryRun: true
    })
    assert.deepEqual(promptResult2.refused, [], 'Should have no refused prompts now')
    assert.deepEqual(promptResult2.sent, [], 'a dryRun never reports a real send')
    assert.deepEqual(promptResult2.simulated, [agentA.id], 'Should successfully deliver the prompt to agent A on the fresh binding')

    // Confirm that the resolved binding for agent A is indeed pane 2, not pane 1
    const bindingA = await service.getTerminalBinding(agentA.id, wsId)
    assert.ok(bindingA)
    assert.equal(bindingA?.tmuxPaneIndex, 2, 'Should target the fresh pane 2')
    assert.ok(bindingA?.status === 'live' || bindingA?.status === 'stale')
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: fallback rebind refuses the only unbound pane when its title names another live agent', async () => {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: '%900009\tcodorq-ws-hijack\t0\t9\tcl-foreign dev\t/tmp/hijack-ws\n',
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner, schedulerDisabled: true })
  try {
    const wsId = 'ws-live-foreign-pane'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Live Foreign Pane WS', paths: ['/tmp/hijack-ws'] })

    const target = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-target' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'session-target' })

    // Live occupant of the ONLY workspace pane: registered without terminal metadata,
    // so it has NO terminal binding row — pre-fix the single-unbound-pane heuristic
    // would bind the target here and paste into the foreign agent's terminal.
    const foreign = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-foreign' }
    })
    db.raw().prepare(`UPDATE agent_instances SET display_name = 'cl-target' WHERE id = ?`).run(target.id)
    db.raw().prepare(`UPDATE agent_instances SET display_name = 'cl-foreign' WHERE id = ?`).run(foreign.id)
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: foreign.id, sessionId: 'session-foreign' })

    const promptResult = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [target.id],
      prompt: 'c',
      dryRun: false
    })

    assert.deepEqual(promptResult.sent, [], 'live foreign agent pane must not be hijacked as the single unbound pane')
    assert.equal(promptResult.refused.length, 1)
    assert.equal(promptResult.refused[0].reason, 'missing_binding_no_candidate_panes')
    assert.equal(
      calls.some((call) => call[0] === 'paste-buffer'),
      false,
      'refused fallback must not paste into a live foreign pane'
    )
    const bindingTarget = await service.getTerminalBinding(target.id, wsId)
    assert.equal(bindingTarget, null, 'target must not gain a binding on a live foreign pane')
  } finally {
    await db.close()
  }
})

test('Terminal binding continuity: duplicate callsign must not let a prompt steal a live holder binding or pane', async () => {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: '%900009\ttns-codorq-ws-dup\t0\t9\tcl-shared dev\t/tmp/dup-ws\n',
        stderr: ''
      }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const { db, service } = await newService({ tmuxRunner: runner, schedulerDisabled: true })
  try {
    const wsId = 'ws-duplicate-callsign'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Duplicate Callsign WS', paths: ['/tmp/dup-ws'] })

    // Live holder with a LIVE binding on the only pane.
    const holder = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-shared' }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: holder.id, sessionId: 'session-holder' })
    const holderBinding = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: holder.id,
      tmuxSessionName: 'tns-codorq-ws-dup',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 9,
      paneTitle: 'cl-shared dev'
    })

    // Ghost with the SAME operator callsign but a distinct agent id (duplicate-callsign
    // defect): a prompt targeted at it must not steal the live holder's binding row
    // (label-matched repair) nor paste into the holder's pane (identity-token aliasing).
    const ghost = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      metadata: { displayName: 'cl-shared-tmp' }
    })
    db.raw().prepare(`
      UPDATE agent_instances SET display_name = 'cl-shared', metadata_json = ? WHERE id = ?
    `).run(
      JSON.stringify({ displayName: 'cl-shared', logicalDisplayName: 'cl-shared', operatorLabel: 'cl-shared' }),
      ghost.id
    )
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: ghost.id, sessionId: 'session-ghost' })

    const promptResult = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [ghost.id],
      prompt: 'c',
      dryRun: false
    })

    assert.deepEqual(promptResult.sent, [], 'duplicate-callsign ghost must not be woken in the live holder pane')
    assert.equal(promptResult.refused.length, 1)
    assert.equal(promptResult.refused[0].agentId, ghost.id)
    assert.equal(
      calls.some((call) => call[0] === 'paste-buffer'),
      false,
      'no injection may reach the live holder pane'
    )
    const holderBindingAfter = await service.getTerminalBinding(holder.id, wsId)
    assert.ok(holderBindingAfter, 'live holder must keep its binding')
    assert.equal(holderBindingAfter?.id, holderBinding.id)
    assert.equal(holderBindingAfter?.agentId, holder.id, 'binding row must not be reattached to the ghost id')
  } finally {
    await db.close()
  }
})
