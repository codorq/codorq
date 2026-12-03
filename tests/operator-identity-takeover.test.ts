import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const fixtures = new WeakMap<MemoryService, { db: any; provider: ReturnType<typeof providerProcessFixture> }>()

// Every pane a test binds is declared at its real coordinates before the session start that binds it.
function declarePane(service: MemoryService, index: number) {
  fixtures.get(service)!.provider.declare({ id: namespacedPaneId(index), session: 'tns-codorq', window: 0, index, family: 'codex' })
}

// Task b629f49a, AC3/AC4. metadata.operatorApprovedRotation used to skip the live-identity guard
// outright: one caller-supplied flag took a live identity while the old session was still running
// and still holding its terminal binding. A rotation must now be an ORDERED takeover - stop the old
// ownership, release its binding, verify both, and only then bind - so these assert the order and
// its aftermath, not merely that a rotation is still possible.

async function createTestService() {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    tmuxRunner: (args: ReadonlyArray<string>) => provider.evidence(args) ?? defaultTmuxRunner(args),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader
  } as any)
  fixtures.set(service, { db, provider })
  return { db, service }
}

async function setupLiveAgent(service: MemoryService) {
  service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
  service.upsertSession({ id: 'sess-live', agent: 'codex' })
  const agent = await service.registerAgentInstance({
    workspaceId: 'ws1', family: 'codex', roles: ['dev'], sessionId: 'sess-live'
  })
  declarePane(service, 0)
  await service.startRuntimeSessionAsync({
    workspaceId: 'ws1',
    agentId: agent.id,
    sessionId: 'sess-live',
    tmuxSessionName: 'tns-codorq',
    primaryWindowIndex: 0,
    primaryPaneId: '%900000'
  })
  // The proven start records the fixture's live provider pid. These cases model an incumbent the
  // operator has already closed unless a test sets a running pid itself.
  fixtures.get(service)!.db.raw().prepare('UPDATE sessions SET pid = NULL WHERE id = ?').run('sess-live')
  return agent
}

/**
 * A live terminal binding for the incumbent. tmux pane resolution does not run under test, so the
 * binding the real runtime would have created has to be seeded - otherwise the release step is
 * exercised against nothing and the assertion is vacuous.
 */
/**
 * The operator's approval for exactly one displacement, in the state the Cockpit would leave it:
 * approved, decided by the operator UI, scoped to this workspace/agent/incumbent/target.
 */
async function grantTakeoverApproval(service: MemoryService, agentId: string, targetSessionId: string) {
  const approval = await service.createApprovalRequestAsync({
    workspaceId: 'ws1',
    sessionId: 'sess-live',
    agentId,
    requestType: 'identity_takeover',
    description: 'takeover for test',
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    metadata: {
      takeover: { workspaceId: 'ws1', agentId, incumbentSessionId: 'sess-live', targetSessionId }
    }
  })
  await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })
  return approval.id
}

function seedLiveBinding(db: any, agentId: string) {
  const now = new Date().toISOString()
  db.raw().prepare(`
    INSERT OR IGNORE INTO terminal_bindings (id, workspace_id, agent_id, session_id, tmux_session_name, tmux_window_index, tmux_pane_index, status, created_at, updated_at)
    VALUES (?, 'ws1', ?, 'sess-live', 'tns-codorq', 0, 0, 'live', ?, ?)
  `).run(`tb-${agentId}`, agentId, now, now)
}

