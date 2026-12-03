import { readWorkConservationProgressAt } from '../src/core/work-conservation.js'
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectLeadActionStall } from '../src/core/scheduler-wake.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { claudeComposerCapture, createPaneCaptureStub } from './support/pane-capture-stub.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { metadataView } from './support/task-metadata.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// Heartbeat backdating must be written the way production writes timestamps:
// ISO-8601 with Z. The previous SQLite datetime('now', ...) produced a TZ-less
// string that JS Date.parse reads as LOCAL time, so in any non-UTC timezone the
// backdate was silently inflated by the UTC offset - these tests passed locally
// (UTC+2 made 70s look like ~2h) and failed in CI (UTC), where 70s was honestly
// inside the 120s wakeLeadActivityWindowMs and the pane never read as idle.
function backdatedIso(ms = 180_000): string {
  return new Date(Date.now() - ms).toISOString()
}

// ---------- Pure detector unit tests (one per stall class) ----------

const mkTask = (
  status: string,
  opts: { id?: string; assignedAgentId?: string; blockedBy?: string[]; metadata?: Record<string, unknown> } = {}
): any => ({
  id: opts.id || `${status}-1`,
  status,
  blockedBy: opts.blockedBy || [],
  metadata: opts.assignedAgentId ? { ...(opts.metadata || {}), assignedAgentId: opts.assignedAgentId } : (opts.metadata || {})
})
const graphOf = (tasks: any[]): any => ({ tasks })
const agent = (id: string, roles: string[]): any => ({ id, roles })

test('detectLeadActionStall: ready_for_review with no available reviewer is a stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready_for_review')]),
    dispatchableAgents: [agent('dev-1', ['dev'])],
    occupiedAgentIds: new Set()
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /ready_for_review stalled: 1 task\(s\) with no available reviewer/)
})

test('detectLeadActionStall: ready_for_review with an available reviewer is NOT a stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready_for_review')]),
    dispatchableAgents: [agent('rev-1', ['reviewer'])],
    occupiedAgentIds: new Set()
  })
  assert.equal(stall.stalled, false)
  assert.deepEqual(stall.reasons, [])
})

test('detectLeadActionStall: ready_for_qa with no available qa is a stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready_for_qa')]),
    dispatchableAgents: [agent('rev-1', ['reviewer'])],
    occupiedAgentIds: new Set()
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /ready_for_qa stalled: 1 task\(s\) with no available qa/)
})

test('detectLeadActionStall: ready_for_qa with an available qa is NOT a stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready_for_qa')]),
    dispatchableAgents: [agent('qa-1', ['qa'])],
    occupiedAgentIds: new Set()
  })
  assert.equal(stall.stalled, false)
  assert.deepEqual(stall.reasons, [])
})

test('detectLeadActionStall: changes_required and qa_failed with no available dev are stalls', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('changes_required'), mkTask('qa_failed')]),
    dispatchableAgents: [agent('rev-1', ['reviewer'])],
    occupiedAgentIds: new Set()
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /changes_required stalled: 1 task\(s\) with no available dev/)
  assert.match(stall.reasons.join(' '), /qa_failed stalled: 1 task\(s\) with no available dev/)
})

test('detectLeadActionStall: actionable open findings with no actor surface a finding stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([]),
    dispatchableAgents: [],
    occupiedAgentIds: new Set(),
    openActionableFindings: [{ taskId: 'missing-1' }, { taskId: 'missing-2' }]
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /open findings stalled: 2 actionable finding\(s\) awaiting lead routing/)
})

test('detectLeadActionStall: a finding already routed to a live eligible implementer is NOT a stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('changes_required', { id: 'task-1', assignedAgentId: 'dev-1' })]),
    dispatchableAgents: [agent('dev-1', ['dev']), agent('lead-1', ['lead'])],
    occupiedAgentIds: new Set(['dev-1']),
    leadAgentId: 'lead-1',
    openActionableFindings: [{ taskId: 'task-1' }]
  })
  assert.equal(stall.stalled, false, stall.reasons.join('; '))
})

test('detectLeadActionStall: a finding whose task owner is not live still awaits lead routing', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('in_progress', { id: 'task-1', assignedAgentId: 'ghost-1' })]),
    dispatchableAgents: [agent('dev-1', ['dev']), agent('lead-1', ['lead'])],
    occupiedAgentIds: new Set(['dev-1']),
    leadAgentId: 'lead-1',
    openActionableFindings: [{ taskId: 'task-1' }]
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /open findings stalled: 1 actionable finding\(s\) awaiting lead routing/)
})

test('detectLeadActionStall: a finding on a task owned by an ineligible agent still awaits lead routing', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('changes_required', { id: 'task-1', assignedAgentId: 'qa-1' })]),
    dispatchableAgents: [agent('qa-1', ['qa']), agent('lead-1', ['lead'])],
    occupiedAgentIds: new Set(['qa-1']),
    leadAgentId: 'lead-1',
    openActionableFindings: [{ taskId: 'task-1' }]
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /open findings stalled: 1 actionable finding\(s\) awaiting lead routing/)
})

test('detectLeadActionStall: a task owned by a live eligible (busy) actor is NOT a stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready_for_review', { assignedAgentId: 'rev-1' })]),
    dispatchableAgents: [agent('rev-1', ['reviewer'])],
    occupiedAgentIds: new Set(['rev-1']) // owner busy elsewhere but live + eligible -> owned, not stalled
  })
  assert.equal(stall.stalled, false)
})

