process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { enters, heartbeat, setup, tick, workAt, type LeadFamily } from './support/lead-wake-session-cadence-fixture.js'

const INTERVAL_MS = 120_000
// A lead answers a wake with a bound work call shortly after it lands; the real cadence observed
// was the configured interval plus that answer time.
const ANSWER_MS = 10_000

async function supervised(ctx: TestContext, wsId: string, start: number, leadFamily: LeadFamily = 'claude') {
  ctx.mock.timers.enable({ apis: ['Date'], now: start })
  const t = await setup(wsId, { livePane: true, leadFamily })
  t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Configured supervision', paths: [`/tmp/${wsId}`],
    metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: INTERVAL_MS / 1000 } })
  t.s.getDispatchableAgentsAsync = async () => ({ dispatchable: [], diagnostics: [] })
  t.s.maybeWakeLeadForEventAsync = () => {}
  await t.s.runLeadSupervisionPeriodAsync(t.lead.workspaceId)
  const why = () => JSON.stringify({ decision: t.s.leadWakeLastDecision.get(t.key),
    slot: t.db.raw().prepare('SELECT state, delivery_started_at FROM lead_wake_cadence WHERE workspace_id = ?').get(t.lead.workspaceId) })
  // The lead's answer is ordinary bound work (it records lastWorkActivityAt), not a verified
  // workspace_my_work read, so the runtime supersedes the delivered slot instead of acknowledging it.
  const answerWithWork = async () => {
    ctx.mock.timers.tick(ANSWER_MS)
    workAt(t, Date.now())
  }
  const runDue = async () => {
    await heartbeat(t)
    await t.s.runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    await tick(200)
  }
  const period = async () => {
    ctx.mock.timers.tick(INTERVAL_MS)
    await runDue()
  }
  const slotState = () => (t.db.raw().prepare('SELECT state FROM lead_wake_cadence WHERE workspace_id = ?').get(t.lead.workspaceId) as any)?.state
  const schedule = () => t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
  const instruct = async (content: string) => {
    const topic = `workspace/${t.lead.workspaceId}/agent/${t.lead.id}`
    await t.service.upsertSessionAsync({ id: topic, agent: 'system', metadata: { workspaceId: t.lead.workspaceId } })
    await t.service.addMessageAsync({ sessionId: topic, role: 'user', content, metadata: { type: 'instruction' } })
  }
  // Real bound work and the real activity reconcile land after the delivery boundary is persisted
  // as pending but before the terminal write, as a concurrent request service can do. The
  // routine-lead recipient check runs exactly in that window.
  const afterPreparation = (action: () => Promise<void>) => {
    const original = t.s.classifyDeliveryWakeSuppressionAsync
    let fired = false
    t.s.classifyDeliveryWakeSuppressionAsync = async function (this: unknown, ...args: unknown[]) {
      if (!fired && slotState() === 'pending') {
        fired = true
        await action()
      }
      return original.apply(this, args)
    }
    return () => fired
  }
  const raceWorkBeforeWrite = () => afterPreparation(async () => {
    ctx.mock.timers.tick(1_000)
    workAt(t, Date.now())
    await t.s.reconcileLeadWakeActivityAsync(await t.s.getWorkspaceByIdAsync(t.lead.workspaceId),
      await t.s.getAgentInstanceByIdAsync(t.lead.id))
  })
  // The lead pane turns busy after the pending boundary, so the prepared write is refused.
  const refuseWriteAfterPreparation = () => afterPreparation(async () => { t.pane.leadBusy = true })
  return { t, answerWithWork, period, slotState, schedule, instruct, why, raceWorkBeforeWrite, refuseWriteAfterPreparation }
}

// The submission receipt is family-independent: a Codex routine wake stays an 'inserted' attempt
// for agent-turn verification, yet its verified terminal submission still answers its generation.
for (const [family, start] of [['claude', 1_800_930_000_000], ['codex', 1_800_980_000_000]] as const) test(`a ${family} lead that answers an unchanged supervision wake with bound work is not re-woken every period`, async ctx => {
  const { t, answerWithWork, period, slotState, schedule, why } = await supervised(ctx, `ws-supervision-superseded-${family}`, start, family)
  try {
    await period()
    assert.equal(enters(t), 1, `the first configured period checks in once: ${why()}`)
    await answerWithWork()

    for (let n = 2; n <= 5; n++) {
      await period()
      assert.equal(slotState(), 'superseded', `period ${n}: the answer superseded the delivered slot: ${why()}`)
      assert.equal(enters(t), 1, `period ${n} with an answered unchanged state submits no turn: ${why()}`)
      assert.equal(t.outcome(), 'suppressed_unchanged')
      assert.equal(schedule().pending_period_at, null, `period ${n} is settled instead of retried on every tick`)
      await answerWithWork()
    }
  } finally { await tick(100); await t.db.close() }
})

