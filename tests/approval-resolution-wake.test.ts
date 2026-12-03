process.env.NODE_ENV = 'test'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { MemoryService, type ApprovalRequestRecord } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Task b77b94fb: an operator approval or denial wakes the requesting agent at once through the
// guarded prompt path, with durable state on the approval row for retry and audit.

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const engines = ['sqlite', 'postgres'] as const
const OPERATOR_DRAFT = 'agent idle\n> draft a reply to the operator'

async function openDb(t: TestContext, engine: 'sqlite' | 'postgres') {
  if (engine === 'sqlite') return createTestMemoryDb()
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry: any) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

async function setup(t: TestContext, engine: 'sqlite' | 'postgres', options: { schedulerDisabled?: boolean } = {}) {
  const db = await openDb(t, engine)
  if (!db) return null
  const calls: string[][] = []
  const pane = { draft: false, command: 'claude' }
  const capturePane = createPaneCaptureStub()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    wakeInputRecheckDelayMs: 0,
    backgroundTimersDisabled: true,
    schedulerDisabled: options.schedulerDisabled,
    hostMachineIdReader: () => 'fixture-host-f8c462eb',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      if (args[0] === 'capture-pane' && pane.draft) return { status: 0, stdout: OPERATOR_DRAFT, stderr: '' }
      // A live pane reports its width. These cases model a full-width pane in which the one-line
      // decision prompt (about 175 columns) fits; a narrower or unmeasured Claude pane routes a
      // directed prompt through the durable channel instead (claude-directed-wake.test.ts).
      if (args[0] === 'display-message' && args.includes('#{pane_width}')) return { status: 0, stdout: '200\n', stderr: '' }
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: `${pane.command}\n`, stderr: '' }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  const suffix = randomUUID().slice(0, 8)
  const wsId = `ws-approval-wake-${suffix}`
  await service.upsertWorkspaceAsync({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  const register = async (workspaceId: string, name: string, pane: number, bind = true) => {
    const sessionId = `sess-${name}-${suffix}`
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId })
    const tmuxSessionName = `tns-codorq-aw-${name}-${suffix}`
    const paneId = namespacedPaneId(pane)
    provider.declare({ id: paneId, session: tmuxSessionName, window: 0, index: pane, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId, agentId: agent.id, sessionId, tmuxSessionName, primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(pane)
    })
    if (bind) {
      // SessionStart already created a stable-pane binding; name that same pane when updating it.
      await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId, tmuxSessionName, tmuxWindowIndex: 0, tmuxPaneIndex: pane, tmuxPaneId: paneId })
    } else {
      // Start with valid provenance, then model a requester whose pane/process has gone.
      // Session start materializes a binding, so remove it as well as the injected topology.
      provider.retire(paneId)
      const binding = await service.getTerminalBinding(agent.id, workspaceId)
      if (binding) await service.deleteTerminalBinding(binding.id)
      if (engine === 'sqlite') db.raw().prepare('UPDATE sessions SET pid = NULL WHERE id = ?').run(sessionId)
      else await db.getAdapter().requirePostgres().query('UPDATE sessions SET pid = NULL WHERE id = $1', [sessionId])
    }
    return { agent, sessionId, paneId, target: `${tmuxSessionName}:0.${pane}` }
  }
  const requestApproval = async (requester: { agent: { id: string }; sessionId: string }, workspaceId = wsId, extraMetadata: Record<string, unknown> = {}) => {
    const approval = await service.createApprovalRequestAsync({
      workspaceId,
      agentId: requester.agent.id,
      sessionId: requester.sessionId,
      requestType: 'push',
      description: 'Push the fix branch',
      metadata: { taskId: 'task-approval-wake', ...extraMetadata }
    })
    await service.updateAgentInstanceAsync({
      agentId: requester.agent.id,
      metadata: { activityState: 'waiting_for_human', waitingForHumanApprovalId: approval.id }
    })
    return approval
  }
  const pastesTo = (target: string) => calls.filter((c) => c[0] === 'paste-buffer' && c.includes(target)).length
  const pastedPrompts = () => calls
    .filter((c) => c[0] === 'set-buffer')
    .map((c) => c[c.length - 1])
    .filter((text) => text.includes('approval '))
  const read = async (id: string) => (await service.getApprovalRequestByIdAsync(id))!
  return { db, service, provider, calls, pane, wsId, register, requestApproval, pastesTo, pastedPrompts, read }
}