test('detectLeadActionStall: lead-owned coordination work is skipped (driven by the lead path)', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready_for_review', { assignedAgentId: 'lead-1' })]),
    dispatchableAgents: [agent('lead-1', ['lead'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead-1'
  })
  assert.equal(stall.stalled, false)
})

test('detectLeadActionStall: blocked tasks and an empty workspace are not stalls', () => {
  assert.equal(
    detectLeadActionStall({
      graph: graphOf([mkTask('ready_for_review', { blockedBy: ['dep'] })]),
      dispatchableAgents: [],
      occupiedAgentIds: new Set()
    }).stalled,
    false
  )
  assert.equal(
    detectLeadActionStall({ graph: graphOf([]), dispatchableAgents: [], occupiedAgentIds: new Set() }).stalled,
    false
  )
})

test('detectLeadActionStall: idle non-lead capacity with only summary ready work is a depleted-backlog stall', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready', { metadata: { isSummaryTask: true, requiredRoles: ['dev'] } })]),
    dispatchableAgents: [agent('lead-1', ['lead']), agent('dev-1', ['dev'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead-1'
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /executable backlog depleted: 1 idle non-lead agent\(s\)/)
})

test('detectLeadActionStall: executable ready work prevents depleted-backlog lead wake', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready', { metadata: { requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })]),
    dispatchableAgents: [agent('lead-1', ['lead']), agent('dev-1', ['dev'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead-1'
  })
  assert.equal(stall.stalled, false)
  assert.deepEqual(stall.reasons, [])
})

test('detectLeadActionStall: role-incompatible ready work does not satisfy idle non-lead capacity', () => {
  const stall = detectLeadActionStall({
    graph: graphOf([mkTask('ready', { metadata: { requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })]),
    dispatchableAgents: [agent('lead-1', ['lead']), agent('dev-1', ['dev'])],
    occupiedAgentIds: new Set(),
    leadAgentId: 'lead-1'
  })
  assert.equal(stall.stalled, true)
  assert.match(stall.reasons.join(' '), /executable backlog depleted: 1 idle non-lead agent\(s\)/)
})

// ---------- Integration: lead wake fires on a stall and is rate-limited ----------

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

// Panes .2 and .6 run Codex; every other pane in this suite runs Claude Code.
const isCodexPane = (target: string) => target.endsWith('.2') || target.endsWith('.6')

async function newService(opts: { paneText?: string | (() => string); captureFails?: boolean; workerPaneText?: string; wakeLeadDebounceMs?: number } = {}) {
  const calls: string[][] = []
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => !isCodexPane(target), codexTurnEvidence: true })
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    dataDir: testFixturePath('lead-stall-wake'),
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeIdleIntervalMs: 0,
    wakeLeadDebounceMs: opts.wakeLeadDebounceMs,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunnerAsync: provider.observationRunner(pane => opts.workerPaneText !== undefined && pane.index === 2
      ? { status: 0, stdout: opts.workerPaneText, stderr: '' } : opts.captureFails
      ? { status: 1, stdout: '', stderr: 'pane probe failed' }
      : { status: 0, stdout: typeof opts.paneText === 'function' ? opts.paneText() : opts.paneText ?? '› \n', stderr: '' }),
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        const target = args[args.indexOf('-t') + 1] || ''
        const family = isCodexPane(target) ? 'codex' : 'claude'
        return { status: 0, stdout: `${family}\n`, stderr: '' }
      }
      if (opts.workerPaneText !== undefined && args[0] === 'capture-pane' && args[args.indexOf('-t') + 1]?.endsWith(':0.2')) return { status: 0, stdout: opts.workerPaneText, stderr: '' }
      if (opts.captureFails && args[0] === 'capture-pane') return { status: 1, stdout: '', stderr: 'pane probe failed' }
      if (opts.paneText !== undefined && args[0] === 'capture-pane') {
        const text = typeof opts.paneText === 'function' ? opts.paneText() : opts.paneText
        // Like tmux, only a styled (-e) capture keeps escape sequences.
        return { status: 0, stdout: args.includes('-e') ? text : text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''), stderr: '' }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerIdleLead(service: MemoryService, db: any, wsId: string) {
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
  providers.get(service)?.declare({ id: '%900001', session: 'tns-codorq-stall-lead', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-stall-lead', primaryWindowIndex: 0, primaryPaneId: '%900001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-stall-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  // Back-date heartbeats so the lead pane reads as idle (not actively working) and the
  // wake injects a prompt rather than only recording attention.
  for (const tbl of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${tbl} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(backdatedIso(), backdatedIso(), lead.id)
  }
  return lead
}

async function registerActiveLead(service: MemoryService, wsId: string) {
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead-active' })
  providers.get(service)?.declare({ id: '%900001', session: 'tns-codorq-stall-lead', window: 0, index: 1, family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-active', tmuxSessionName: 'tns-codorq-stall-lead', primaryWindowIndex: 0, primaryPaneId: '%900001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-active', tmuxSessionName: 'tns-codorq-stall-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  return lead
}

async function registerIdleAgent(
  service: MemoryService,
  wsId: string,
  input: { family: 'codex' | 'claude'; roles: Array<'dev' | 'reviewer' | 'qa'>; sessionId: string; tmuxSessionName: string; tmuxWindowIndex: number; tmuxPaneIndex: number }
) {
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: input.family,
    roles: input.roles,
    sessionId: input.sessionId
  })
  providers.get(service)?.declare({ id: namespacedPaneId(input.tmuxPaneIndex), session: input.tmuxSessionName, window: input.tmuxWindowIndex, index: input.tmuxPaneIndex, family: input.family })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: input.sessionId,
    tmuxSessionName: input.tmuxSessionName,
    primaryWindowIndex: input.tmuxWindowIndex,
    primaryPaneId: namespacedPaneId(input.tmuxPaneIndex)
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: input.sessionId,
    tmuxSessionName: input.tmuxSessionName,
    tmuxWindowIndex: input.tmuxWindowIndex,
    tmuxPaneIndex: input.tmuxPaneIndex
  })
  return agent
}