test('a takeover stops the old session and releases its binding before the new pane binds', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')

    const before = db.raw()
      .prepare("SELECT COUNT(*) as n FROM terminal_bindings WHERE agent_id = ? AND status = 'live'")
      .get(agent.id) as { n: number }
    assert.ok(before.n > 0, 'the incumbent must genuinely hold a live binding, or this proves nothing')

    declarePane(service, 7)
    const bound = await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess-rotated',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 0,
      primaryPaneId: '%900007',
      metadata: { operatorApprovedRotation: true, takeoverApprovalId: approvalId }
    }, { route: 'operator_ui' })
    assert.equal(bound.sessionId, 'sess-rotated')

    const old = db.raw()
      .prepare('SELECT status, agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess-live') as { status: string; agentId: string | null }
    assert.notEqual(old.status, 'active', 'the displaced session must be stopped, not left running')
    assert.equal(old.agentId, null, 'the displaced session must no longer own the identity')

    const oldPaneStillLive = db.raw()
      .prepare("SELECT COUNT(*) as n FROM terminal_bindings WHERE agent_id = ? AND tmux_pane_index IS NOT NULL AND status = 'live' AND session_id = 'sess-live'")
      .get(agent.id) as { n: number }
    assert.equal(oldPaneStillLive.n, 0, "the old pane must not keep a live binding for an identity it no longer owns")
  } finally {
    await db.close()
  }
})

test('the takeover is auditable rather than a pane quietly changing hands', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')
    declarePane(service, 7)
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess-rotated',
      primaryPaneId: '%900007',
      metadata: { operatorApprovedRotation: true, takeoverApprovalId: approvalId }
    }, { route: 'operator_ui' })

    const row = db.raw()
      .prepare("SELECT content, metadata_json as metadataJson FROM messages WHERE session_id = 'workspace/ws1/lead' AND content LIKE '%identity takeover%' LIMIT 1")
      .get() as { content: string; metadataJson: string } | undefined

    assert.ok(row, 'a takeover must leave a record naming what it displaced')
    assert.match(row.content, /sess-live/)
    const metadata = JSON.parse(row.metadataJson || '{}')
    assert.equal(metadata.kind, 'operator_identity_takeover')
    assert.equal(metadata.releasedSessionId, 'sess-live')
    assert.equal(metadata.newSessionId, 'sess-rotated')
  } finally {
    await db.close()
  }
})

test('the flag alone is not permission: an unstopped incumbent leaves the new pane unbound', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')

    // Simulate the stop step failing: the session refuses to leave 'active'. This is the case the
    // old bypass could not distinguish, because it never looked at the incumbent at all.
    const original = db.raw().prepare.bind(db.raw())
    ;(db.raw() as any).prepare = (sql: string) => {
      if (sql.includes("status = 'detached'")) return { run: () => ({ changes: 0 }) }
      return original(sql)
    }

    declarePane(service, 7)
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-rotated',
        primaryPaneId: '%900007',
        metadata: { operatorApprovedRotation: true, takeoverApprovalId: approvalId }
      }, { route: 'operator_ui' }),
      /Takeover aborted/,
      'a takeover that cannot stop the incumbent must fail loudly'
    )

    ;(db.raw() as any).prepare = original
    const rotated = db.raw()
      .prepare('SELECT COUNT(*) as n FROM sessions WHERE id = ?')
      .get('sess-rotated') as { n: number }
    assert.equal(rotated.n, 0, 'the new pane must be left unbound, not half-bound')

    // The incumbent must be exactly as it was. Releasing the binding before proving the stop
    // succeeded left a live agent with no binding and no takeover to show for it (finding e2f8b3a5).
    const stillLive = db.raw()
      .prepare("SELECT COUNT(*) as n FROM terminal_bindings WHERE agent_id = ? AND status = 'live'")
      .get(agent.id) as { n: number }
    assert.ok(stillLive.n > 0, 'a failed stop must leave the incumbent binding intact')
    const session = db.raw()
      .prepare('SELECT status, agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess-live') as { status: string; agentId: string | null }
    assert.equal(session.status, 'active', 'and its session still active')
    assert.equal(session.agentId, agent.id, 'and still owning the identity')
  } finally {
    await db.close()
  }
})

test('rotation without the operator flag is still refused outright', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    declarePane(service, 7)
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-rotated',
        primaryPaneId: '%900007'
      }),
      /already live on session/
    )
    const old = db.raw()
      .prepare('SELECT status FROM sessions WHERE id = ?')
      .get('sess-live') as { status: string }
    assert.equal(old.status, 'active', 'a refused attempt must not disturb the incumbent')
  } finally {
    await db.close()
  }
})

