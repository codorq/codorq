process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { evaluateAndInjectContextPolicyAsync, formatCompactDirective } from '../src/core/context-policy.js'
import {
  classifyPaneForRedrive,
  sendTextToTargetWithEnterVerification,
  TmuxDeliveryFailed,
  type TmuxRunner
} from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { providerPane } from './support/provider-pane.js'

const CYCLE = '77337463-263b-4b11-93da-1a6e5de5060b'
const PANE = '%900993'
const SESSION = 'checkpoint-budget-native'

function composer(columns: number, rows: number) {
  const calls: string[][] = []
  let text = ''
  let submitted = false
  const runner: TmuxRunner = args => {
    calls.push([...args])
    let stdout = ''
    if (args.includes('#{pane_width}:#{pane_height}')) stdout = `${columns}:${rows}`
    if (args[0] === 'set-buffer') text = args.at(-1)!
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) submitted = true
    if (args[0] === 'capture-pane') stdout = [submitted ? '• Working (1s • esc to interrupt)' : 'Worked for 1m', '',
      `› ${submitted ? 'Ask Codex to do anything' : text}`, '', '  GPT-6.1-Sol · Context 76% used', '  ? for shortcuts', ''].join('\n')
    return { status: 0, stdout, stderr: '' }
  }
  return { calls, runner }
}