const pasteTargets = (calls: string[][]) =>
  calls.filter((call) => call[0] === 'paste-buffer').map((call) => call[5]).filter(Boolean)

const schedulerRows = (service: MemoryService, wsId: string) =>
  service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)

function withChannelStateDir(): { dir: string; restore: () => void } {
  const previous = process.env.CODORQ_CHANNEL_STATE_DIR
  const dir = join(tmpdir(), `codorq-lead-wake-${Date.now()}-${Math.random().toString(16).slice(2)}`)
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
  state: { workspaceId: string; agentId: string; sessionId: string; tmuxPane: string; watchPid?: number }
): void {
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ watchPid: 1, ...state }))
}

test('flushLeadWakeAsync wakes the idle lead when a stage backlog stalls with no available actor', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-stall-rfr'
    service.upsertWorkspace({ id: wsId, title: 'Stall rfr', paths: ['/tmp/ws-stall-rfr'] })
    await registerIdleLead(service, db, wsId)

    // Unassigned ready_for_review with no reviewer agent in the workspace -> stalled.
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', task.id)
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['idle scan escalation'])

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'the idle lead is woken for the stalled review backlog')
    assert.ok(
      schedulerRows(service, wsId).some((row) => typeof row.message === 'string' && row.message.includes('Scheduler wake sent')),
      'a sent wake is recorded'
    )
  } finally {
    await db.close()
  }
})

// Task 1cf26b74 (lead directive 093adc8b): a locked lead that self-reports its pane is woken with
// reason lead_channel_state_self_report, not lead_event, so the routine occupation re-read used to
// find the lead's own in_progress task and cancel queued lead attention as a stale selection. That
// is the lead's own work, not a different assignment, and an idle pane must still be reached.
// QA 66cf976e: lead attention skips the occupation re-read, so a pane showing a provider's native
// decision dialog (no input box, numbered choices) must refuse before any terminal write.
const NATIVE_DECISION_DIALOG = 'Do you want to proceed?\n  1. Yes\n  2. No, and tell Claude what to do differently\n'
const MARKED_DECISION_DIALOG = 'Do you want to proceed?\n\u276f 1. Yes\n  2. No, and tell Claude what to do differently\n'
for (const [mode, family, pane] of [
  ['idle', 'codex', 6],
  ['busy', 'codex', 6],
  ['dialog', 'claude', 5],
  ['dialog', 'codex', 6],
  ['dialog-marked', 'claude', 5],
  ['unknown', 'codex', 6],
  ['blank', 'codex', 6],
  ['failed', 'codex', 6]
] as const) {
const busy = mode !== 'idle'
test(`flushLeadWakeAsync ${mode === 'idle' ? 'reaches an idle' : mode === 'busy' ? 'still does not paste into a visibly busy' : mode.startsWith('dialog') ? `does not paste into a ${family} native decision dialog${mode === 'dialog-marked' ? ' with a selected choice' : ''} of a` : `does not paste into an ${mode} capture of a`} locked lead that holds its own in_progress task`, async () => {
  const state = withChannelStateDir()
  const { db, service, calls } = await newService(mode === 'busy'
    ? { paneText: '• Working (3m 10s · esc to interrupt)\n\n› \n' }
    : mode === 'dialog' ? { paneText: NATIVE_DECISION_DIALOG }
    : mode === 'dialog-marked' ? { paneText: MARKED_DECISION_DIALOG }
    : mode === 'unknown' ? { paneText: 'Unrecognized provider state\n' }
    : mode === 'blank' ? { paneText: '' }
    : mode === 'failed' ? { captureFails: true } : {})
  try {
    const wsId = `ws-stall-lead-own-active-${mode}-${family}`
    service.upsertWorkspace({ id: wsId, title: 'Stall lead own active task', paths: ['/tmp/ws-stall-lead-own-active'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family, roles: ['lead', 'dev'], sessionId: 'sess-lead-own' })
    providers.get(service)?.declare({ id: '%900007', session: 'tns-codorq-stall-own', window: 0, index: pane, family })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-own', tmuxSessionName: 'tns-codorq-stall-own', primaryWindowIndex: 0, primaryPaneId: '%900007' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-own', tmuxSessionName: 'tns-codorq-stall-own', tmuxWindowIndex: 0, tmuxPaneIndex: pane })
    writeChannelState(state.dir, 'lead-own', {
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-own',
      tmuxPane: `tns-codorq-stall-own:0.${pane}`
    })
    const own = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Lead-owned promotion',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: lead.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: own.id, status: 'in_progress', actorAgentId: lead.id })
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    const review = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', review.id)
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['review backlog stalled while the lead holds its own task'])

    assert.deepEqual(pasteTargets(calls), busy ? [] : [`tns-codorq-stall-own:0.${pane}`], JSON.stringify(schedulerRows(service, wsId).map((row) => row.message)))
    assert.ok(!schedulerRows(service, wsId).some((row) =>
      typeof row.message === 'string' && row.message.includes('stale_selection_agent_now_occupied')
    ), 'the lead is not refused as occupied by its own work')
    if (mode === 'busy') {
      assert.ok(schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.startsWith('Scheduler wake attention')
      ), 'a busy lead keeps the attention for a later retry instead of a paste')
    }
    if (mode === 'unknown' || mode === 'blank' || mode === 'failed') {
      // QA 91006a12: lead attention bypasses the occupation re-read, so it reaches the pane only
      // through a positively recognised, receptive composer and otherwise keeps its retry.
      assert.equal(calls.filter((c) => c[0] === 'set-buffer' || c[0] === 'paste-buffer' || c[0] === 'send-keys').length, 0, 'no terminal write without a receptive composer')
      assert.ok(schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.startsWith('Scheduler wake skipped') && row.message.includes('target_composer_not_receptive')
      ), 'the refusal names the missing composer')
    }
    if (mode === 'dialog' || mode === 'dialog-marked') {
      assert.equal(calls.filter((c) => c[0] === 'set-buffer' || c[0] === 'send-keys').length, 0, 'no terminal write reaches the dialog')
      // A selected choice ("❯ 1. Yes") already reads as typed input, so either guard may refuse first.
      const refusal = mode === 'dialog' ? /target_native_decision_dialog/ : /target_native_decision_dialog|user_input_present/
      assert.ok(schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.startsWith('Scheduler wake skipped') && refusal.test(row.message)
      ), 'the dialog refuses the wake')
    }
  } finally {
    state.restore()
    await db.close()
  }
})
}