test('an agent cannot request a takeover by setting a flag in session_start metadata', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')

    // The reachability that made this critical: session_start takes a free-form metadata object
    // from every MCP caller, so reading approval out of it let any agent that knew a live agent id
    // stop that agent's session and destroy its binding (finding b5300b39).
    for (const route of ['agent', 'system'] as const) {
      declarePane(service, 9)
      await assert.rejects(
        () => service.startRuntimeSessionAsync({
          workspaceId: 'ws1',
          agentId: agent.id,
          sessionId: `sess-${route}-attempt`,
          primaryPaneId: '%900009',
          metadata: { operatorApprovedRotation: true }
        }, { route }),
        /Identity takeover is an operator action/,
        `a '${route}' caller must not be able to authorize a takeover`
      )
    }

    const session = db.raw()
      .prepare('SELECT status, agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess-live') as { status: string; agentId: string | null }
    assert.equal(session.status, 'active', 'the incumbent session is untouched by the refused attempt')
    assert.equal(session.agentId, agent.id)

    const bindings = db.raw()
      .prepare("SELECT COUNT(*) as n FROM terminal_bindings WHERE agent_id = ? AND status = 'live'")
      .get(agent.id) as { n: number }
    assert.ok(bindings.n > 0, 'and its terminal binding survives')
  } finally {
    await db.close()
  }
})

test('the default route is the least privileged one, so an omitted context cannot take over', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    // No context argument at all: every existing caller in the codebase looks like this.
    declarePane(service, 10)
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-default-attempt',
        primaryPaneId: '%900010',
        metadata: { operatorApprovedRotation: true }
      }),
      /Identity takeover is an operator action/
    )
  } finally {
    await db.close()
  }
})

test('a takeover is refused while the incumbent process is still running', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')
    // A pid that is provably alive: this process. "Stop the old agent" cannot be satisfied by
    // rewriting a row while the pane keeps running, so the takeover refuses rather than pretending
    // (finding e2f8b3a5).
    db.raw().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(process.pid, 'sess-live')

    declarePane(service, 7)
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-rotated',
        primaryPaneId: '%900007',
        metadata: { operatorApprovedRotation: true, takeoverApprovalId: approvalId }
      }, { route: 'operator_ui' }),
      /is still running/
    )

    const session = db.raw()
      .prepare('SELECT status, agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess-live') as { status: string; agentId: string | null }
    assert.equal(session.status, 'active', 'the running incumbent is untouched')
    assert.equal(session.agentId, agent.id)
    const bindings = db.raw()
      .prepare("SELECT COUNT(*) as n FROM terminal_bindings WHERE agent_id = ? AND status = 'live'")
      .get(agent.id) as { n: number }
    assert.ok(bindings.n > 0, 'and keeps its binding')
  } finally {
    await db.close()
  }
})