test('the exact 76.36% lead compact directive fits verified 207x19 and conservative 80x24 composers', () => {
  const cycle = { id: CYCLE, driver: 'operator' as const }
  // The exact live directive before Claude panes got the three-row form (task 94088f41).
  const historical = `codorq-compact: context at 76% (lifecycle cycle ${CYCLE}) — persist continuation state: call capture_checkpoint with activeTaskId/status/nextSteps, actorAgentId set to your CODORQ_AGENT_ID, contextLifecycleCycleId "${CYCLE}" and contextLifecycleAction "compact", plus memory_post_status (active task, decisions, next steps). Check that it answers perAgentCheckpoint:"written" and contextLifecycle.status "ready"; anything else means the checkpoint will not be re-injected or the cycle was refused. Running /compact for this pane is the operator's action, not yours: do not attempt a slash command, say in one line that you are checkpointed, then continue.`
  const old = composer(207, 19)
  assert.throws(() => sendTextToTargetWithEnterVerification(PANE, historical, old.runner, { family: 'codex', settleMs: 0 }),
    e => e instanceof TmuxDeliveryFailed && e.diagnostic.reason === 'prompt_exceeds_composer_budget')
  assert.ok(old.calls.every(c => !['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])))
  for (const driver of ['runtime', 'operator'] as const) {
    const prompt = formatCompactDirective(76.36, { ...cycle, driver }, 'codex')
    assert.match(prompt, /capture_checkpoint \+ memory_post_status per Codorq skill/)
    assert.ok(prompt.includes(`contextLifecycleCycleId ${CYCLE}`))
    assert.match(prompt, /contextLifecycleAction compact/)
    assert.match(prompt, /Check written\/ready/)
    assert.ok(prompt.includes(`Await ${driver} reset`))
    for (const [columns, rows] of [[207, 19], [80, 24], [76, 27], [80, 23]]) {
      const c = composer(columns, rows)
      assert.equal(sendTextToTargetWithEnterVerification(PANE, prompt, c.runner, { family: 'codex', settleMs: 0 }).status, 'delivered')
      assert.equal(c.calls.filter(a => a[0] === 'paste-buffer').length, 1)
    }
  }
  const unbound = formatCompactDirective(76.36, undefined, 'codex')
  assert.match(unbound, /written; no cycle/)
  assert.doesNotMatch(unbound, /contextLifecycleCycleId|ready/)
  assert.match(unbound, /Await operator reset/)
})

test('the exact 60.04% lead 381 compact directive (cycle 701f66a9) fits live 76x27 pane %1 and 80x23 composers', () => {
  const lead381Cycle = { id: '701f66a9-8215-426d-b290-8ae2345199d8', driver: 'runtime' as const }
  for (const driver of ['runtime', 'operator'] as const) {
    const prompt = formatCompactDirective(60.04, { ...lead381Cycle, driver }, 'codex')
    assert.match(prompt, /capture_checkpoint \+ memory_post_status per Codorq skill/)
    assert.ok(prompt.includes(`contextLifecycleCycleId ${lead381Cycle.id}`))
    assert.match(prompt, /contextLifecycleAction compact/)
    assert.match(prompt, /Check written\/ready/)
    assert.ok(prompt.includes(`Await ${driver} reset`))
    for (const [columns, rows] of [[76, 27], [80, 23], [80, 24], [207, 19]]) {
      const c = composer(columns, rows)
      assert.equal(sendTextToTargetWithEnterVerification(PANE, prompt, c.runner, { family: 'codex', settleMs: 0 }).status, 'delivered')
      assert.equal(c.calls.filter(a => a[0] === 'paste-buffer').length, 1)
    }
  }
})

test('Codex compact directive normalizes changing percentage on redrive while preserving ownership and UUID', () => {
  const cycle = { id: '701f66a9-8215-426d-b290-8ae2345199d8', driver: 'runtime' as const }
  const strandedPrompt = formatCompactDirective(60, cycle, 'codex')
  const nextPrompt = formatCompactDirective(61, cycle, 'codex')
  const differentCyclePrompt = formatCompactDirective(60, { id: '11111111-2222-3333-4444-555555555555', driver: 'runtime' }, 'codex')

  const screen = [
    'Worked for 1m',
    '',
    `› ${strandedPrompt}`,
    '',
    '  GPT-6.1-Sol · Context 61% used',
    '  ? for shortcuts',
    ''
  ].join('\n')

  // 1. Same-cycle redrive with changed percentage (60% stranded in pane, 61% next tick) must match exact_prompt even with strictPrompt
  const facts = classifyPaneForRedrive({ lines: screen.split('\n'), styledLines: null }, nextPrompt, { strictPrompt: true })
  assert.equal(facts.readable && facts.composer, 'exact_prompt')
  assert.equal(facts.readable && facts.userInput, false)

  // 2. Different cycle ID must NOT match as exact_prompt and must treat as other_content / user_input under strictPrompt
  const differentCycleFacts = classifyPaneForRedrive({ lines: screen.split('\n'), styledLines: null }, differentCyclePrompt, { strictPrompt: true })
  assert.notEqual(differentCycleFacts.readable && differentCycleFacts.composer, 'exact_prompt')
  assert.equal(differentCycleFacts.readable && differentCycleFacts.userInput, true)

  // 3. User appended edit must NOT match as exact_prompt and must report userInput = true
  const editedScreen = screen.replace(strandedPrompt, `${strandedPrompt} wait, do not reset`)
  const editedFacts = classifyPaneForRedrive({ lines: editedScreen.split('\n'), styledLines: null }, nextPrompt, { strictPrompt: true })
  assert.notEqual(editedFacts.readable && editedFacts.composer, 'exact_prompt')
  assert.equal(editedFacts.readable && editedFacts.userInput, true)
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cq388-checkpoint-budget-'))
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ dataDir: root, namespace: 'work',
    ...providerPane(PANE, 'codex', 'tns-owned', 0, 1)
  }))
  const workspace = await service.upsertWorkspaceAsync({ id: 'checkpoint-budget', title: 'Budget', paths: [root],
    metadata: { contextPolicy: { leadSoftPct: 75, softPct: 80, hardPct: 90, mode: 'advisory' } } })
  const agent = await service.registerAgentInstance({ workspaceId: workspace.id, family: 'codex', roles: ['lead'], sessionId: SESSION, claimLeadIfMissing: true })
  await service.startRuntimeSessionAsync({ workspaceId: workspace.id, agentId: agent.id, sessionId: SESSION, pid: process.pid, primaryPaneId: PANE })
  const binding = await service.createTerminalBinding({ workspaceId: workspace.id, agentId: agent.id, sessionId: SESSION, tmuxPaneId: PANE, tmuxSessionName: 'tns-owned', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  const store = { adapter: db.getAdapter() }
  let clock = Date.now()
  let viewport = [32, 10]
  const attempts: string[] = []
  const times = new Map()
  let cycles: lifecycle.ContextLifecycleCycle[] = []
  const input = () => ({ workspace: { ...workspace, leadAgentId: agent.id }, agents: [agent],
    bindings: [{ ...binding, contextUsage: { pct: 76.36, source: 'codex-rollout' as const, measuredAt: new Date(clock).toISOString(), sourceEventAt: new Date(clock).toISOString() } }] })
  const evaluate = async () => {
    cycles = [...await lifecycle.listOpenCycles(store, workspace.id), ...await lifecycle.listObservedResetFences(store, workspace.id)]
    return evaluateAndInjectContextPolicyAsync({
      now: () => clock, getLastDirective: id => times.get(id), setLastDirective: (id, value) => { times.set(id, value) },
      lifecycle: { openCycles: cycles,
        createCycleAsync: async ({ action, mode, threshold, pct }) => lifecycle.createCycle(store, { workspaceId: workspace.id, agentId: agent.id,
          sessionId: binding.sessionId!, bindingId: binding.id, tmuxPaneId: PANE, family: 'codex', action, mode, threshold, pct }),
        markDeliveredAsync: async id => { await lifecycle.markCycleDelivered(store, id) },
        supersedeAsync: async (id, outcome) => { await lifecycle.transitionCycle(store, id, ['pending'], 'superseded', outcome) },
        recordOutcomeAsync: async (id, outcome) => {
          await lifecycle.recordCycleOutcome(store, id, outcome)
          db.raw().prepare('UPDATE context_lifecycle_cycles SET updated_at = ? WHERE id = ?').run(new Date(clock).toISOString(), id)
        }
      },
      injectCompactDirectiveAsync: async ({ prompt }) => {
        attempts.push(prompt)
        const c = composer(viewport[0], viewport[1])
        try { sendTextToTargetWithEnterVerification(PANE, prompt, c.runner, { family: 'codex', settleMs: 0 }); return { ok: true } }
        catch (e) { if (e instanceof TmuxDeliveryFailed) return { ok: false, reason: e.diagnostic.reason }; throw e }
      }, recordCompactDirectiveEventAsync: async () => {}
    }, input())
  }
  return { root, db, service, store, workspace, agent, binding, attempts, evaluate,
    resize: () => { viewport = [80, 24] }, advance: (ms: number) => { clock += ms },
    close: async () => { await service.close(); rmSync(root, { recursive: true, force: true }) } }
}

test('75% lead budget refusal retries the same durable cycle boundedly and recovers below 90%', async () => {
  const h = await fixture()
  try {
    await h.evaluate()
    const [pending] = await lifecycle.listOpenCycles(h.store, h.workspace.id)
    assert.equal(pending.lastOutcome, 'deferred:prompt_exceeds_composer_budget')
    assert.equal(pending.deliveredAt, undefined)
    assert.equal(pending.acknowledgedAt, undefined)
    h.resize()
    h.advance(29_999)
    await h.evaluate()
    assert.equal(h.attempts.length, 1)
    h.advance(1)
    await h.evaluate()
    assert.equal(h.attempts.length, 2)
    assert.ok(h.attempts.every(p => p.includes(pending.id)))
    const [delivered] = await lifecycle.listOpenCycles(h.store, h.workspace.id)
    assert.equal(delivered.id, pending.id)
    assert.ok(delivered.deliveredAt)
    assert.equal(delivered.status, 'pending', 'positive submission still does not acknowledge a checkpoint')
    assert.equal(delivered.acknowledgedAt, undefined)
    assert.equal(delivered.completedAt, undefined)
    await h.evaluate()
    assert.equal(h.attempts.length, 2, 'successful delivery starts cooldown')
  } finally { await h.close() }
})

test('superseded cycles and a foreign-session cycle cannot suppress or be reused for a new exact-session request', async () => {
  const h = await fixture()
  try {
    const old = await lifecycle.createCycle(h.store, { workspaceId: h.workspace.id, agentId: h.agent.id, sessionId: 'replaced-session',
      bindingId: h.binding.id, tmuxPaneId: PANE, family: 'codex', action: 'compact', mode: 'advisory', threshold: 75, pct: 76.36 })
    h.resize()
    await h.evaluate()
    assert.equal(h.attempts.length, 1)
    assert.ok(!h.attempts[0].includes(old.id))
    const cycles = await lifecycle.listOpenCycles(h.store, h.workspace.id)
    const current = cycles.find(c => c.sessionId === SESSION)!
    assert.ok(current.deliveredAt)
    // Run only the real executor over isolated fixture records: it must retire a replaced pending
    // session, without issuing any command to that client or claiming reset completion.
    await (h.service as unknown as { executeContextLifecycleCyclesAsync(...args: unknown[]): Promise<void> })
      .executeContextLifecycleCyclesAsync(h.workspace, [h.binding], [h.agent], cycles)
    assert.equal((await lifecycle.getCycle(h.store, old.id))?.status, 'superseded')
    assert.equal((await lifecycle.getCycle(h.store, old.id))?.completedAt, undefined)
    assert.equal((await lifecycle.getCycle(h.store, current.id))?.status, 'pending')
  } finally { await h.close() }
})

test('explicit native autocompaction closes a budget-refused cycle without fabricating delivery or acknowledgement; fresh usage can warn again', async () => {
  const h = await fixture()
  try {
    await h.evaluate()
    const [old] = await lifecycle.listOpenCycles(h.store, h.workspace.id)
    h.db.raw().prepare('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), old.id)
    const path = join(h.root, 'owned-native.jsonl')
    const observedAt = new Date(Date.now() - 10).toISOString()
    writeFileSync(path, [JSON.stringify({ type: 'session_meta', payload: { id: SESSION } }),
      JSON.stringify({ type: 'compacted', timestamp: observedAt, payload: { message: 'owned synthetic summary' } })].join('\n'))
    const result = await h.service.observeContextResetAsync({ workspaceId: h.workspace.id, agentId: h.agent.id,
      sessionId: SESSION, source: 'native_boundary', action: 'compact', sourcePath: path })
    assert.deepEqual(result.completedCycleIds, [old.id])
    const completed = (await lifecycle.getCycle(h.store, old.id))!
    assert.equal(completed.lastOutcome, 'completed:observed_native_boundary')
    assert.equal(completed.deliveredAt, undefined)
    assert.equal(completed.acknowledgedAt, undefined)
    h.resize()
    await h.evaluate()
    assert.equal(h.attempts.length, 1, 'reset fence preserves normal cooldown')
    h.advance(21 * 60_000)
    await h.evaluate()
    assert.equal(h.attempts.length, 2)
    const [fresh] = await lifecycle.listOpenCycles(h.store, h.workspace.id)
    assert.notEqual(fresh.id, old.id)
    assert.equal(fresh.sessionId, SESSION)
    assert.ok(fresh.deliveredAt)
  } finally { await h.close() }
})