test('flushLeadWakeAsync targets locked lead channel-state when a replacement binding also points at the pane', async () => {
  const state = withChannelStateDir()
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-stall-lead-self-report'
    service.upsertWorkspace({ id: wsId, title: 'Stall lead self report', paths: ['/tmp/ws-stall-lead-self-report'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-lead-a' })
    providers.get(service)?.declare({ id: '%900006', session: 'tns-codorq-stall-lead', window: 0, index: 6, family: 'codex' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-a', tmuxSessionName: 'tns-codorq-stall-lead', primaryWindowIndex: 0, primaryPaneId: '%900006' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-a', tmuxSessionName: 'tns-codorq-stall-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 6 })
    const replacement = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-lead-b' })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: replacement.id, sessionId: 'sess-lead-b', tmuxSessionName: 'tns-codorq-stall-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 6 })
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    writeChannelState(state.dir, 'lead-a', {
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-a',
      tmuxPane: 'tns-codorq-stall-lead:0.6'
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ?').run('ready_for_review')
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['ambiguous replacement lead wake'])

    assert.deepEqual(pasteTargets(calls), ['tns-codorq-stall-lead:0.6'])
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('lead_channel_state_self_report')
      ),
      'lead self-report records the deterministic wake reason'
    )
  } finally {
    state.restore()
    await db.close()
  }
})

test('flushLeadWakeAsync records unsafe replacement occupant diagnostic instead of dropping locked lead wake', async () => {
  const state = withChannelStateDir()
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-stall-lead-replacement-occupant'
    service.upsertWorkspace({ id: wsId, title: 'Stall lead replacement occupant', paths: ['/tmp/ws-stall-lead-replacement-occupant'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead'], sessionId: 'sess-lead-a' })
    providers.get(service)?.declare({ id: '%900006', session: 'tns-codorq-stall-lead', window: 0, index: 6, family: 'codex' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-a', tmuxSessionName: 'tns-codorq-stall-lead', primaryWindowIndex: 0, primaryPaneId: '%900006' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-a', tmuxSessionName: 'tns-codorq-stall-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 6 })
    const replacement = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-lead-b',
      metadata: { operatorCallsign: 'cx-samplesi-replacement' }
    })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: replacement.id, sessionId: 'sess-lead-b', tmuxSessionName: 'tns-codorq-stall-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 6 })
    db.raw().prepare(`
      UPDATE sessions
      SET last_heartbeat_at = '${backdatedIso()}',
              updated_at = '${backdatedIso()}'
      WHERE agent_id = ?
    `).run(lead.id)
    writeChannelState(state.dir, 'lead-b', {
      workspaceId: wsId,
      agentId: replacement.id,
      sessionId: 'sess-lead-b',
      tmuxPane: 'tns-codorq-stall-lead:0.6'
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ?').run('ready_for_review')
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['ambiguous replacement lead wake'])

    assert.deepEqual(pasteTargets(calls), [], 'unsafe replacement occupancy must not inject into the replacement pane')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('locked lead pane occupied by') &&
        row.message.includes('automatic lead wake unsafe')
      ),
      'unsafe replacement occupancy records a deterministic skip diagnostic'
    )
  } finally {
    state.restore()
    await db.close()
  }
})

test('lead stall wake is rate-limited by cooldown on an immediate second flush', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-stall-cooldown'
    service.upsertWorkspace({ id: wsId, title: 'Stall cooldown', paths: ['/tmp/ws-stall-cooldown'] })
    await registerIdleLead(service, db, wsId)
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', task.id)
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['first stall'])
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 1, 'first stall wake fires')

    calls.length = 0
    await (service as any).flushLeadWakeAsync(wsId, ['second stall'])
    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'immediate second stall wake is suppressed')
    assert.ok(
      schedulerRows(service, wsId).some((row) => typeof row.message === 'string' && row.message.includes('cooldown active: lead wake rate-limited')),
      'cooldown suppression is recorded'
    )
  } finally {
    await db.close()
  }
})