test('a takeover whose incumbent is the caller itself says so instead of asking for its own pane to close', async () => {
  // Task c52a9bbc: an agent that restarted its conversation in its own pane was told to close the
  // pane holding the incumbent pid, which was its own process, and the operator killed it.
  const panePid = 900070
  const callerPid = 900071
  const strangerPid = 900072
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    // Only the new pane's root pid is faked; everything else behaves as in the other tests here.
    tmuxRunner: (args: ReadonlyArray<string>) => args[0] === 'display-message' && args.includes('%900007') && args.includes('#{pane_pid}')
      ? { status: 0, stdout: `${panePid}\n`, stderr: '' }
      : provider.evidence(args) ?? defaultTmuxRunner(args),
    // The declared incumbent pane is listed last so its provider row wins the pid lookup during the
    // proven start; it is retired before the scenario, leaving only this tree.
    processLister: () => [
      { pid: process.pid, ppid: panePid, command: 'antigravity' },
      { pid: callerPid, ppid: process.pid, command: 'node' },
      { pid: strangerPid, ppid: panePid, command: 'node' },
      ...provider.processLister()
    ],
    processStartTimeReader: provider.processStartTimeReader
  } as any)
  fixtures.set(service, { db, provider })
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')
    db.raw().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(process.pid, 'sess-live')
    // The incumbent process now runs in the new pane's tree below, so its original pane is gone.
    provider.retire(namespacedPaneId(0))
    const takeover = (pid: number) => service.startRuntimeSessionAsync({
      workspaceId: 'ws1',
      agentId: agent.id,
      sessionId: 'sess-rotated',
      primaryPaneId: '%900007',
      metadata: { operatorApprovedRotation: true, takeoverApprovalId: approvalId }
    }, { route: 'operator_ui', callerPid: pid })

    await assert.rejects(takeover(callerPid), (error: Error) => {
      assert.match(error.message, /is this caller's own process in pane %900007/)
      assert.match(error.message, /identity-proof-mint .*--session sess-rotated/)
      assert.doesNotMatch(error.message, /Close that pane/)
      return true
    })
    // A process that only shares the pane is not the incumbent: the ordinary refusal names the
    // incumbent's own pane.
    await assert.rejects(takeover(strangerPid), /is still running in pane %900000\. Close that pane first/)

    const session = db.raw()
      .prepare('SELECT status, agent_id as agentId FROM sessions WHERE id = ?')
      .get('sess-live') as { status: string; agentId: string | null }
    assert.equal(session.status, 'active')
    assert.equal(session.agentId, agent.id)
  } finally {
    await db.close()
  }
})

test('a release failure after a successful stop puts the incumbent session back', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')

    const before = db.raw()
      .prepare('SELECT agent_id as agentId, status FROM sessions WHERE id = ?')
      .get('sess-live') as { agentId: string | null; status: string }

    // The stop succeeds and the SECOND stage fails. Ordering alone left the session detached but
    // unreleased - neither the old state nor a completed takeover - while the operator was told
    // nothing had changed. Compensation is what makes that message true.
    const original = db.raw().prepare.bind(db.raw())
    ;(db.raw() as any).prepare = (sql: string) => {
      if (/UPDATE terminal_bindings/i.test(sql)) throw new Error('simulated binding release failure')
      return original(sql)
    }

    declarePane(service, 7)
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-rotated',
        primaryPaneId: '%900007',
        metadata: { operatorApprovedRotation: true, takeoverApprovalId: approvalId }
      }, { route: 'operator_ui' }),
      /simulated binding release failure/
    )
    ;(db.raw() as any).prepare = original

    const after = db.raw()
      .prepare('SELECT agent_id as agentId, status FROM sessions WHERE id = ?')
      .get('sess-live') as { agentId: string | null; status: string }
    assert.deepEqual(after, before, 'the incumbent session is restored to exactly its prior state')

    const rotated = db.raw()
      .prepare('SELECT COUNT(*) as n FROM sessions WHERE id = ?')
      .get('sess-rotated') as { n: number }
    assert.equal(rotated.n, 0, 'and the new pane is left unbound')
  } finally {
    await db.close()
  }
})

// The approval gate itself (finding b5300b39). The operator route says only which code path a call
// arrived on; these cover the durable, single-use, scoped record that must exist as well.

async function attemptTakeover(service: MemoryService, agentId: string, approvalId: string, sessionId = 'sess-rotated') {
  declarePane(service, 7)
  return service.startRuntimeSessionAsync({
    workspaceId: 'ws1',
    agentId,
    sessionId,
    primaryPaneId: '%900007',
    metadata: { operatorApprovedRotation: true, takeoverApprovalId: approvalId }
  }, { route: 'operator_ui' })
}

test('the operator route alone is not enough: a takeover without an approval is refused', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)

    declarePane(service, 7)
    await assert.rejects(
      () => service.startRuntimeSessionAsync({
        workspaceId: 'ws1',
        agentId: agent.id,
        sessionId: 'sess-rotated',
        primaryPaneId: '%900007',
        metadata: { operatorApprovedRotation: true }
      }, { route: 'operator_ui' }),
      /no operator approval was supplied/
    )

    const session = db.raw().prepare('SELECT status FROM sessions WHERE id = ?').get('sess-live') as { status: string }
    assert.equal(session.status, 'active')
  } finally {
    await db.close()
  }
})

