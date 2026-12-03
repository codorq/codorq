import test from 'node:test'
import assert from 'node:assert/strict'
import { hostname } from 'node:os'
import {
  FakeBackend,
  SessionController,
  SessionControllerBackend,
  SessionControllerBackendMetadata,
  SessionStartInput,
  TmuxBackend,
  buildTmuxSessionName,
  type CodorqTmuxSessionEntry
} from '../src/execution/session-controller.js'
import type { RuntimeLogger } from '../src/runtime/logger.js'

test('buildTmuxSessionName uses codorq-${slug}-${shortId} format with first dash-segment of sessionId', () => {
  assert.equal(
    buildTmuxSessionName('ws1', 'abcd1234-0000-0000-0000-000000000001'),
    'codorq-ws1-abcd1234'
  )
  assert.equal(
    buildTmuxSessionName('codorq-runtime', 'no-dashes'),
    'codorq-codorq-runtime-no'
  )
  assert.equal(
    buildTmuxSessionName('ws', 'plainid'),
    'codorq-ws-plainid'
  )
})

function startInput(overrides: Partial<SessionStartInput> = {}): SessionStartInput {
  return {
    workspaceId: 'ws-123',
    workspaceSlug: 'ws123',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    hostId: hostname(),
    cwd: '/tmp',
    command: 'echo',
    args: ['hello'],
    env: {},
    ...overrides
  }
}

test('FakeBackend implements SessionControllerBackend contract', async () => {
  const backend = new FakeBackend()

  const startResult = await backend.start({
    workspaceId: 'ws-123',
    workspaceSlug: 'ws123',
    agentId: 'agent-1',
    sessionId: 'sess-1',
    cwd: '/tmp',
    command: 'echo',
    args: ['hello'],
    env: {}
  })

  assert.equal(startResult.backend, 'fake')
  assert.equal(startResult.sessionId, 'sess-1')
  assert.ok(startResult.createdAt)

  const attachResult = await backend.attachOrRebind('sess-1', 'ws123')
  assert.equal(attachResult.sessionId, 'sess-1')

  await backend.detach('sess-1', 'ws123')
  await backend.end('sess-1', 'ws123')

  await assert.rejects(
    () => backend.attachOrRebind('sess-1', 'ws123'),
    /Fake session not found/
  )
})

test('TmuxBackend reports its name without requiring tmux', () => {
  const backend = new TmuxBackend()
  assert.equal(backend.name, 'tmux')
})

test('SessionController start transitions starting -> active and preserves identity', async () => {
  const controller = new SessionController(new FakeBackend())
  const record = await controller.start(startInput())

  assert.equal(record.state, 'active')
  assert.equal(record.sessionId, 'sess-1')
  assert.equal(record.agentId, 'agent-1')
  assert.equal(record.hostId, hostname())
  assert.equal(record.backend, 'fake')
  assert.ok(record.createdAt)
  const tracked = controller.get('sess-1')
  assert.ok(tracked)
  assert.equal(tracked!.state, 'active')
})

test('SessionController attachOrRebind moves detached -> active and preserves identity', async () => {
  const controller = new SessionController(new FakeBackend())
  const first = await controller.start(startInput())
  const createdAt = first.createdAt

  const detached = await controller.detach('sess-1')
  assert.equal(detached.state, 'detached')
  assert.equal(detached.createdAt, createdAt, 'detach must preserve createdAt')

  await new Promise((resolve) => setTimeout(resolve, 2))
  const reattached = await controller.attachOrRebind('sess-1')
  assert.equal(reattached.state, 'active')
  assert.equal(reattached.createdAt, createdAt, 'attach_or_rebind must preserve createdAt')
  assert.equal(reattached.agentId, 'agent-1')
  assert.equal(reattached.hostId, hostname())
  assert.ok(reattached.lastVerifiedAt >= createdAt, 'lastVerifiedAt must not regress')
})

test('SessionController attachOrRebind is idempotent from active', async () => {
  const controller = new SessionController(new FakeBackend())
  const first = await controller.start(startInput())
  const firstVerified = first.lastVerifiedAt

  // small delay so lastVerifiedAt can move forward deterministically
  await new Promise((resolve) => setTimeout(resolve, 5))

  const second = await controller.attachOrRebind('sess-1')
  assert.equal(second.state, 'active')
  assert.equal(second.createdAt, first.createdAt)
  assert.ok(second.lastVerifiedAt >= firstVerified)

  const third = await controller.attachOrRebind('sess-1')
  assert.equal(third.state, 'active')
  assert.equal(third.createdAt, first.createdAt)
})