test('flushLeadWakeAsync creates lead attention when idle agents have only summary ready work', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-summary-only'
    service.upsertWorkspace({ id: wsId, title: 'Summary only', paths: ['/tmp/ws-summary-only'] })
    const lead = await registerActiveLead(service, wsId)
    await service.touchLivenessAsync(lead.sessionId!, undefined, true)
    await registerIdleAgent(service, wsId, {
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-dev-summary',
      tmuxSessionName: 'tns-codorq-summary-dev',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Summary parent only',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        isSummaryTask: true,
        summaryTask: true,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['ready queue depleted'])

    assert.deepEqual(pasteTargets(calls), [], 'recent lead activity records attention instead of injecting into the pane')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake attention') &&
        row.message.includes('ready queue depleted')
      ),
      'lead attention outcome is recorded'
    )

    calls.length = 0
    await (service as any).flushLeadWakeAsync(wsId, ['ready queue still depleted'])
    assert.deepEqual(pasteTargets(calls), [], 'immediate depleted-backlog lead attention is rate-limited')
    assert.ok(
      String((service as any).leadWakeLastDecision.get(`${wsId}::${lead.id}`)?.reason).includes('lead_attention_pending'),
      'pending attention is bounded without consuming delivery'
    )
  } finally {
    await db.close()
  }
})

test('flushLeadWakeAsync skips depleted-backlog wake when executable ready work exists for an idle agent', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-executable-ready'
    service.upsertWorkspace({ id: wsId, title: 'Executable ready', paths: ['/tmp/ws-executable-ready'] })
    await registerActiveLead(service, wsId)
    await registerIdleAgent(service, wsId, {
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-dev-ready',
      tmuxSessionName: 'tns-codorq-ready-dev',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })
    service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Executable implementation task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['spurious depleted queue'])

    assert.deepEqual(pasteTargets(calls), [], 'lead is not woken while executable worker work exists')
    assert.ok(
      schedulerRows(service, wsId).some((row) => typeof row.message === 'string' && row.message.includes('no actionable work')),
      'skip outcome is recorded instead of a false-positive lead wake'
    )
  } finally {
    await db.close()
  }
})

test('flushLeadWakeAsync skips when there is neither lead-assigned work nor any stall', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-stall-none'
    service.upsertWorkspace({ id: wsId, title: 'No stall', paths: ['/tmp/ws-stall-none'] })
    await registerIdleLead(service, db, wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['spurious'])

    assert.equal(calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'no wake without actionable work')
    assert.ok(
      schedulerRows(service, wsId).some((row) => typeof row.message === 'string' && row.message.includes('no actionable work')),
      'records no-actionable-work skip'
    )
  } finally {
    await db.close()
  }
})

test('idle scan assigns and wakes an idle QA agent for unassigned ready_for_qa backlog without waking lead', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-idle-qa-backlog'
    service.upsertWorkspace({ id: wsId, title: 'Idle QA backlog', paths: ['/tmp/ws-idle-qa-backlog'] })
    await registerIdleLead(service, db, wsId)
    const qa = await registerIdleAgent(service, wsId, {
      family: 'codex',
      roles: ['qa'],
      sessionId: 'sess-qa',
      tmuxSessionName: 'tns-codorq-stall-qa',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs QA',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        lastImplementerAgentId: 'dev-other',
        lastReviewerAgentId: 'reviewer-other'
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_qa', task.id)
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.deepEqual(pasteTargets(calls), ['tns-codorq-stall-qa:0.2'], 'the idle QA pane is the only target woken')
    const assigned = service['getTaskById'](task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, qa.id)
    assert.equal(metadataView(assigned).routing?.assignedAgentId, qa.id)
    assert.equal(metadataView(assigned).routing?.claimMode, 'scheduler_idle_wake')
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake sent') &&
        row.message.includes('Needs QA')
      ),
      'the QA wake is recorded on the scheduler channel'
    )
  } finally {
    await db.close()
  }
})

test('idle scan does not wake lead or idle agents for already claimed in-progress QA work', async () => {
  const { db, service, calls } = await newService()
  try {
    const wsId = 'ws-idle-qa-claimed'
    service.upsertWorkspace({ id: wsId, title: 'Idle QA claimed', paths: ['/tmp/ws-idle-qa-claimed'] })
    await registerIdleLead(service, db, wsId)
    const qa = await registerIdleAgent(service, wsId, {
      family: 'codex',
      roles: ['qa'],
      sessionId: 'sess-qa-claimed',
      tmuxSessionName: 'tns-codorq-stall-qa-claimed',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 3
    })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'QA already claimed',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        assignedAgentId: qa.id,
        lastImplementerAgentId: 'dev-other',
        lastReviewerAgentId: 'reviewer-other'
      }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('qa_in_progress', task.id)
    ;(service as any).invalidateCaches(wsId)
    calls.length = 0

    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
    await (service as any).flushLeadWakeAsync(wsId, ['claimed qa regression'])

    assert.deepEqual(pasteTargets(calls), [], 'claimed active QA work should not trigger dispatcher or lead wakes')
  } finally {
    await db.close()
  }
})