function agentWake(approval: ApprovalRequestRecord): Record<string, any> {
  const wake = approval.metadata?.agentWake
  assert.ok(wake && typeof wake === 'object', 'approval carries durable agentWake state')
  return wake as Record<string, any>
}

for (const engine of engines) {
  for (const status of ['approved', 'denied'] as const) {
    test(`[${engine}] ${status} decision persists first and wakes only the requesting agent once`, async (t) => {
      const fx = await setup(t, engine)
      if (!fx) return
      try {
        const requester = await fx.register(fx.wsId, 'req', 1)
        const bystander = await fx.register(fx.wsId, 'other', 2)
        const otherWsId = `${fx.wsId}-b`
        await fx.service.upsertWorkspaceAsync({ id: otherWsId, title: otherWsId, paths: [`/tmp/${otherWsId}`] })
        const foreign = await fx.register(otherWsId, 'foreign', 3)
        const approval = await fx.requestApproval(requester)
        fx.calls.length = 0

        const resolved = await fx.service.resolveApprovalRequestAsync(
          { id: approval.id, status, decidedBy: 'operator-ui', metadata: { resolvedFrom: 'operator-ui' } },
          { route: 'operator_ui' }
        )

        assert.equal(resolved.status, status)
        assert.equal(fx.pastesTo(requester.target), 1, 'requesting agent pane receives exactly one wake')
        assert.equal(fx.pastesTo(bystander.target), 0, 'another agent in the workspace is not woken')
        assert.equal(fx.pastesTo(foreign.target), 0, 'an agent in another workspace is not woken')
        const prompts = fx.pastedPrompts()
        assert.equal(prompts.length, 1)
        assert.match(prompts[0], new RegExp(`^codorq-wake: approval ${approval.id} ${status} for task task-approval-wake`))
        assert.match(prompts[0], /recorded, not executed; read the decision via workspace_my_work/)
        assert.match(prompts[0], /before acting$/)

        const stored = await fx.read(approval.id)
        assert.equal(stored.status, status, 'the decision is durable')
        const wake = agentWake(stored)
        assert.equal(wake.state, 'delivered')
        assert.equal(wake.attempts, 1)
        assert.ok(wake.deliveredAt)
        const agent = await fx.service.getAgentInstanceByIdAsync(requester.agent.id)
        assert.equal(agent?.metadata?.activityState, 'active', 'waiting_for_human is cleared before the wake')

        if (engine === 'sqlite') {
          const rows = fx.service.listChannelHistory(`workspace/${fx.wsId}/agent/${requester.agent.id}`, 20)
          const row = rows.find((r) => (r.metadata as any)?.kind === 'approval_resolution')
          assert.ok(row, 'decision is posted to the requesting agent topic for channelAttention')
          assert.equal((row!.metadata as any).approval.id, approval.id)
          assert.equal((row!.metadata as any).approval.status, status)
          assert.deepEqual((row!.metadata as any).audience, [{ type: 'agent', agentId: requester.agent.id }])
        }
      } finally {
        await fx.db.close()
      }
    })
  }

  test(`[${engine}] routine wake switches and a disabled scheduler do not suppress a decision wake`, async (t) => {
    const fx = await setup(t, engine, { schedulerDisabled: true })
    if (!fx) return
    try {
      await fx.service.upsertWorkspaceAsync({
        id: fx.wsId, title: fx.wsId, paths: [`/tmp/${fx.wsId}`],
        metadata: { routineWorkerWakeEnabled: false, routineLeadWakeEnabled: false }
      })
      const requester = await fx.register(fx.wsId, 'req', 1)
      const approval = await fx.requestApproval(requester)
      fx.calls.length = 0

      await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })

      assert.equal(fx.pastesTo(requester.target), 1)
      assert.equal(agentWake(await fx.read(approval.id)).state, 'delivered')
    } finally {
      await fx.db.close()
    }
  })

  test(`[${engine}] a busy recipient keeps one pending wake until it can be delivered`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1)
      const approval = await fx.requestApproval(requester)
      fx.pane.draft = true
      fx.calls.length = 0

      await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
      assert.equal(fx.pastesTo(requester.target), 0, 'operator draft in the composer is never overwritten')
      let wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'pending')
      assert.equal(wake.attempts, 1)
      assert.equal(wake.lastReason, 'user_input_present')

      const retry = (fx.service as any).retryApprovalAgentWakesForWorkspaceAsync.bind(fx.service)
      const start = Date.parse(wake.lastAttemptAt)
      await retry(fx.wsId, start + 5_000)
      assert.equal(agentWake(await fx.read(approval.id)).attempts, 1, 'retries are paced, not sent every tick')

      await retry(fx.wsId, start + 31_000)
      wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'pending', 'still busy: still exactly one pending event')
      assert.equal(wake.attempts, 2)

      fx.pane.draft = false
      await retry(fx.wsId, start + 62_000)
      wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'delivered')
      assert.equal(wake.attempts, 3)
      assert.equal(fx.pastesTo(requester.target), 1, 'delivered once when the pane became idle')

      await retry(fx.wsId, start + 93_000)
      assert.equal(fx.pastesTo(requester.target), 1, 'a delivered wake is never re-sent')
      assert.equal(agentWake(await fx.read(approval.id)).attempts, 3)
    } finally {
      await fx.db.close()
    }
  })

  test(`[${engine}] repeated and concurrent resolutions record one decision and send one wake`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1)
      const approval = await fx.requestApproval(requester)
      fx.calls.length = 0

      const results = await Promise.allSettled([
        fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' }),
        fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'denied', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
      ])
      const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<ApprovalRequestRecord>[]
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
      assert.equal(fulfilled.length, 1, 'exactly one request records the decision')
      assert.equal(rejected.length, 1)
      assert.match(String(rejected[0].reason?.message), /is already (approved|denied)/)

      await assert.rejects(
        fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' }),
        /is already/
      )
      assert.equal(fx.pastesTo(requester.target), 1, 'one decision, one wake')
      const stored = await fx.read(approval.id)
      assert.equal(stored.status, fulfilled[0].value.status, 'the first recorded decision stands')
      assert.equal(agentWake(stored).attempts, 1)
    } finally {
      await fx.db.close()
    }
  })

  test(`[${engine}] a superseded claimant paused before delivery never writes after the takeover`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1)
      const approval = await fx.requestApproval(requester)
      const service = fx.service as any
      const original = service.sendCheckInPromptAsync.bind(service)
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      let entered!: () => void
      const firstEntered = new Promise<void>((resolve) => { entered = resolve })
      let calls = 0
      service.sendCheckInPromptAsync = async (input: unknown) => {
        calls++
        if (calls === 1) {
          entered()
          await gate
        }
        return original(input)
      }
      fx.calls.length = 0

      const resolving = fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
      await firstEntered
      const claimedByFirst = agentWake(await fx.read(approval.id))
      assert.equal(claimedByFirst.state, 'delivering')

      await service.attemptApprovalAgentWakeAsync(approval.id, Date.parse(claimedByFirst.lastAttemptAt) + 121_000)
      assert.equal(fx.pastesTo(requester.target), 1, 'the takeover delivers once')
      assert.equal(agentWake(await fx.read(approval.id)).state, 'delivered')

      release()
      await resolving
      assert.equal(calls, 2)
      assert.equal(fx.pastesTo(requester.target), 1, 'the superseded claimant is fenced before the pane write')
      const wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'delivered')
      assert.equal(wake.attempts, 2)
      assert.equal(wake.claimToken, undefined)
    } finally {
      await fx.db.close()
    }
  })

  test(`[${engine}] a stale in-flight send is settled as unknown and never replayed`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1)
      const approval = await fx.requestApproval(requester)
      fx.pane.draft = true
      await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
      fx.pane.draft = false
      const pending = await fx.read(approval.id)
      const sendingAt = new Date(Date.now() - 5 * 60_000).toISOString()
      const crashed = { ...pending.metadata, agentWake: { ...agentWake(pending), state: 'sending', claimToken: 'crashed-claim', sendingAt } }
      const adapter = fx.db.getAdapter()
      if (adapter.engine === 'postgres') {
        await adapter.requirePostgres().query('UPDATE approvals SET metadata_json = $1 WHERE id = $2', [JSON.stringify(crashed), approval.id])
      } else {
        adapter.requireSqlite().prepare('UPDATE approvals SET metadata_json = ? WHERE id = ?').run(JSON.stringify(crashed), approval.id)
      }
      fx.calls.length = 0

      await (fx.service as any).retryApprovalAgentWakesForWorkspaceAsync(fx.wsId)
      const wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'failed')
      assert.equal(wake.lastReason, 'delivery_outcome_unknown')
      assert.equal(fx.calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'an unknown outcome is not resent')
      await (fx.service as any).retryApprovalAgentWakesForWorkspaceAsync(fx.wsId, Date.now() + 60_000)
      assert.equal(fx.calls.filter((c) => c[0] === 'paste-buffer').length, 0)
    } finally {
      await fx.db.close()
    }
  })

  test(`[${engine}] concurrent immediate and scheduler attempts claim one delivery`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1)
      const approval = await fx.requestApproval(requester)
      fx.pane.draft = true
      await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
      fx.pane.draft = false
      const start = Date.parse(agentWake(await fx.read(approval.id)).lastAttemptAt)
      fx.calls.length = 0
      const service = fx.service as any
      await Promise.all([
        service.attemptApprovalAgentWakeAsync(approval.id, start + 31_000),
        service.retryApprovalAgentWakesForWorkspaceAsync(fx.wsId, start + 31_000),
        service.attemptApprovalAgentWakeAsync(approval.id, start + 31_000)
      ])
      assert.equal(fx.pastesTo(requester.target), 1)
      const wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'delivered')
      assert.equal(wake.attempts, 2, 'one initial refusal plus exactly one claimed retry')
    } finally {
      await fx.db.close()
    }
  })

  for (const status of ['paused', 'draining'] as const) {
    test(`[${engine}] a workspace ${status} while the delivery fence commits receives no wake and stays retryable`, async (t) => {
      const fx = await setup(t, engine)
      if (!fx) return
      try {
        const requester = await fx.register(fx.wsId, 'req', 1)
        const approval = await fx.requestApproval(requester)
        const service = fx.service as any
        const original = service.sendCheckInPromptAsync.bind(service)
        let fenced = 0
        service.sendCheckInPromptAsync = async (input: any) => original({
          ...input,
          deliveryFence: async () => {
            const ok = await input.deliveryFence()
            fenced++
            await fx.service.setWorkspaceStatusAsync(fx.wsId, status)
            return ok
          }
        })
        fx.calls.length = 0

        await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
        assert.equal(fenced, 1, 'the claim reached the fence')
        assert.equal(fx.pastesTo(requester.target), 0, `no pane write into a ${status} workspace`)
        let wake = agentWake(await fx.read(approval.id))
        assert.equal(wake.state, 'pending', 'a hold observed after the fence is a known no-write refusal')
        assert.equal(wake.lastReason, 'workspace_paused_or_draining')

        service.sendCheckInPromptAsync = original
        await fx.service.setWorkspaceStatusAsync(fx.wsId, 'active')
        await service.retryApprovalAgentWakesForWorkspaceAsync(fx.wsId, Date.parse(wake.lastAttemptAt) + 31_000)
        wake = agentWake(await fx.read(approval.id))
        assert.equal(wake.state, 'delivered')
        assert.equal(fx.pastesTo(requester.target), 1)
      } finally {
        await fx.db.close()
      }
    })
  }

  test(`[${engine}] a pane identity change while the delivery fence commits receives no wake`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1)
      const approval = await fx.requestApproval(requester)
      const service = fx.service as any
      const original = service.sendCheckInPromptAsync.bind(service)
      service.sendCheckInPromptAsync = async (input: any) => original({
        ...input,
        deliveryFence: async () => {
          const ok = await input.deliveryFence()
          fx.pane.command = 'zsh'
          fx.provider.configure(requester.paneId, { family: 'zsh' })
          return ok
        }
      })
      fx.calls.length = 0

      await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
      assert.equal(fx.pastesTo(requester.target), 0, 'a pane that no longer runs the agent is not written to')
      const wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'pending')
      assert.equal(wake.lastReason, 'dead_session')
    } finally {
      await fx.db.close()
    }
  })

  test(`[${engine}] the non-pane attention path re-reads the hold after the fence and writes nothing`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1)
      const agent = await fx.service.getAgentInstanceByIdAsync(requester.agent.id)
      let fenced = 0
      const result = await (fx.service as any).sendWakeToBindingAsync({
        workspaceId: fx.wsId,
        agent,
        prompt: 'codorq-wake: approval test',
        taskId: 'system-prompt',
        title: 'System check-in',
        reason: 'system_prompt',
        skipTerminalInjection: true,
        overrideUnackableWake: true,
        deliveryFence: async () => {
          fenced++
          await fx.service.setWorkspaceStatusAsync(fx.wsId, 'paused')
          return true
        }
      })
      assert.equal(fenced, 1)
      assert.deepEqual(result, { ok: false, reason: 'workspace_paused_or_draining' })
      const rows = await (fx.db.getAdapter().engine === 'postgres'
        ? fx.db.getAdapter().requirePostgres().query("SELECT COUNT(*)::int AS n FROM messages WHERE content LIKE 'Durable attention event:%'").then((r: any) => r.rows[0].n)
        : Promise.resolve((fx.db.getAdapter().requireSqlite().prepare("SELECT COUNT(*) AS n FROM messages WHERE content LIKE 'Durable attention event:%'").get() as any).n))
      assert.equal(rows, 0, 'no durable attention event is written')
      assert.equal(fx.calls.filter((c) => c[0] === 'paste-buffer').length, 0)
    } finally {
      await fx.db.close()
    }
  })

  for (const outcome of ['sent', 'failed', 'thrown'] as const) {
    test(`[${engine}] a pending-approval notification that completes (${outcome}) after the decision keeps the decision and its wake journal`, async (t) => {
      const fx = await setup(t, engine)
      if (!fx) return
      try {
        const requester = await fx.register(fx.wsId, 'req', 1)
        const approval = await fx.requestApproval(requester, fx.wsId, { notificationDelayMs: 0 })
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        let entered!: () => void
        const sending = new Promise<void>((resolve) => { entered = resolve })
        const notifying = fx.service.processPendingOperatorNotificationsAsync({
          enabled: true,
          delayMs: 0,
          cooldownMs: 0,
          channel: 'slack',
          send: async () => {
            entered()
            await gate
            if (outcome === 'thrown') throw new Error('webhook unreachable')
            return outcome === 'sent' ? { ok: true } : { ok: false, error: 'webhook 500' }
          }
        })
        await sending

        fx.pane.draft = true
        await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
        const decided = await fx.read(approval.id)
        assert.equal(agentWake(decided).state, 'pending')

        release()
        await notifying
        const stored = await fx.read(approval.id)
        assert.equal(stored.status, 'approved')
        assert.equal(stored.metadata?.decidedByKind, 'operator_ui', 'decision attribution survives')
        const wake = agentWake(stored)
        assert.equal(wake.state, 'pending', 'the wake journal is not erased')
        assert.equal(wake.attempts, 1)
        const notification = stored.metadata?.operatorNotification as Record<string, any>
        assert.equal(notification.resolvedStatus, 'approved', 'the resolution notification fields are kept')
        assert.equal(notification.status, (decided.metadata?.operatorNotification as any).status, 'a late send does not rewrite the resolved notification status')
        assert.ok(notification.lastAttemptedAt, 'the attempt itself is still recorded')
        if (outcome === 'sent') assert.ok(notification.sentAt)
        else assert.ok(notification.error)

        fx.pane.draft = false
        fx.calls.length = 0
        await (fx.service as any).retryApprovalAgentWakesForWorkspaceAsync(fx.wsId, Date.parse(wake.lastAttemptAt) + 31_000)
        assert.equal(fx.pastesTo(requester.target), 1, 'exactly one later wake')
        assert.equal(agentWake(await fx.read(approval.id)).state, 'delivered')
      } finally {
        await fx.db.close()
      }
    })
  }

  for (const scenario of ['idle pane', 'busy pane', 'stale send'] as const) {
    test(`[${engine}] an unsettled wake from a decision older than a day is still found and settled visibly (${scenario})`, async (t) => {
      const fx = await setup(t, engine)
      if (!fx) return
      try {
        const requester = await fx.register(fx.wsId, 'req', 1)
        const approval = await fx.requestApproval(requester)
        fx.pane.draft = true
        await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
        const pending = await fx.read(approval.id)
        const longAgo = new Date(Date.now() - 25 * 60 * 60_000).toISOString()
        const aged = {
          ...pending.metadata,
          agentWake: scenario === 'stale send'
            ? { ...agentWake(pending), state: 'sending', claimToken: 'outage-claim', sendingAt: longAgo, lastAttemptAt: longAgo, requestedAt: longAgo }
            : { ...agentWake(pending), lastAttemptAt: longAgo, requestedAt: longAgo }
        }
        const adapter = fx.db.getAdapter()
        if (adapter.engine === 'postgres') {
          await adapter.requirePostgres().query('UPDATE approvals SET metadata_json = $1, decided_at = $2 WHERE id = $3', [JSON.stringify(aged), longAgo, approval.id])
        } else {
          adapter.requireSqlite().prepare('UPDATE approvals SET metadata_json = ?, decided_at = ? WHERE id = ?').run(JSON.stringify(aged), longAgo, approval.id)
        }
        fx.pane.draft = scenario === 'busy pane'
        fx.calls.length = 0

        await (fx.service as any).retryApprovalAgentWakesForWorkspaceAsync(fx.wsId)
        const stored = await fx.read(approval.id)
        const wake = agentWake(stored)
        assert.equal(wake.state, 'failed', 'the aged journal is settled, not stranded')
        assert.equal(wake.lastReason, scenario === 'stale send' ? 'delivery_outcome_unknown' : 'wake_window_expired')
        assert.equal(wake.claimToken, undefined)
        assert.equal(stored.status, 'approved', 'the decision is unchanged')
        assert.equal(fx.calls.filter((c) => c[0] === 'paste-buffer').length, 0, 'a day-old decision is not announced late')
        if (engine === 'sqlite') {
          const feed = fx.service.listChannelHistory(`workspace/${fx.wsId}/instructions`, 20)
          assert.ok(feed.some((r) => (r.metadata as any)?.kind === 'approval_wake_failed' && (r.metadata as any)?.approval?.id === approval.id), 'operator-visible settlement')
        }
        await (fx.service as any).retryApprovalAgentWakesForWorkspaceAsync(fx.wsId)
        assert.equal(agentWake(await fx.read(approval.id)).failedAt, wake.failedAt, 'settled once')
      } finally {
        await fx.db.close()
      }
    })
  }

  test(`[${engine}] failed delivery stays visible and never reverses the decision`, async (t) => {
    const fx = await setup(t, engine)
    if (!fx) return
    try {
      const requester = await fx.register(fx.wsId, 'req', 1, false)
      const approval = await fx.requestApproval(requester)
      fx.calls.length = 0

      await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'denied', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
      let wake = agentWake(await fx.read(approval.id))
      assert.equal(wake.state, 'pending', 'an unreachable pane is retried, not dropped')
      assert.ok(wake.lastReason)

      const retry = (fx.service as any).retryApprovalAgentWakesForWorkspaceAsync.bind(fx.service)
      await retry(fx.wsId, Date.parse(wake.requestedAt) + 31 * 60_000)
      const stored = await fx.read(approval.id)
      wake = agentWake(stored)
      assert.equal(wake.state, 'failed', 'the retry window closes with a visible failure')
      assert.ok(wake.failedAt)
      assert.equal(stored.status, 'denied', 'a failed wake never reverses the recorded decision')
      assert.equal(fx.calls.filter((c) => c[0] === 'paste-buffer').length, 0)

      if (engine === 'sqlite') {
        const feed = fx.service.listChannelHistory(`workspace/${fx.wsId}/instructions`, 20)
        assert.ok(
          feed.some((r) => (r.metadata as any)?.kind === 'approval_wake_failed' && (r.metadata as any)?.approval?.id === approval.id),
          'the operator feed shows the undelivered wake'
        )
      }

      await retry(fx.wsId, Date.parse(wake.requestedAt) + 40 * 60_000)
      assert.equal(agentWake(await fx.read(approval.id)).attempts, wake.attempts, 'a failed wake is settled, not retried forever')
    } finally {
      await fx.db.close()
    }
  })
}

test('[sqlite] the scheduler tick retries a pending decision wake', async (t) => {
  const fx = await setup(t, 'sqlite')
  if (!fx) return
  try {
    const requester = await fx.register(fx.wsId, 'req', 1)
    const approval = await fx.requestApproval(requester)
    fx.pane.draft = true
    await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
    const pending = await fx.read(approval.id)
    assert.equal(agentWake(pending).state, 'pending')
    const rewound = { ...pending.metadata, agentWake: { ...agentWake(pending), lastAttemptAt: new Date(Date.now() - 60_000).toISOString() } }
    fx.db.getAdapter().requireSqlite().prepare('UPDATE approvals SET metadata_json = ? WHERE id = ?').run(JSON.stringify(rewound), approval.id)
    fx.pane.draft = false
    fx.calls.length = 0

    await (fx.service as any).runIdleWakeTick()

    assert.equal(fx.pastesTo(requester.target), 1)
    assert.equal(agentWake(await fx.read(approval.id)).state, 'delivered')
  } finally {
    await fx.db.close()
  }
})