test('SessionController repeated attach after detach stays stable', async () => {
  const controller = new SessionController(new FakeBackend())
  await controller.start(startInput())
  await controller.detach('sess-1')

  for (let i = 0; i < 5; i++) {
    const record = await controller.attachOrRebind('sess-1')
    assert.equal(record.state, 'active', `iteration ${i} expected active`)
    assert.equal(record.agentId, 'agent-1')
  }
})

test('SessionController rejects attach on unknown session', async () => {
  const controller = new SessionController(new FakeBackend())
  await assert.rejects(
    () => controller.attachOrRebind('nope'),
    /Session not found: nope/
  )
})

test('SessionController rejects attach on ended session', async () => {
  const controller = new SessionController(new FakeBackend())
  await controller.start(startInput())
  await controller.end('sess-1')
  await assert.rejects(
    () => controller.attachOrRebind('sess-1'),
    /Session not found: sess-1/
  )
})

test('SessionController rejects detach on unknown session', async () => {
  const controller = new SessionController(new FakeBackend())
  await assert.rejects(
    () => controller.detach('nope'),
    /Session not found: nope/
  )
})

test('SessionController detach is idempotent', async () => {
  const controller = new SessionController(new FakeBackend())
  await controller.start(startInput())
  const first = await controller.detach('sess-1')
  const second = await controller.detach('sess-1')
  assert.equal(first.state, 'detached')
  assert.equal(second.state, 'detached')
  assert.equal(first.createdAt, second.createdAt)
})

test('SessionController end is idempotent', async () => {
  const controller = new SessionController(new FakeBackend())
  await controller.start(startInput())
  await controller.end('sess-1')
  await controller.end('sess-1')
  assert.equal(controller.get('sess-1'), undefined)
})

test('SessionController start rejects duplicate tracked session', async () => {
  const controller = new SessionController(new FakeBackend())
  await controller.start(startInput())
  await assert.rejects(
    () => controller.start(startInput()),
    /Session already tracked by controller: sess-1/
  )
})

test('SessionController start error cleans up record and transitions starting -> dead', async () => {
  class ThrowingBackend implements SessionControllerBackend {
    readonly name = 'throwing'
    async start(): Promise<SessionControllerBackendMetadata> {
      throw new Error('boom')
    }
    async attachOrRebind(): Promise<SessionControllerBackendMetadata> {
      throw new Error('unused')
    }
    async detach(): Promise<void> { /* unused */ }
    async end(): Promise<void> { /* unused */ }
  }
  const controller = new SessionController(new ThrowingBackend())
  await assert.rejects(() => controller.start(startInput()), /boom/)
  assert.equal(controller.get('sess-1'), undefined)
})

