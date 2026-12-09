process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { enters, heartbeat, setup, tick } from './support/lead-wake-session-cadence-fixture.js'

const INTERVAL_MS = 120_000

async function supervised(ctx: TestContext, wsId: string, start: number) {
  ctx.mock.timers.enable({ apis: ['Date'], now: start })
  const t = await setup(wsId, { livePane: true })
  t.service.upsertWorkspace({ id: t.lead.workspaceId, title: 'Configured supervision', paths: [`/tmp/${wsId}`],
    metadata: { routineLeadWakeEnabled: true, leadWakeIntervalSec: INTERVAL_MS / 1000 } })
  t.s.getDispatchableAgentsAsync = async () => ({ dispatchable: [], diagnostics: [] })
  // Only configured supervision periods drive these cases; separate lead event wakes (such as the
  // one-time ready-backlog exhaustion notice of this empty fixture) are out of scope.
  t.s.maybeWakeLeadForEventAsync = () => {}
  // The first call only anchors the configured schedule; each later period is one interval on.
  await t.s.runLeadSupervisionPeriodAsync(t.lead.workspaceId)
  const why = () => JSON.stringify({ decision: t.s.leadWakeLastDecision.get(t.key),
    scheduler: t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/scheduler`, 20).slice(-4).map((row) => row.message) })
  const recipient = t.service.withMcpSession('supervised-lead', undefined, 'sess-lead')
  ;(recipient as any).maybeWakeLeadForEventAsync = () => {}
  const checkIn = () => recipient.workspaceMyWork(t.lead.workspaceId, t.lead.id, 10, { callerVerified: true })
  const period = async () => {
    ctx.mock.timers.tick(INTERVAL_MS)
    await heartbeat(t)
    await t.s.runLeadSupervisionPeriodAsync(t.lead.workspaceId)
    await tick(200)
  }
  const schedule = () => t.db.raw().prepare('SELECT * FROM lead_wake_supervision WHERE workspace_id = ?').get(t.lead.workspaceId) as any
  const instruct = async (content: string) => {
    const topic = `workspace/${t.lead.workspaceId}/agent/${t.lead.id}`
    await t.service.upsertSessionAsync({ id: topic, agent: 'system', metadata: { workspaceId: t.lead.workspaceId } })
    await t.service.addMessageAsync({ sessionId: topic, role: 'user', content, metadata: { type: 'instruction' } })
  }
  return { t, checkIn, period, schedule, instruct, why }
}

test('acknowledged unchanged lead state does not submit a turn on every configured supervision period', async ctx => {
  const { t, checkIn, period, schedule, why } = await supervised(ctx, 'ws-supervision-unchanged', 1_800_900_000_000)
  try {
    await period()
    assert.equal(enters(t), 1, `the first configured period checks in once: ${why()}`)
    await checkIn()

    for (let n = 2; n <= 4; n++) {
      await period()
      assert.equal(enters(t), 1, `period ${n} with an acknowledged unchanged state submits no turn: ${why()}`)
      assert.equal(t.outcome(), 'suppressed_unchanged')
      const row = schedule()
      assert.equal(row.pending_period_at, null, `period ${n} is settled instead of retried on every tick`)
      assert.ok(Number(row.next_due_at) > Date.now(), `period ${n} re-anchors the next configured deadline`)
    }
  } finally { await tick(100); await t.db.close() }
})

test('an unchanged operator notice is not resubmitted, while a new lead-addressed instruction still reaches the lead', async ctx => {
  const { t, checkIn, period, instruct, why } = await supervised(ctx, 'ws-supervision-operator-notice', 1_800_910_000_000)
  try {
    const human = `workspace/${t.lead.workspaceId}/human`
    await t.service.upsertSessionAsync({ id: human, agent: 'system', metadata: { workspaceId: t.lead.workspaceId } })
    await t.service.addMessageAsync({ sessionId: human, role: 'human',
      content: 'Operator decision recorded; nothing further is needed yet' })
    await period()
    assert.equal(enters(t), 1, 'the period carrying the operator notice is delivered')
    await checkIn()

    await period()
    await period()
    assert.equal(enters(t), 1, 'the same operator notice does not wake the lead again')

    await instruct('Lead: route the new review handoff')
    await period()
    assert.equal(enters(t), 2, `new lead-addressed attention is delivered on the next period: ${why()}`)
  } finally { await tick(100); await t.db.close() }
})

test('an unacknowledged supervision wake keeps the existing pending fence instead of being settled as unchanged', async ctx => {
  const { t, period, schedule } = await supervised(ctx, 'ws-supervision-unacknowledged', 1_800_920_000_000)
  try {
    await period()
    assert.equal(enters(t), 1)
    await period()
    assert.equal(enters(t), 1, 'the exact pending prompt still prevents a duplicate submission')
    assert.notEqual(t.outcome(), 'suppressed_unchanged', 'no acknowledgement means the state is not settled as seen')
    assert.notEqual(schedule().pending_period_at, null, 'the undelivered period stays pending for bounded recovery')
  } finally { await tick(100); await t.db.close() }
})