test('an approval the operator has not granted cannot authorize a takeover', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)

    // Raised but still pending: exactly what an agent could create for itself.
    const pending = await service.createApprovalRequestAsync({
      workspaceId: 'ws1',
      sessionId: 'sess-live',
      agentId: agent.id,
      requestType: 'identity_takeover',
      description: 'not yet approved',
      metadata: { takeover: { workspaceId: 'ws1', agentId: agent.id, incumbentSessionId: 'sess-live', targetSessionId: 'sess-rotated' } }
    })

    await assert.rejects(() => attemptTakeover(service, agent.id, pending.id), /is pending, not approved/)

    const session = db.raw().prepare('SELECT status FROM sessions WHERE id = ?').get('sess-live') as { status: string }
    assert.equal(session.status, 'active', 'a pending approval changes nothing')
  } finally {
    await db.close()
  }
})

test('an approval is single use', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')

    await attemptTakeover(service, agent.id, approvalId)

    // Put the identity back where the approval was scoped, which is the shape a replay takes: the
    // same granted approval, presented again for the same displacement it already performed.
    db.raw().prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('sess-live', agent.id)
    db.raw().prepare("UPDATE sessions SET agent_id = ?, status = 'active' WHERE id = ?").run(agent.id, 'sess-live')

    await assert.rejects(() => attemptTakeover(service, agent.id, approvalId), /already used/)
  } finally {
    await db.close()
  }
})

test('an approval raised for one displacement cannot be replayed against another', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)
    const approvalId = await grantTakeoverApproval(service, agent.id, 'sess-rotated')

    await assert.rejects(
      () => attemptTakeover(service, agent.id, approvalId, 'sess-somewhere-else'),
      /raised for a different target session/
    )

    const session = db.raw().prepare('SELECT status FROM sessions WHERE id = ?').get('sess-live') as { status: string }
    assert.equal(session.status, 'active')
  } finally {
    await db.close()
  }
})

test('an approval of another kind cannot stand in for a takeover approval', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)

    const other = await service.createApprovalRequestAsync({
      workspaceId: 'ws1',
      sessionId: 'sess-live',
      agentId: agent.id,
      requestType: 'shell_command',
      description: 'something else entirely',
      metadata: { takeover: { workspaceId: 'ws1', agentId: agent.id, incumbentSessionId: 'sess-live', targetSessionId: 'sess-rotated' } }
    })
    await service.resolveApprovalRequestAsync({ id: other.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })

    await assert.rejects(() => attemptTakeover(service, agent.id, other.id), /not an identity takeover/)
  } finally {
    await db.close()
  }
})

test('an approval an agent resolved for itself does not authorize a takeover', async () => {
  const { db, service } = await createTestService()
  try {
    const agent = await setupLiveAgent(service)
    seedLiveBinding(db, agent.id)

    const approval = await service.createApprovalRequestAsync({
      workspaceId: 'ws1',
      sessionId: 'sess-live',
      agentId: 'some-other-agent',
      requestType: 'identity_takeover',
      description: 'agent-resolved',
      metadata: { takeover: { workspaceId: 'ws1', agentId: agent.id, incumbentSessionId: 'sess-live', targetSessionId: 'sess-rotated' } }
    })
    // Resolved on the agent route, which records decidedByKind 'agent' rather than 'operator_ui'.
    await service.resolveApprovalRequestAsync(
      { id: approval.id, status: 'approved', decidedBy: 'claude' },
      { route: 'agent', actorAgentId: agent.id, actorWorkspaceId: 'ws1' }
    )

    await assert.rejects(() => attemptTakeover(service, agent.id, approval.id), /only an operator decision authorizes/)
  } finally {
    await db.close()
  }
})