test('SessionController serializes operations per session', async () => {
  class SlowBackend implements SessionControllerBackend {
    readonly name = 'slow'
    public order: string[] = []
    private sessions = new Map<string, SessionControllerBackendMetadata>()
    async start(input: SessionStartInput): Promise<SessionControllerBackendMetadata> {
      const now = new Date().toISOString()
      const meta: SessionControllerBackendMetadata = {
        backend: this.name,
        sessionId: input.sessionId,
        agentId: input.agentId,
        createdAt: now,
        lastVerifiedAt: now
      }
      this.sessions.set(input.sessionId, meta)
      return meta
    }
    async attachOrRebind(sessionId: string): Promise<SessionControllerBackendMetadata> {
      this.order.push(`attach-start:${sessionId}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
      this.order.push(`attach-end:${sessionId}`)
      const meta = this.sessions.get(sessionId)
      if (!meta) throw new Error('missing')
      meta.lastVerifiedAt = new Date().toISOString()
      return meta
    }
    async detach(sessionId: string): Promise<void> {
      this.order.push(`detach-start:${sessionId}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
      this.order.push(`detach-end:${sessionId}`)
    }
    async end(sessionId: string): Promise<void> {
      this.sessions.delete(sessionId)
    }
  }
  const backend = new SlowBackend()
  const controller = new SessionController(backend)
  await controller.start(startInput())
  await Promise.all([
    controller.attachOrRebind('sess-1'),
    controller.detach('sess-1'),
    controller.attachOrRebind('sess-1')
  ])
  // Each backend call must not interleave with another for the same session.
  for (let i = 0; i < backend.order.length; i += 2) {
    const [aOp, aStage] = backend.order[i].split(':')[0].split('-')
    const [bOp, bStage] = backend.order[i + 1].split(':')[0].split('-')
    assert.equal(aStage, 'start', `order[${i}] must be a start event, got ${backend.order[i]}`)
    assert.equal(bStage, 'end', `order[${i + 1}] must be an end event, got ${backend.order[i + 1]}`)
    assert.equal(aOp, bOp, `operation ${i}/${i + 1} interleaved: ${backend.order[i]} then ${backend.order[i + 1]}`)
  }
})

test('SessionController verify without backend verify falls back to state', async () => {
  const backend = new FakeBackend()
  // Strip verify to exercise the fallback.
  ;(backend as any).verify = undefined
  const controller = new SessionController(backend)
  await controller.start(startInput())
  assert.equal(await controller.verify('sess-1'), true)
  await controller.detach('sess-1')
  assert.equal(await controller.verify('sess-1'), false)
})

test('SessionController verify transitions to dead when backend reports gone', async () => {
  class GoneBackend implements SessionControllerBackend {
    readonly name = 'gone'
    async start(input: SessionStartInput): Promise<SessionControllerBackendMetadata> {
      const now = new Date().toISOString()
      return { backend: this.name, sessionId: input.sessionId, agentId: input.agentId, createdAt: now, lastVerifiedAt: now }
    }
    async attachOrRebind(sessionId: string): Promise<SessionControllerBackendMetadata> {
      const now = new Date().toISOString()
      return { backend: this.name, sessionId, agentId: 'unknown', createdAt: now, lastVerifiedAt: now }
    }
    async detach(): Promise<void> { /* no-op */ }
    async end(): Promise<void> { /* no-op */ }
    async verify(): Promise<boolean> {
      return false
    }
  }
  const controller = new SessionController(new GoneBackend())
  await controller.start(startInput())
  const alive = await controller.verify('sess-1')
  assert.equal(alive, false)
  assert.equal(controller.get('sess-1'), undefined, 'dead session must be dropped from registry')
})

test('SessionController attachOrRebind rejects cross-host attach', async () => {
  const controller = new SessionController(new FakeBackend())
  await controller.start(startInput({ hostId: 'some-other-host-that-does-not-match' }))
  await controller.detach('sess-1')
  await assert.rejects(
    () => controller.attachOrRebind('sess-1'),
    /Session host mismatch/
  )
})

test('SessionController attachOrRebind allows same-host attach', async () => {
  const controller = new SessionController(new FakeBackend())
  await controller.start(startInput({ hostId: hostname() }))
  await controller.detach('sess-1')
  const reattached = await controller.attachOrRebind('sess-1')
  assert.equal(reattached.state, 'active')
  assert.equal(reattached.hostId, hostname())
})

test('SessionController preserves agentId across attachOrRebind even when backend omits it', async () => {
  class IdentityErasingBackend implements SessionControllerBackend {
    readonly name = 'erasing'
    private sessions = new Map<string, SessionControllerBackendMetadata>()
    async start(input: SessionStartInput): Promise<SessionControllerBackendMetadata> {
      const now = new Date().toISOString()
      const meta: SessionControllerBackendMetadata = {
        backend: this.name,
        sessionId: input.sessionId,
        agentId: input.agentId,
        createdAt: now,
        lastVerifiedAt: now
      }
      this.sessions.set(input.sessionId, meta)
      return meta
    }
    async attachOrRebind(sessionId: string): Promise<SessionControllerBackendMetadata> {
      const now = new Date().toISOString()
      // Backend deliberately omits agentId on rebind (mimics tmux which cannot recover identity).
      return { backend: this.name, sessionId, createdAt: now, lastVerifiedAt: now }
    }
    async detach(): Promise<void> { /* no-op */ }
    async end(): Promise<void> { /* no-op */ }
  }
  const controller = new SessionController(new IdentityErasingBackend())
  await controller.start(startInput({ hostId: undefined }))
  await controller.detach('sess-1')
  const reattached = await controller.attachOrRebind('sess-1')
  assert.equal(reattached.agentId, 'agent-1', 'controller must preserve original agentId')
})

test('SessionController merges primaryWindowIndex/primaryPaneId from backend metadata', async () => {
  class PaneAwareBackend implements SessionControllerBackend {
    readonly name = 'pane-aware'
    async start(input: SessionStartInput): Promise<SessionControllerBackendMetadata> {
      const now = new Date().toISOString()
      return {
        backend: this.name,
        sessionId: input.sessionId,
        agentId: input.agentId,
        primaryWindowIndex: 0,
        primaryPaneId: '%900042',
        createdAt: now,
        lastVerifiedAt: now
      }
    }
    async attachOrRebind(sessionId: string): Promise<SessionControllerBackendMetadata> {
      const now = new Date().toISOString()
      return {
        backend: this.name,
        sessionId,
        primaryWindowIndex: 1,
        primaryPaneId: '%900099',
        createdAt: now,
        lastVerifiedAt: now
      }
    }
    async detach(): Promise<void> { /* no-op */ }
    async end(): Promise<void> { /* no-op */ }
  }
  const controller = new SessionController(new PaneAwareBackend())
  const started = await controller.start(startInput({ hostId: undefined }))
  assert.equal(started.primaryWindowIndex, 0)
  assert.equal(started.primaryPaneId, '%900042')
  await controller.detach('sess-1')
  const reattached = await controller.attachOrRebind('sess-1')
  assert.equal(reattached.primaryWindowIndex, 1)
  assert.equal(reattached.primaryPaneId, '%900099')
})

test('SessionController hydrate restores non-dead records', () => {
  const controller = new SessionController(new FakeBackend())
  controller.hydrate([
    {
      backend: 'fake',
      sessionId: 'sess-1',
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      workspaceSlug: 'ws1',
      hostId: 'host-a',
      state: 'detached',
      createdAt: '2026-04-24T00:00:00.000Z',
      lastVerifiedAt: '2026-04-24T00:00:00.000Z'
    },
    {
      backend: 'fake',
      sessionId: 'sess-2',
      agentId: 'agent-2',
      workspaceId: 'ws-1',
      workspaceSlug: 'ws1',
      state: 'dead',
      createdAt: '2026-04-24T00:00:00.000Z',
      lastVerifiedAt: '2026-04-24T00:00:00.000Z'
    }
  ])
  assert.ok(controller.get('sess-1'))
  assert.equal(controller.get('sess-1')!.state, 'detached')
  assert.equal(controller.get('sess-2'), undefined)
})

function testLogger(events: Array<{ level: string; component: string; event: string; data?: Record<string, unknown> }>): RuntimeLogger {
  return {
    debug: (component, event, data) => events.push({ level: 'debug', component, event, data }),
    info: (component, event, data) => events.push({ level: 'info', component, event, data }),
    warn: (component, event, data) => events.push({ level: 'warn', component, event, data }),
    error: (component, event, data) => events.push({ level: 'error', component, event, data })
  }
}

class ReapTestTmuxBackend extends TmuxBackend {
  readonly killed: Array<{ sessionName: string; reason: string; data: Record<string, unknown> }> = []

  constructor(
    private readonly logger: RuntimeLogger,
    private readonly sessions: CodorqTmuxSessionEntry[]
  ) {
    super(logger)
  }

  listCodorqSessions(): CodorqTmuxSessionEntry[] {
    return this.sessions
  }

  protected killTmuxSession(sessionName: string, reason: string, data: Record<string, unknown> = {}): boolean {
    this.killed.push({ sessionName, reason, data })
    this.logger.info('session-controller', 'tmux-kill-session', {
      sessionName,
      reason,
      callerPath: 'src/execution/session-controller.ts',
      ...data
    })
    return true
  }
}

test('TmuxBackend.reapOrphans preserves manual codorq-prefixed session without controller marker', () => {
  const events: Array<{ level: string; component: string; event: string; data?: Record<string, unknown> }> = []
  const backend = new ReapTestTmuxBackend(testLogger(events), [
    {
      tmuxSessionName: 'tns-codorq-host2-storefront-web-v2',
      controllerOwned: false
    }
  ])

  const result = backend.reapOrphans([])

  assert.deepEqual(result.killedTmuxSessions, [])
  assert.deepEqual(backend.killed, [])
  assert.deepEqual(events, [])
})

test('TmuxBackend.reapOrphans kills and audits controller-owned orphan sessions only', () => {
  const events: Array<{ level: string; component: string; event: string; data?: Record<string, unknown> }> = []
  const backend = new ReapTestTmuxBackend(testLogger(events), [
    {
      tmuxSessionName: 'tns-codorq-ws1-known',
      sessionId: 'known-session',
      controllerOwned: true
    },
    {
      tmuxSessionName: 'tns-codorq-ws1-orphan',
      sessionId: 'orphan-session',
      controllerOwned: true
    },
    {
      tmuxSessionName: 'tns-codorq-manual-debug',
      controllerOwned: false
    }
  ])

  const result = backend.reapOrphans([
    { sessionId: 'known-session', workspaceSlug: 'ws1' }
  ])

  assert.deepEqual(result.killedTmuxSessions, ['tns-codorq-ws1-orphan'])
  assert.deepEqual(backend.killed.map((entry) => entry.sessionName), ['tns-codorq-ws1-orphan'])
  assert.equal(events.length, 1)
  assert.equal(events[0].level, 'info')
  assert.equal(events[0].component, 'session-controller')
  assert.equal(events[0].event, 'tmux-kill-session')
  assert.equal(events[0].data?.sessionName, 'tns-codorq-ws1-orphan')
  assert.equal(events[0].data?.reason, 'reap_orphan')
  assert.equal(events[0].data?.matchedControllerMetadata, true)
  assert.equal(events[0].data?.missingControllerRecord, true)
})