test('workspace_idle_report exposes a concise leadAction stall reason', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-stall-report'
    service.upsertWorkspace({ id: wsId, title: 'Stall report', paths: ['/tmp/ws-stall-report'] })
    await registerIdleLead(service, db, wsId)
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', task.id)
    ;(service as any).invalidateCaches(wsId)

    const report = await service.workspaceIdleReport(wsId)
    assert.equal(report.leadAction?.stalled, true)
    assert.match((report.leadAction?.reasons || []).join(' '), /ready_for_review stalled/)
  } finally {
    await db.close()
  }
})

async function newShellPaneService(currentCommand: string) {
  const calls: string[][] = []
  const claudeStub = createPaneCaptureStub({ claudeTargets: true })
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const runner = (args: readonly string[]) => {
    calls.push([...args])
    if (args[0] === 'list-panes') {
      return {
        status: 0,
        stdout: `%900001\ttns-codorq-stall-lead\t0\t1\tlead pane\t/tmp/ws-shell-lead\t${currentCommand}\n`,
        stderr: ''
      }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: `${currentCommand}\n`, stderr: '' }
    }
    // A live agent CLI shows its idle composer; lead attention needs a receptive one (task 1cf26b74).
    // Claude Code renders its own composer, which a Claude routine wake requires (4965d4c5).
    const claudePane = currentCommand === 'claude' ? claudeStub(args) : null
    if (claudePane) return claudePane
    if (args[0] === 'capture-pane') return { status: 0, stdout: '› \n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, {
    dataDir: testFixturePath('lead-stall-wake'),
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeIdleIntervalMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, runner(args))
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function stalledWorkspaceWithIdleLead(service: MemoryService, db: any, wsId: string) {
  service.upsertWorkspace({ id: wsId, title: wsId, paths: ['/tmp/ws-shell-lead'] })
  await registerIdleLead(service, db, wsId)
  const task = service.createTask({
    listId: `work::workspace-${wsId}`,
    title: 'Needs a reviewer',
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', task.id)
  ;(service as any).invalidateCaches(wsId)
}

test('flushLeadWakeAsync refuses a lead pane that decayed to a plain shell and alerts once', async () => {
  const { db, service, calls } = await newShellPaneService('zsh')
  try {
    const wsId = 'ws-shell-lead'
    await stalledWorkspaceWithIdleLead(service, db, wsId)
    providers.get(service)?.configure('%900001', { family: 'zsh' })
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['idle scan escalation'])
    await (service as any).flushLeadWakeAsync(wsId, ['idle scan escalation repeat'])

    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer').length,
      0,
      'no codorq-wake line may be pasted into a shell pane'
    )
    assert.ok(
      schedulerRows(service, wsId).some((row) =>
        typeof row.message === 'string' && row.message.includes('shell_pane_no_agent')
      ),
      'refusal must be recorded with the shell_pane_no_agent reason'
    )
    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 50)
    assert.equal(
      leadRows.filter((row) => typeof row.message === 'string' && row.message.includes('unreachable')).length,
      1,
      'exactly one durable lead-unreachable alert per dead target'
    )
  } finally {
    await db.close()
  }
})

test('flushLeadWakeAsync still wakes a lead pane running a live agent CLI', async () => {
  const { db, service, calls } = await newShellPaneService('claude')
  try {
    const wsId = 'ws-live-cli-lead'
    await stalledWorkspaceWithIdleLead(service, db, wsId)
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['idle scan escalation'])

    assert.equal(
      calls.filter((c) => c[0] === 'paste-buffer').length,
      1,
      'a live agent CLI pane keeps receiving the lead wake'
    )
  } finally {
    await db.close()
  }
})

