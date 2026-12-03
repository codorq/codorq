import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import type { MemoryServiceOptions } from '../src/core/service-options.js'
import type { MemoryDb } from '../src/db/index.js'
import { createServiceLifetime, type ServiceWorkScope } from '../src/runtime/service-lifetime.js'

// Sources only until separately admitted. The executor must supply its private
// TMPDIR. Fixtures allocate fresh case directories there and remove only those
// directories after awaited close, including failed assertions. No init(), real
// adapter, listener or terminal is used. Filesystem and import-graph effects
// require fresh assessment before execution; this is not native lifecycle QA.
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(t: TestContext, name: string, query = async (_sql: string, _values?: unknown[]) => ({ rows: [] as unknown[] })) {
  const runTmpRoot = resolve(tmpdir())
  const dataDir = mkdtempSync(join(runTmpRoot, `codorq-shutdown-${name}-`))
  const roots = new Set<MemoryService>()
  const releases: Array<() => void> = []
  t.after(async () => {
    // A failed assertion must not strand a fake write behind its test gate.
    for (const release of releases) release()
    try {
      const closed = await Promise.allSettled([...roots].map(service => service.close()))
      const failures = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (failures.length) throw new AggregateError(failures, 'fixture_service_close_failed')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
  assert.equal(dirname(dataDir), runTmpRoot)
  const adapter = { engine: 'postgres', requirePostgres: () => ({ query }) }
  const db = { getAdapter: () => adapter } as unknown as MemoryDb
  const options: MemoryServiceOptions = {
    dataDir,
    namespace: `shutdown-${name}`,
    redactSensitive: true,
    policy: 'default', sensitivity: 'private',
    backgroundTimersDisabled: true, startupSweepsDisabled: true,
    semantic: {
      enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384,
      minScore: 0.22, maxCandidates: 400, scoreWeight: 2, vectorWeight: 0.7,
      ftsWeight: 0.3, commandTimeoutMs: 8000, httpTimeoutMs: 8000
    }
  }
  const createRoot = () => {
    const service = new MemoryService(db, options)
    roots.add(service)
    assert.equal(Reflect.get(service, 'taskFileMirrorBaseDir').call(service), dataDir)
    return service
  }
  return { service: createRoot(), options, createRoot, releaseOnTeardown: (...callbacks: Array<() => void>) => releases.push(...callbacks) }
}

function work(service: MemoryService): ServiceWorkScope {
  return Reflect.get(service, 'work') as ServiceWorkScope
}

async function settleMicrotasks() {
  // Let an incorrectly unowned close settle before checking the deferred gate.
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test('closing includes a child admitted by still-running work and refuses unrelated admission', async () => {
  const lifetime = createServiceLifetime()
  const parent = lifetime.scope(), child = lifetime.scope()
  const started = deferred(), resume = deferred(), childStarted = deferred(), write = deferred()
  const events: string[] = []
  const admitted = parent.run(async () => {
    started.resolve()
    await resume.promise
    void child.run(async () => {
      childStarted.resolve()
      await write.promise
      events.push('child write')
    })
  })
  await started.promise
  const close = lifetime.close().then(() => { events.push('storage close') })
  await assert.rejects(child.run(async () => undefined), /service_lifetime_closing/)
  resume.resolve()
  await admitted
  await childStarted.promise
  await settleMicrotasks()
  assert.deepEqual(events, [])
  write.resolve()
  await close
  assert.deepEqual(events, ['child write', 'storage close'])
})

test('real operator, actor and MCP wrappers share work ownership without sharing authority changes', async t => {
  const { service, options, createRoot, releaseOnTeardown } = fixture(t, 'contexts')
  const operator = service.withVerifiedOperator()
  const actor = service.withVerifiedActor('actor-a')
  const mcp = actor.withMcpSession('transport-a', '/synthetic/channel.sock', 'session-a')
  const option = (context: MemoryService) => Reflect.get(context, 'options') as MemoryServiceOptions
  assert.notEqual(operator, service)
  assert.equal(option(service).verifiedOperator, undefined)
  assert.equal(option(operator).verifiedOperator, true)
  assert.equal(option(actor).verifiedOperator, undefined)
  assert.equal(option(actor).verifiedActorAgentId, 'actor-a')
  assert.equal(option(mcp).mcpSessionId, 'transport-a')
  assert.equal(option(mcp).mcpRuntimeSessionId, 'session-a')
  assert.equal(option(actor).mcpSessionId, undefined)
  assert.equal(option(mcp).namespace, options.namespace)
  assert.equal(option(mcp).lifetime, option(service).lifetime)
  assert.equal(option(operator).lifetimeOwner, false)
  assert.equal(options.lifetime, undefined) // Reused caller options must not join unrelated roots.
  const unrelated = createRoot()
  assert.notEqual(option(unrelated).lifetime, option(service).lifetime)
  const started = deferred(), write = deferred()
  releaseOnTeardown(write.resolve)
  let storageClosed = false
  const admitted = work(mcp).run(async () => { started.resolve(); await write.promise })
  await started.promise
  const close = service.close().then(() => { storageClosed = true })
  await settleMicrotasks()
  assert.equal(storageClosed, false)
  write.resolve()
  await admitted
  await close
  assert.equal(storageClosed, true)
  await unrelated.close()
})

test('a real operator wrapper debounce is cancelled by root close after the request has returned', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { service } = fixture(t, 'operator-debounce')
  const operator = service.withVerifiedOperator()
  let flushes = 0
  Reflect.set(operator, 'flushLeadWakeAsync', async () => { flushes++ })
  Reflect.get(operator, 'leadWakePending').set('workspace', ['task updated'])
  Reflect.get(operator, 'scheduleLeadWakeFlush').call(operator, 'workspace')
  assert.equal(Reflect.get(operator, 'leadWakeDebounce').size, 1)
  await service.close()
  assert.equal(Reflect.get(operator, 'leadWakeDebounce').size, 0)
  t.mock.timers.tick(10_000)
  await settleMicrotasks()
  assert.equal(flushes, 0)
})

test('the actual queue-empty admission retains its floor and drains the detached write', async t => {
  const { service, releaseOnTeardown } = fixture(t, 'queue-empty')
  const started = deferred(), write = deferred()
  releaseOnTeardown(write.resolve)
  let evaluations = 0, persisted = false, storageClosed = false
  Reflect.set(service, 'evaluateCapacityRunwayAsync', async () => {
    evaluations++
    started.resolve()
    await write.promise
    persisted = true
  })
  service.noteAgentQueueEmpty('workspace', 'agent-a')
  service.noteAgentQueueEmpty('workspace', 'agent-a')
  service.noteAgentQueueEmpty('workspace', 'agent-b')
  await started.promise
  const close = service.close().then(() => { assert.equal(persisted, true); storageClosed = true })
  await settleMicrotasks()
  assert.equal(evaluations, 1)
  assert.equal(storageClosed, false)
  write.resolve()
  await close
})

test('the actual PostgreSQL liveness admission drains both ordered statements before storage close', async t => {
  const first = deferred(), second = deferred(), secondStarted = deferred()
  const events: string[] = []
  const { service, releaseOnTeardown } = fixture(t, 'liveness', async sql => {
    if (sql.includes('UPDATE sessions')) {
      await first.promise
      events.push('session write')
    } else if (sql.includes('UPDATE agent_instances')) {
      secondStarted.resolve()
      await second.promise
      events.push('agent write')
    } else assert.fail('unexpected storage operation')
    return { rows: [] }
  })
  releaseOnTeardown(first.resolve, second.resolve)
  Reflect.get(service, 'touchActorLiveness').call(service, 'actor-a')
  const close = service.close().then(() => { events.push('storage close') })
  first.resolve()
  await secondStarted.promise
  await settleMicrotasks()
  assert.deepEqual(events, ['session write'])
  second.resolve()
  await close
  assert.deepEqual(events, ['session write', 'agent write', 'storage close'])
})

test('a real supervision period can return while its admitted flush still holds root close', async t => {
  const started = deferred(), write = deferred()
  const schedule = {
    interval_sec: 60, last_activity_at: 1, next_due_at: 120001,
    last_scheduled_period_at: 60001, periods_scheduled: 1,
    pending_period_at: 60001, pending_forced: 0, last_escalated_period_at: 0
  }
  const { service, releaseOnTeardown } = fixture(t, 'supervision', async sql => {
    assert.match(sql, /lead_wake_supervision/)
    return { rows: sql.includes('RETURNING *') ? [schedule] : [] }
  })
  releaseOnTeardown(write.resolve)
  Reflect.set(service, 'getWorkspaceByIdAsync', async () => ({ id: 'workspace', leadAgentId: 'lead', status: 'active', metadata: {} }))
  Reflect.set(service, 'getAgentInstanceByIdAsync', async () => ({ id: 'lead', family: 'codex', sessionId: 'session', status: 'active', metadata: {} }))
  Reflect.set(service, 'getEffectiveAgentFamilyPolicyAsync', async () => ({ codex: { effective: true } }))
  Reflect.set(service, 'getLeadWakeCooldownMs', () => ({ cooldownMs: 60_000, multiplier: 1 }))
  let persisted = false, storageClosed = false
  Reflect.set(service, 'flushLeadWakeAsync', async () => { started.resolve(); await write.promise; persisted = true })
  await Reflect.get(service, 'runLeadSupervisionPeriodAsync').call(service, 'workspace')
  await started.promise
  const close = service.close().then(() => { assert.equal(persisted, true); storageClosed = true })
  await settleMicrotasks()
  assert.equal(storageClosed, false)
  write.resolve()
  await close
})

// These are the actual MemoryService ports invoked by tasks-crud's detached
// create/update follow-ups. This does not execute a full legal task transition.
for (const port of [
  'maybeWakeAssignedAgentForTaskAsync', 'maybeWakeRoleReadyAgentForTaskAsync',
  'maybeWakeStageBacklogAfterTransitionAsync', 'maybePromoteUnblockedTasksAsync',
  'maybePromoteWorkflowGateHeldChildrenFromTaskTransitionAsync',
  'maybeWakeLeadOnEmptyExecutableBacklogAsync', 'maybeAutoContinueActorAsync',
  'alertIntegrityViolation'
]) {
  test(`actual task follow-up port ${port} owns its write from an MCP context`, async t => {
    const { service, releaseOnTeardown } = fixture(t, `task-${port}`)
    const scoped = service.withVerifiedActor('actor-a').withMcpSession('transport-a')
    const started = deferred(), write = deferred()
    releaseOnTeardown(write.resolve)
    const events: string[] = []
    Reflect.set(scoped, port, async () => { started.resolve(); await write.promise; events.push('write') })
    const ports = Reflect.get(scoped, 'tasksCrudDeps').call(scoped)
    const admitted = ports[port]({ id: 'task', listId: 'work::workspace-workspace', metadata: {} })
    await started.promise
    const close = service.close().then(() => { events.push('storage close') })
    await settleMicrotasks()
    assert.deepEqual(events, [])
    write.resolve()
    await admitted
    await close
    assert.deepEqual(events, ['write', 'storage close'])
  })
}

test('the actual synchronous PostgreSQL task-event facade owns its detached insert', async t => {
  const started = deferred(), write = deferred()
  const events: string[] = []
  const { service, releaseOnTeardown } = fixture(t, 'task-event', async sql => {
    assert.match(sql, /INSERT INTO task_events/)
    started.resolve()
    await write.promise
    events.push('event write')
    return { rows: [] }
  })
  releaseOnTeardown(write.resolve)
  Reflect.get(service, 'insertTaskEvent').call(service, 'list', 'task', 'task_updated')
  await started.promise
  const close = service.close().then(() => { events.push('storage close') })
  await settleMicrotasks()
  assert.deepEqual(events, [])
  write.resolve()
  await close
  assert.deepEqual(events, ['event write', 'storage close'])
})

test('actual detached lead-lock release announcement drains topic setup and post before close', async t => {
  const started = deferred(), write = deferred()
  const events: string[] = []
  const { service, releaseOnTeardown } = fixture(t, 'lead-lock-release')
  releaseOnTeardown(write.resolve)
  Reflect.set(service, 'ensureControlTopicAsync', async () => {
    started.resolve()
    await write.promise
    events.push('topic ensured')
  })
  Reflect.set(service, 'addMessageAsync', async () => {
    events.push('notice posted')
  })
  Reflect.get(service, 'announceLeadLockReleased').call(service, {
    workspaceId: 'workspace',
    leadAgentId: 'lead-a',
    previousLeadState: 'active',
    newLeadState: 'missing',
    leaderless: true,
    reason: 'heartbeat_expired'
  })
  await started.promise
  const close = service.close().then(() => { events.push('storage close') })
  await settleMicrotasks()
  assert.deepEqual(events, [])
  write.resolve()
  await close
  assert.deepEqual(events, ['topic ensured', 'notice posted', 'storage close'])
})

for (const factory of ['taskActorGuardsDeps', 'assignmentRecoveryStoreDeps', 'taskActivityWatchdogDeps']) {
  test(`actual detached channel port in ${factory} joins service ownership`, async t => {
    const { service, releaseOnTeardown } = fixture(t, `channel-${factory}`)
    const started = deferred(), write = deferred()
    releaseOnTeardown(write.resolve)
    const events: string[] = []
    Reflect.set(service, 'postChannelMessage', async () => { started.resolve(); await write.promise; events.push('post drained') })
    const ports = Reflect.get(service, factory).call(service)
    const admitted = ports.postChannelMessage({ topic: 'synthetic', message: 'synthetic' })
    await started.promise
    const close = service.close().then(() => { events.push('storage close') })
    await settleMicrotasks()
    assert.deepEqual(events, [])
    write.resolve()
    await admitted
    await close
    assert.deepEqual(events, ['post drained', 'storage close'])
  })
}

test('closing one scope preserves a sibling and root close reports an admitted drain failure', async () => {
  const lifetime = createServiceLifetime()
  const scoped = lifetime.scope(), sibling = lifetime.scope()
  let stopped = 0
  scoped.own(() => { stopped++ })
  await scoped.close()
  await sibling.run(async () => undefined)
  const started = deferred(), resume = deferred()
  const admitted = sibling.run(async () => { started.resolve(); await resume.promise; throw new Error('write failed') })
  const rejected = assert.rejects(admitted, /write failed/)
  await started.promise
  const close = lifetime.close()
  const failed = assert.rejects(close, /service_lifetime_drain_failed/)
  resume.resolve()
  await rejected
  await failed
  assert.equal(stopped, 1)
  let lateStopped = false
  sibling.own(() => { lateStopped = true })
  assert.equal(lateStopped, true)
})