test('after a superseded answer, new lead-addressed attention still reaches the lead on the next period', async ctx => {
  const { t, answerWithWork, period, instruct, why } = await supervised(ctx, 'ws-supervision-superseded-new', 1_800_940_000_000)
  try {
    await period()
    assert.equal(enters(t), 1)
    await answerWithWork()
    await period()
    assert.equal(enters(t), 1, `unchanged state stays quiet: ${why()}`)

    await instruct('Lead: route the new review handoff')
    await period()
    assert.equal(enters(t), 2, `new lead-addressed attention is delivered: ${why()}`)
  } finally { await tick(100); await t.db.close() }
})

test('work recorded before the wake was delivered does not answer it', async ctx => {
  const { t, period, schedule, why } = await supervised(ctx, 'ws-supervision-work-before-delivery', 1_800_950_000_000)
  try {
    workAt(t, Date.now())
    await period()
    assert.equal(enters(t), 1)
    await period()
    assert.equal(enters(t), 1, 'the exact pending prompt still prevents a duplicate submission')
    assert.notEqual(t.outcome(), 'suppressed_unchanged', `no answer after delivery means the state is not settled as seen: ${why()}`)
    assert.notEqual(schedule().pending_period_at, null, 'the unanswered period stays pending for bounded recovery')
  } finally { await tick(100); await t.db.close() }
})

for (const [family, start] of [['claude', 1_800_960_000_000], ['codex', 1_800_990_000_000]] as const) test(`${family}: bound work after delivery is prepared but before the prompt is written does not answer the wake`, async ctx => {
  const { t, period, slotState, why, raceWorkBeforeWrite } = await supervised(ctx, `ws-supervision-race-first-${family}`, start, family)
  try {
    const raced = raceWorkBeforeWrite()
    await period()
    assert.equal(raced(), true, 'the work landed between the pending boundary and the write')
    assert.equal(enters(t), 0, `the superseded token cancelled the write: ${why()}`)
    assert.equal(slotState(), 'superseded', 'the slot carries this delivery fingerprint without a submitted prompt')
    await period()
    assert.equal(enters(t), 1, `the unsubmitted wake still reaches the lead on the next period: ${why()}`)
  } finally { await tick(100); await t.db.close() }
})

test('an earlier submitted wake does not answer a later delivery whose write was cancelled', async ctx => {
  const { t, answerWithWork, period, instruct, slotState, why, raceWorkBeforeWrite } = await supervised(ctx, 'ws-supervision-race-history', 1_800_970_000_000)
  try {
    await period()
    assert.equal(enters(t), 1)
    await answerWithWork()

    await instruct('Lead: route the new review handoff')
    const raced = raceWorkBeforeWrite()
    await period()
    assert.equal(raced(), true, 'the work landed between the pending boundary and the write')
    assert.equal(enters(t), 1, `the new delivery was cancelled before its write: ${why()}`)
    assert.equal(slotState(), 'superseded')
    await period()
    assert.equal(enters(t), 2, `the older submitted attempt is not attributed to the new generation: ${why()}`)
  } finally { await tick(100); await t.db.close() }
})

test('a write refused after delivery is prepared is not answered by later bound work', async ctx => {
  const { t, answerWithWork, period, why, refuseWriteAfterPreparation } = await supervised(ctx, 'ws-supervision-refused-write', 1_801_000_000_000)
  try {
    const refused = refuseWriteAfterPreparation()
    await period()
    assert.equal(refused(), true, 'the pane turned busy between the pending boundary and the write')
    assert.equal(enters(t), 0, `the busy pane refused the prepared write: ${why()}`)
    t.pane.leadBusy = undefined
    await answerWithWork()
    await period()
    assert.equal(enters(t), 1, `the refused wake still reaches the lead after its unrelated work: ${why()}`)
  } finally { await tick(100); await t.db.close() }
})