// Task e2582210, live 2026-10-09: a Codex lead pane that lost focus renders the operator's unsent
// draft dim, the input guard read it as a ghost suggestion and the lead wake was pasted after it.
// The draft must stop every terminal write, and the queued attention must still arrive once the
// composer is genuinely empty.
for (const [label, draftText] of [
  ['an unsent dim operator draft', 'ko smo dodali tale tested - morali bi posrkbet za migracijo v bazi'],
  // QA 3972039d: braille typed inside a known hint's words is the operator's draft, not a spinner.
  ['a dim draft with braille inside a known hint', 'Ask Codex to do \u2801anything']
] as const) {
test(`flushLeadWakeAsync never writes into ${label} and delivers once after it is cleared`, async () => {
  const state = withChannelStateDir()
  const draftPane = [
    '',
    `\x1b[1m›\x1b[0m \x1b[2m${draftText}\x1b[0m`,
    '',
    '  GPT-6.1-Sol medium · Context 90% used · weekly 80% left',
    '  ? for shortcuts',
    ''
  ].join('\n')
  let paneText = draftPane
  const { db, service, calls } = await newService({ paneText: () => paneText })
  const realNow = Date.now
  try {
    const wsId = `ws-stall-lead-operator-draft-${draftText.length}`
    service.upsertWorkspace({ id: wsId, title: 'Lead operator draft', paths: ['/tmp/ws-stall-lead-operator-draft'] })
    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['lead', 'dev'], sessionId: 'sess-lead-draft' })
    providers.get(service)?.declare({ id: '%900008', session: 'tns-codorq-stall-draft', window: 0, index: 6, family: 'codex' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-draft', tmuxSessionName: 'tns-codorq-stall-draft', primaryWindowIndex: 0, primaryPaneId: '%900008' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-draft', tmuxSessionName: 'tns-codorq-stall-draft', tmuxWindowIndex: 0, tmuxPaneIndex: 6 })
    writeChannelState(state.dir, 'lead-draft', { workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-draft', tmuxPane: 'tns-codorq-stall-draft:0.6' })
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = '${backdatedIso()}', updated_at = '${backdatedIso()}' WHERE agent_id = ?`).run(lead.id)
    const review = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Needs a reviewer',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['reviewer'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    db.raw().prepare('UPDATE tasks SET status = ? WHERE id = ?').run('ready_for_review', review.id)
    ;(service as any).invalidateCaches(wsId)
    const writes = () => calls.filter((c) => c[0] === 'set-buffer' || c[0] === 'paste-buffer' || c[0] === 'send-keys')
    calls.length = 0

    await (service as any).flushLeadWakeAsync(wsId, ['review backlog stalled'])
    assert.equal(writes().length, 0, `no buffer, paste or key reaches the draft: ${JSON.stringify(writes())}`)
    assert.ok(schedulerRows(service, wsId).some((row) =>
      typeof row.message === 'string' && row.message.startsWith('Scheduler wake skipped') && row.message.includes('user_input_present')
    ), JSON.stringify(schedulerRows(service, wsId).map((row) => row.message)))

    // The operator clears the draft; the same cause is retried once its refusal cooldown passes.
    paneText = ['', '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m', '', '  GPT-6.1-Sol medium · Context 90% used', '  ? for shortcuts', ''].join('\n')
    Date.now = () => realNow() + 30 * 60_000
    calls.length = 0
    await (service as any).flushLeadWakeAsync(wsId, ['review backlog stalled'])
    assert.deepEqual(pasteTargets(calls), ['tns-codorq-stall-draft:0.6'], JSON.stringify(schedulerRows(service, wsId).map((row) => row.message)))
  } finally {
    Date.now = realNow
    state.restore()
    await db.close()
  }
})
}

for (const observation of ['idle', 'unknown', 'busy', 'deferred', 'input'] as const) {
  test(`periodic occupied-fleet ${observation} observation uses one durable lead notice and safe wake`, async ctx => {
    let leadText = observation === 'deferred' ? claudeComposerCapture(['❯ '], ['✢ Thinking…']) : claudeComposerCapture(['❯ Operator draft'])
    const deferred = observation === 'deferred' || observation === 'input'
    const paneText = observation === 'idle' || deferred ? '› \n' : observation === 'busy' ? '• Working (3m · esc to interrupt)\n\n› \n' : 'Unrecognized worker state\n'
    const scenarioOptions = { workerPaneText: paneText, wakeLeadDebounceMs: 5, ...(deferred ? { paneText: () => leadText } : {}) }
    const { db, service, calls } = await newService(scenarioOptions)
    try {
      const wsId = `ws-occupied-${observation}`
      service.upsertWorkspace({ id: wsId, title: 'Occupied fleet', paths: ['/tmp/occupied-fleet'] })
      const lead = await registerIdleLead(service, db, wsId)
      const worker = await registerIdleAgent(service, wsId, { family: 'codex', roles: ['dev', 'qa'],
        sessionId: 'occupied-worker', tmuxSessionName: 'tns-occupied-worker', tmuxWindowIndex: 0, tmuxPaneIndex: 2 })
      const old = new Date(Date.now() - 300_000).toISOString()
      const task = service.createTask({ listId: `work::workspace-${wsId}`, title: 'Old parked QA claim', status: 'draft',
        metadata: { workspaceId: wsId, requiredRoles: ['qa'], acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
      const metadata = { ...task.metadata, assignedAgentId: worker.id,
        execution: { lastTransition: { at: old, to: 'qa_in_progress', actorAgentId: worker.id }, firstWorkEvidenceAt: old } }
      db.raw().prepare("UPDATE tasks SET status = 'qa_in_progress', metadata_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(metadata), new Date().toISOString(), task.id)
      const before = await service.getTaskByIdAsync(task.id)
      const report = await service.workspaceIdleReport(wsId)
      assert.equal(report.idleAgents.filter(agent => agent.id !== lead.id).length, 0, 'no idle worker capacity exists')
      assert.equal(report.workConservation?.stalled, observation !== 'busy')
      calls.length = 0
      await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
      const notices = () => service.listChannelHistory(`workspace/${wsId}/lead`, 100)
        .filter(row => row.metadata?.kind === 'work_conservation_progress_notice' && row.metadata?.state === 'attention')
      if (observation === 'busy') {
        assert.equal(notices().length, 0, 'visible actual work suppresses the new fallback')
      } else {
        assert.equal(notices().length, 1, 'exact task notice commits before the detached wake')
        assert.ok(notices()[0].message?.includes(task.id))
        assert.ok(notices()[0].message?.includes(worker.id))
        if (deferred) {
          await new Promise(resolve => setTimeout(resolve, 100))
          assert.equal(pasteTargets(calls).length, 0, 'busy lead or operator draft forbids insertion')
          leadText = claudeComposerCapture()
          ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 300_000 })
          // Advancing the lead retry clock must not silently invalidate the worker's
          // presence fixture. A passive heartbeat refreshes identity, never task work.
          await service.touchLivenessAsync('occupied-worker')
          const dispatch = await service.getDispatchableAgentsAsync(wsId)
          assert.ok(dispatch.dispatchable.some(agent => agent.id === worker.id), JSON.stringify(dispatch.diagnostics))
          assert.equal((await service.getTerminalBinding(worker.id, wsId))?.status, 'live')
          const unchanged = await service.getTaskByIdAsync(task.id)
          assert.ok(unchanged)
          assert.equal(readWorkConservationProgressAt(unchanged), old, 'heartbeat alone does not refresh task progress')
          await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
        }
        for (let attempt = 0; attempt < 100 && !pasteTargets(calls).includes('tns-codorq-stall-lead:0.1'); attempt++) await new Promise(resolve => setTimeout(resolve, 20))
        assert.equal(pasteTargets(calls).filter(target => target === 'tns-codorq-stall-lead:0.1').length, 1)
        await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
        await new Promise(resolve => setTimeout(resolve, 50))
        assert.equal(notices().length, 1, 'same cause does not repost its durable explanation: ' + JSON.stringify(notices().map(row => row.metadata)))
        assert.equal(pasteTargets(calls).filter(target => target === 'tns-codorq-stall-lead:0.1').length, 1, 'pending wake is not inserted twice')
        if (observation === 'idle') {
          scenarioOptions.workerPaneText = 'Unrecognized worker state\n'
          await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)
          await new Promise(resolve => setTimeout(resolve, 50))
          assert.equal(notices().length, 2, 'a real idle-to-unknown observation change deserves a new diagnostic')
          assert.ok(notices().some(row => JSON.stringify(row.metadata?.tasks).includes('progress_unknown')))
          assert.equal(pasteTargets(calls).filter(target => target === 'tns-codorq-stall-lead:0.1').length, 1, 'changed diagnostic cannot bypass pending wake custody')
        }

      }
      const after = await service.getTaskByIdAsync(task.id)
      assert.equal(after?.status, before?.status)
      assert.equal(after?.metadata?.assignedAgentId, worker.id, 'diagnosis cannot release another actor claim')
    } finally {
      await service.close()
      await db.close()
    }
  })
}

test('known operator waits get a durable deduped reminder, changing decisions rearm without claim writes', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { db, service } = await newService()
  try {
    const wsId = 'ws-occupied-human-wait'
    service.upsertWorkspace({ id: wsId, title: 'Waiting', paths: ['/tmp/occupied-wait'] })
    await registerIdleLead(service, db, wsId)
    const task = service.createTask({ listId: `work::workspace-${wsId}`, title: 'Operator decision', status: 'draft',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'] } })
    const metadata = { ...task.metadata, requiredActor: 'operator', blockedReason: 'awaiting_operator' }
    db.raw().prepare("UPDATE tasks SET status = 'blocked', created_at = ?, metadata_json = ? WHERE id = ?")
      .run(new Date(Date.now() - 300_000).toISOString(), JSON.stringify(metadata), task.id)
    const workspace = await service.getWorkspaceByIdAsync(wsId)
    const graph = await service.getTaskGraphAsync(task.listId)
    const stall = await (service as any).detectWorkConservationStallForAsync(wsId, workspace, graph, [], new Set())
    assert.equal(stall.stalled, false)
    await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall)
    await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall)
    const notices = () => service.listChannelHistory(`workspace/${wsId}/lead`, 100)
      .filter(row => row.metadata?.kind === 'work_conservation_progress_notice')
    assert.equal(notices().length, 1)
    assert.ok(notices()[0].message?.includes('operator_wait'))
    const node = graph.tasks.find(row => row.id === task.id)!
    node.metadata = { ...node.metadata, waitingForHumanApprovalId: 'new-decision' }
    await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall)
    assert.equal(notices().length, 2, 'a newly unresolved approval deserves a new reminder')
    await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall)
    assert.equal(notices().length, 2, 'the newest cause is read deterministically in the same millisecond')
    await (service as any).recordWorkConservationNoticeAsync(workspace, { ...graph, tasks: [] }, stall)
    await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall)
    assert.equal(notices().length, 4, 'resolution and a renewed wait each receive exactly one record')
    await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall)
    assert.equal(notices().length, 4)

    const completed = service.createTask({ listId: task.listId, title: 'Pending completed assessment', status: 'draft',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'] } })
    db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(completed.id)
    const ledger = db.raw().prepare('SELECT id FROM workspace_events WHERE workspace_id = ? AND entity_id = ? ORDER BY id DESC LIMIT 1').get(wsId, completed.id) as { id: number }
    db.raw().prepare('INSERT INTO lead_completion_attention (workspace_id, task_id, ledger_event_id, created_at) VALUES (?, ?, ?, ?)')
      .run(wsId, completed.id, ledger.id, new Date().toISOString())
    assert.equal(await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall), true,
      'a pending completion is an unresolved lead action even beside a pure operator wait')
    assert.equal(notices().length, 5)
    assert.ok(notices().some(row => row.message?.includes(completed.id)))
    await (service as any).recordWorkConservationNoticeAsync(workspace, graph, stall)
    assert.equal(notices().length, 5, 'unacknowledged completion stays durable without repeated messages')
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'blocked')
  } finally {
    await service.close()
    await db.close()
  }
})
