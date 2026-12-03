process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { startWebServer } from '../src/web/server.js'
import { isOperatorHoldAuthorized } from '../src/core/operator-holds.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { PANE as ADOPT_PANE, withHarness as withAdoptHarness, mint as mintProof, openTransport as openAdoptTransport, callTool as callAdoptTool } from './support/identity-adopt-harness.js'

// Task e84fe2c6. Workspace groups are operator-managed collections that scope operator holds. They
// are not namespaces: membership is read when a hold resolves, archive deletes nothing, and only the
// operator boundary may change a group or hold one.

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

async function newService(dbEngine: 'sqlite' | 'postgres') {
  const calls: string[][] = []
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: '› \n', stderr: '' }
    return { status: 0, stdout: '', stderr: '' }
  }
  const db = await createTestMemoryDb({ dbEngine })
  const provider = providerProcessFixture()
  const options = {
    redactSensitive: false, namespace: 'work', policy: 'default' as const, sensitivity: 'private' as const,
    semantic: { enabled: false, provider: 'local-hash' as const, model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    schedulerDisabled: true, backgroundTimersDisabled: true,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => undefined,
    dataDir: mkdtempSync(join(tmpdir(), 'codorq-workspace-groups-')),
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: ((args) => provider.merge(args, runner(args))) satisfies TmuxRunner
  }
  const service = new MemoryService(db, options)
  providers.set(service, provider)
  return { db, service, calls, restart: () => new MemoryService(db, options) }
}

async function bound(service: MemoryService, wsId: string, session: string, pane: number, family: 'claude' | 'codex' = 'claude') {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family, roles: ['dev'], sessionId: session })
  const tmux = { tmuxSessionName: `tns-codorq-wg-${wsId}`, primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(pane) }
  providers.get(service)?.declare({ id: tmux.primaryPaneId, session: tmux.tmuxSessionName, window: 0, index: pane, family })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: session, ...tmux })
  // SessionStart already created a stable-pane binding; name that same pane when updating it.
  await service.createTerminalBinding({ workspaceId: wsId, agentId: agent.id, sessionId: session, tmuxSessionName: tmux.tmuxSessionName, tmuxWindowIndex: 0, tmuxPaneIndex: pane, tmuxPaneId: tmux.primaryPaneId })
  return agent
}

async function readyTask(service: MemoryService, wsId: string, title: string, assignedAgentId?: string) {
  return service.createTaskAsync({
    listId: `work::workspace-${wsId}`, title, status: 'ready', actorAgent: 'human',
    metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], ...(assignedAgentId ? { assignedAgentId } : {}) }
  })
}

const claim = (service: MemoryService, taskId: string, agentId: string) =>
  service.updateTaskAsync({ id: taskId, status: 'in_progress', actorAgentId: agentId })

const OP = 'operator:test'

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: groups persist, may be empty, keep their id on rename and archive without deleting anything`, async () => {
    const { db, service, restart } = await newService(dbEngine)
    try {
      const wsId = `wg-life-${dbEngine}-${Date.now().toString(36)}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Member', paths: [`/tmp/${wsId}`] })
      const empty = await service.createWorkspaceGroupAsync({ title: 'Empty group', actor: OP })
      assert.deepEqual(empty.memberWorkspaceIds, [])
      const group = await service.createWorkspaceGroupAsync({ title: 'Night shift', memberWorkspaceIds: [wsId], actor: OP })
      await assert.rejects(service.createWorkspaceGroupAsync({ title: 'Bad', memberWorkspaceIds: ['no-such-ws'], actor: OP }), /Workspace not found/)
      await assert.rejects(service.createWorkspaceGroupAsync({ title: '  ', actor: OP }), /needs a title/)

      const renamed = await service.renameWorkspaceGroupAsync({ groupId: group.id, title: 'Weekend shift', actor: OP })
      assert.equal(renamed.id, group.id)
      assert.equal(renamed.title, 'Weekend shift')

      const archived = await service.setWorkspaceGroupArchivedAsync({ groupId: group.id, archived: true, actor: OP })
      assert.ok(archived.archivedAt)
      assert.deepEqual(archived.memberWorkspaceIds, [wsId], 'archive keeps membership')
      assert.ok(await service.getWorkspaceByIdAsync(wsId), 'archive deletes no workspace')
      assert.deepEqual((await service.listWorkspaceGroupsAsync()).map(entry => entry.id), [empty.id], 'archived groups are hidden by default')

      const reopened = restart()
      const all = await reopened.listWorkspaceGroupsAsync({ includeArchived: true })
      assert.deepEqual(all.map(entry => entry.id).sort(), [empty.id, group.id].sort(), 'groups survive a service restart')
      const restored = await reopened.setWorkspaceGroupArchivedAsync({ groupId: group.id, archived: false, actor: OP })
      assert.equal(restored.archivedAt, undefined)
      assert.equal((await reopened.getWorkspaceByIdAsync(wsId))?.namespace, 'work', 'the namespace is untouched by grouping')
    } finally {
      await db.close()
    }
  })

  test(`${dbEngine}: a group hold follows current membership at claim time and blocks archiving`, async () => {
    const { db, service } = await newService(dbEngine)
    try {
      const stamp = `${dbEngine}-${Date.now().toString(36)}`
      const [wsA, wsB] = [`wg-a-${stamp}`, `wg-b-${stamp}`]
      for (const id of [wsA, wsB]) await service.upsertWorkspaceAsync({ id, title: id, paths: [`/tmp/${id}`] })
      const devA = await bound(service, wsA, 'sess-a', 1)
      const devB = await bound(service, wsB, 'sess-b', 2)
      const group = await service.createWorkspaceGroupAsync({ title: 'Held', memberWorkspaceIds: [wsA], actor: OP })
      const hold = await service.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP })

      const taskA = await readyTask(service, wsA, 'A work', devA.id)
      const taskB = await readyTask(service, wsB, 'B work', devB.id)
      await assert.rejects(claim(service, taskA.id, devA.id), /held for new work \(group hold/)
      const firstB = await readyTask(service, wsB, 'B before joining', devB.id)
      assert.equal((await claim(service, firstB.id, devB.id)).status, 'in_progress', 'a non-member is not held')

      await service.setWorkspaceGroupMemberAsync({ groupId: group.id, workspaceId: wsB, member: true, actor: OP })
      await assert.rejects(claim(service, taskB.id, devB.id), /held for new work/, 'a workspace added after the hold is covered')

      await service.setWorkspaceGroupMemberAsync({ groupId: group.id, workspaceId: wsA, member: false, actor: OP })
      assert.equal((await claim(service, taskA.id, devA.id)).status, 'in_progress', 'a removed workspace is no longer held')
      assert.equal((await service.getWorkspaceByIdAsync(wsA))?.status, 'active', 'membership never rewrites workspace status')

      await assert.rejects(service.setWorkspaceGroupArchivedAsync({ groupId: group.id, archived: true, actor: OP }), new RegExp(`active hold \\(${hold.id}\\)`))
      await service.endOperatorHoldAsync({ holdId: hold.id, actor: OP })
      assert.ok((await service.setWorkspaceGroupArchivedAsync({ groupId: group.id, archived: true, actor: OP })).archivedAt)
      await assert.rejects(service.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP }), /archived/)
    } finally {
      await db.close()
    }
  })

  test(`${dbEngine}: a group drain waits only for in-flight work in member workspaces`, async () => {
    const { db, service } = await newService(dbEngine)
    try {
      const stamp = `${dbEngine}-${Date.now().toString(36)}`
      const [member, outsider] = [`wg-m-${stamp}`, `wg-o-${stamp}`]
      for (const id of [member, outsider]) await service.upsertWorkspaceAsync({ id, title: id, paths: [`/tmp/${id}`] })
      const devM = await bound(service, member, 'sess-m', 1)
      const devO = await bound(service, outsider, 'sess-o', 2)
      await claim(service, (await readyTask(service, outsider, 'Outsider work', devO.id)).id, devO.id)
      const group = await service.createWorkspaceGroupAsync({ title: 'Drain', memberWorkspaceIds: [member], actor: OP })
      const settled = await service.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP })
      assert.equal(settled.state, 'paused', 'outsider in-flight work does not keep a group hold draining')
      await service.endOperatorHoldAsync({ holdId: settled.id, actor: OP })

      const memberTask = await readyTask(service, member, 'Member work', devM.id)
      await claim(service, memberTask.id, devM.id)
      const draining = await service.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP })
      assert.equal(draining.state, 'draining')
      assert.equal(await service.getOperatorHoldInFlightCountAsync(draining), 1)
    } finally {
      await db.close()
    }
  })
}

test('group holds and group changes need the operator boundary', async () => {
  assert.equal(isOperatorHoldAuthorized({ scope: 'group', actor: { id: 'lead', workspaceId: 'ws', isLead: true } }), false)
  assert.equal(isOperatorHoldAuthorized({ scope: 'group', operatorBoundary: true }), true)

  const db = await createTestMemoryDb()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const base = `http://${runtime.host}:${runtime.port}`
  const post = (path: string, body: Record<string, unknown>, operator: boolean) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(operator ? { 'x-codorq-operator': 'true' } : {}) },
    body: JSON.stringify(body)
  })
  try {
    assert.equal((await post('/api/workspace-groups', { title: 'No header' }, false)).status, 403)
    assert.equal((await post('/api/workspace-groups', { title: '' }, true)).status, 400)
    const created = await post('/api/workspace-groups', { title: 'Via HTTP' }, true)
    assert.equal(created.status, 201)
    const { group } = await created.json() as { group: { id: string } }
    assert.equal((await post(`/api/workspace-groups/${group.id}/rename`, { title: 'Renamed' }, false)).status, 403)
    assert.equal((await post(`/api/workspace-groups/${group.id}/members/add`, {}, true)).status, 400)
    const renamed = await post(`/api/workspace-groups/${group.id}/rename`, { title: 'Renamed' }, true)
    assert.equal(((await renamed.json()) as { group: { title: string } }).group.title, 'Renamed')
    const hold = await post('/api/operator/holds', { scope: 'group', groupId: group.id }, true)
    assert.equal(hold.status, 201)
    const listed = await (await fetch(`${base}/api/workspace-groups`)).json() as { groups: Array<{ id: string }> }
    assert.deepEqual(listed.groups.map(entry => entry.id), [group.id])
  } finally {
    await runtime.close()
    await db.close()
  }
})

test('mcp: agents may list groups but a lead cannot set a group hold', async () => {
  const { db, service } = await newService('sqlite')
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-groups-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  const call = async (sessionId: string | null, id: number, method: string, params: unknown = {}) => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close', Accept: 'application/json, text/event-stream', ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    })
    const text = await res.text()
    const json = text.startsWith('event: message') ? JSON.parse((text.split('\n').find(line => line.startsWith('data: ')) || 'data: {}').slice(6)) : JSON.parse(text)
    return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
  }
  try {
    await service.upsertWorkspaceAsync({ id: 'wg-mcp', title: 'MCP', paths: ['/tmp/wg-mcp'] })
    const lead = await service.registerAgentInstance({ workspaceId: 'wg-mcp', family: 'codex', roles: ['lead'], claimLeadIfMissing: true })
    const group = await service.createWorkspaceGroupAsync({ title: 'MCP group', memberWorkspaceIds: ['wg-mcp'], actor: OP })
    const transport = (await call(null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })).sessionId as string
    await service.startRuntimeSessionAsync({ workspaceId: 'wg-mcp', agentId: lead.id, sessionId: transport })
    const listed = JSON.parse((await call(transport, 2, 'tools/call', { name: 'workspace_group_list', arguments: {} })).json.result.content[0].text)
    assert.deepEqual(listed.groups.map((entry: { id: string }) => entry.id), [group.id])
    const refused = await call(transport, 3, 'tools/call', { name: 'operator_hold_set', arguments: { scope: 'group', groupId: group.id } })
    assert.equal(refused.json.result.isError, true)
    assert.match(refused.json.result.content[0].text, /Operator authority .* group hold/)
    assert.deepEqual(await service.listOperatorHoldsAsync(), [])
  } finally {
    await runtime.close()
    rmSync(dataDir, { recursive: true, force: true })
    await service.close()
    await db.close()
  }
})

// Review findings 4edaa4f3 and f8b65c18 on 358ff2a4.

type Interleave = { started: () => boolean; restore: () => void }

/**
 * Starts `competitor` at the moment the first matching statement of the operation under test has
 * run, then lets the operation continue after a pause, so both orders of the race are exercised
 * deterministically. SQLite: fires when the matching statement is prepared. PostgreSQL: fires after
 * the matching query resolves on the pool or on a transaction client.
 */
function interleave(service: MemoryService, matches: (sql: string) => boolean, competitor: () => Promise<unknown>, sink: { result?: Promise<unknown> }): Interleave {
  const adapter = (service as any).getAdapter()
  let armed = true
  const fire = () => {
    if (!armed) return false
    armed = false
    sink.result = competitor().then(() => 'ok', (error: Error) => error)
    return true
  }
  if (adapter.engine === 'sqlite') {
    const sqlite = adapter.requireSqlite()
    const prepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = (sql: string) => {
      if (matches(sql)) fire()
      return prepare(sql)
    }
    return { started: () => !armed, restore: () => { sqlite.prepare = prepare } }
  }
  const pool = adapter.requirePostgres()
  const poolQuery = pool.query.bind(pool)
  const poolConnect = pool.connect.bind(pool)
  const pause = () => new Promise(resolve => setTimeout(resolve, 200))
  const wrap = (query: (...args: any[]) => Promise<any>) => async (...args: any[]) => {
    const result = await query(...args)
    if (typeof args[0] === 'string' && matches(args[0]) && fire()) await pause()
    return result
  }
  pool.query = wrap(poolQuery)
  pool.connect = (...args: any[]) => {
    // pg's own pool.query uses the callback form; only the promise form is a caller transaction.
    if (args.length > 0) return poolConnect(...args)
    return poolConnect().then((client: any) => {
      client.query = wrap(client.query.bind(client))
      return client
    })
  }
  return { started: () => !armed, restore: () => { pool.query = poolQuery; pool.connect = poolConnect } }
}

const holdOrLockRead = (sql: string) =>
  /FOR UPDATE/i.test(sql) && sql.includes('workspace_groups') ||
  (sql.includes('FROM operator_holds') && sql.includes('ended_at IS NULL') && !sql.includes('INSERT'))

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  for (const first of ['archive', 'hold'] as const) {
    test(`${dbEngine}: archive and group hold creation never both win (${first} starts first, competitor on another service)`, async () => {
      const { db, service, restart } = await newService(dbEngine)
      const other = restart()
      const wsId = `wg-race-${first}-${dbEngine}-${Date.now().toString(36)}`
      const sink: { result?: Promise<unknown> } = {}
      let control: Interleave | undefined
      try {
        await service.upsertWorkspaceAsync({ id: wsId, title: 'Race', paths: [`/tmp/${wsId}`] })
        const group = await service.createWorkspaceGroupAsync({ title: 'Race group', memberWorkspaceIds: [wsId], actor: OP })
        const archive = (svc: MemoryService) => () => svc.setWorkspaceGroupArchivedAsync({ groupId: group.id, archived: true, actor: OP })
        const hold = (svc: MemoryService) => () => svc.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP })
        const matches = first === 'archive' ? holdOrLockRead : (sql: string) => /FOR UPDATE/i.test(sql) || sql.includes('INSERT INTO operator_holds')
        control = interleave(service, matches, first === 'archive' ? hold(other) : archive(other), sink)
        const primary = await (first === 'archive' ? archive(service) : hold(service))().then(() => 'ok', (error: Error) => error)
        control.restore()
        assert.ok(control.started(), 'the competing operation was started inside the operation under test')
        const competitor = await sink.result
        const saved = await service.getWorkspaceGroupAsync(group.id)
        const unended = (await service.listOperatorHoldsAsync()).filter(entry => entry.scope === 'group' && entry.scopeId === group.id)
        assert.ok(!(saved?.archivedAt && unended.length > 0), `never an archived group with an unended hold (primary=${primary}, competitor=${competitor})`)
        assert.equal([primary, competitor].filter(outcome => outcome === 'ok').length, 1, 'exactly one of the conflicting operations succeeds')
        const loser = [primary, competitor].find(outcome => outcome !== 'ok') as Error
        assert.match(loser.message, /active hold|archived or missing|archived; restore/)
      } finally {
        control?.restore()
        await other.close()
        await db.close()
      }
    })
  }
}

test('mcp: group listing shows only groups and members in the caller namespace; operator HTTP stays global', async () => {
  const { db, service } = await newService('sqlite')
  const foreign = new MemoryService(db, { ...(service as any).options, namespace: 'private-fixture' })
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-mcp-group-scope-'))
  const runtime = await startMcpHttpServer(
    service,
    { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' }
  )
  const web = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  const call = async (sessionId: string | null, id: number, method: string, params: unknown = {}) => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close', Accept: 'application/json, text/event-stream', ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    })
    const text = await res.text()
    const json = text.startsWith('event: message') ? JSON.parse((text.split('\n').find(line => line.startsWith('data: ')) || 'data: {}').slice(6)) : JSON.parse(text)
    return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
  }
  const list = async (transport: string, id: number, args: Record<string, unknown> = {}) =>
    JSON.parse((await call(transport, id, 'tools/call', { name: 'workspace_group_list', arguments: args })).json.result.content[0].text)
  try {
    await service.upsertWorkspaceAsync({ id: 'visible-work', title: 'Visible', paths: ['/tmp/visible-work'] })
    await foreign.upsertWorkspaceAsync({ id: 'private-ws', title: 'Private', paths: ['/tmp/private-ws'] })
    const mixed = await service.createWorkspaceGroupAsync({ title: 'Mixed', memberWorkspaceIds: ['visible-work', 'private-ws'], actor: OP })
    const foreignOnly = await service.createWorkspaceGroupAsync({ title: 'Private-only', memberWorkspaceIds: ['private-ws'], actor: OP })
    const empty = await service.createWorkspaceGroupAsync({ title: 'Empty', actor: OP })
    const archived = await service.createWorkspaceGroupAsync({ title: 'Archived visible', memberWorkspaceIds: ['visible-work'], actor: OP })
    await service.setWorkspaceGroupArchivedAsync({ groupId: archived.id, archived: true, actor: OP })

    const unbound = (await call(null, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })).sessionId as string
    assert.deepEqual(await list(unbound, 2), { ok: false, error: 'unbound_caller' }, 'an unbound caller sees no groups')

    const lead = await service.registerAgentInstance({ workspaceId: 'visible-work', family: 'codex', roles: ['lead'], claimLeadIfMissing: true })
    const transport = (await call(null, 3, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })).sessionId as string
    await service.startRuntimeSessionAsync({ workspaceId: 'visible-work', agentId: lead.id, sessionId: transport })

    const active = await list(transport, 4)
    assert.deepEqual(active.groups.map((group: { id: string; memberWorkspaceIds: string[] }) => [group.id, group.memberWorkspaceIds]), [[mixed.id, ['visible-work']]])
    const withArchived = await list(transport, 5, { includeArchived: true })
    assert.deepEqual(withArchived.groups.map((group: { id: string }) => group.id).sort(), [mixed.id, archived.id].sort())
    for (const payload of [active, withArchived]) {
      const text = JSON.stringify(payload)
      assert.doesNotMatch(text, /private-ws|Private-only/, 'no foreign member id or foreign-only group metadata leaks')
      assert.ok(!text.includes(foreignOnly.id) && !text.includes(empty.id), 'foreign-only and empty groups are hidden')
    }

    const operator = await (await fetch(`http://${web.host}:${web.port}/api/workspace-groups?includeArchived=true`)).json() as { groups: Array<{ id: string; memberWorkspaceIds: string[] }> }
    assert.deepEqual(operator.groups.map(group => group.id).sort(), [mixed.id, foreignOnly.id, empty.id, archived.id].sort(), 'the operator listing stays global')
    assert.deepEqual(operator.groups.find(group => group.id === mixed.id)?.memberWorkspaceIds.sort(), ['private-ws', 'visible-work'])
  } finally {
    await runtime.close()
    await web.close()
    rmSync(dataDir, { recursive: true, force: true })
    await foreign.close()
    await service.close()
    await db.close()
  }
})

// Finding 6b65295b: after identity_adopt moves the durable binding to transport B, the revoked
// transport A must be refused on its very first group read, not only from the second call on.

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: a replaced MCP transport cannot read groups on its first request`, async () => {
    await withAdoptHarness(async (h) => {
      const session = `group-revocation-${dbEngine}`
      const agentId = await h.hookRegister(session, ADOPT_PANE)
      const group = await h.service.createWorkspaceGroupAsync({ title: 'Revocation-sensitive group', memberWorkspaceIds: [h.workspaceId], actor: 'operator:test' })
      const a = await openAdoptTransport(h.base)
      const proofA = await mintProof(h, agentId, ADOPT_PANE, session)
      assert.equal((await callAdoptTool(h.base, a, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (proofA as any).proof })).ok, true)
      assert.ok((await callAdoptTool(h.base, a, 'workspace_group_list', {})).groups.some((g: any) => g.id === group.id))

      const b = await openAdoptTransport(h.base)
      const proofB = await mintProof(h, agentId, ADOPT_PANE, session)
      assert.equal((await callAdoptTool(h.base, b, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (proofB as any).proof })).ok, true)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(session), b)

      assert.deepEqual(await callAdoptTool(h.base, a, 'workspace_group_list', {}), { ok: false, error: 'unbound_caller' }, 'first call on the revoked transport')
      assert.deepEqual(await callAdoptTool(h.base, a, 'workspace_group_list', {}), { ok: false, error: 'unbound_caller' })
      assert.ok((await callAdoptTool(h.base, b, 'workspace_group_list', {})).groups.some((g: any) => g.id === group.id), 'the new transport keeps its scoped read')
    }, { dbEngine })
  })
}

// Finding 6b65295b, runtime-id alias path: when the runtime session id equals transport A, A
// reaches the session by its own id. After identity_adopt moves the durable binding to B, A must
// be refused on every group read while the legitimately bound same-id A was authorized before.
for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: a revoked transport whose id is the runtime session id cannot read groups`, async () => {
    await withAdoptHarness(async h => {
      const a = await openAdoptTransport(h.base)
      const session = a
      const agentId = await h.hookRegister(session, ADOPT_PANE)
      const group = await h.service.createWorkspaceGroupAsync({ title: 'Alias-sensitive group', memberWorkspaceIds: [h.workspaceId], actor: 'operator:test' })
      const proofA = await mintProof(h, agentId, ADOPT_PANE, session)
      assert.equal(proofA.ok, true)
      assert.equal((await callAdoptTool(h.base, a, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (proofA as any).proof })).ok, true)
      const initial = await callAdoptTool(h.base, a, 'workspace_group_list', {})
      assert.ok(initial.groups.some((entry: any) => entry.id === group.id), 'the bound same-id transport reads its groups')

      const b = await openAdoptTransport(h.base)
      const proofB = await mintProof(h, agentId, ADOPT_PANE, session)
      assert.equal(proofB.ok, true)
      assert.equal((await callAdoptTool(h.base, b, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: (proofB as any).proof })).ok, true)
      assert.equal(await h.service.getMcpTransportSessionIdForRuntimeSessionAsync(session), b)

      assert.deepEqual(await callAdoptTool(h.base, a, 'workspace_group_list', {}), { ok: false, error: 'unbound_caller' })
      assert.deepEqual(await callAdoptTool(h.base, a, 'workspace_group_list', {}), { ok: false, error: 'unbound_caller' })
      const current = await callAdoptTool(h.base, b, 'workspace_group_list', {})
      assert.ok(current.groups.some((entry: any) => entry.id === group.id), 'the new transport keeps its scoped list')
    }, { dbEngine })
  })
}

// Finding a724585f: holds compose from current group membership, so the final send must re-read them
// after the late eligibility await; a hold or membership that appears there means zero pane writes.
const PANE_WRITES = ['paste-buffer', 'set-buffer', 'load-buffer', 'send-keys']

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  async function lateBoundary(service: MemoryService, onEligible: () => Promise<void>) {
    let reached = false
    const original = (service as any).workerWakeHasExecutableWorkAsync.bind(service)
    ;(service as any).workerWakeHasExecutableWorkAsync = async (...args: unknown[]) => {
      const eligible = await original(...args)
      assert.equal(eligible, true)
      reached = true
      await onEligible()
      return eligible
    }
    return () => reached
  }

  test(`${dbEngine}: a group membership added after wake eligibility refuses the final send with no pane write`, async () => {
    const { db, service, calls } = await newService(dbEngine)
    try {
      const wsId = `wg-late-member-${dbEngine}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Late membership', paths: [`/tmp/${wsId}`] })
      const dev = await bound(service, wsId, 'late-member-session', 41)
      const task = await readyTask(service, wsId, 'New work', dev.id)
      const group = await service.createWorkspaceGroupAsync({ title: 'Held, empty', actor: OP })
      await service.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP })
      const reached = await lateBoundary(service, () => service.setWorkspaceGroupMemberAsync({ groupId: group.id, workspaceId: wsId, member: true, actor: OP }).then(() => undefined))
      const [binding] = await service.listTerminalBindings(wsId)
      calls.length = 0
      const result = await (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent: dev, binding, target: `${binding.tmuxSessionName}:0.41`, taskId: task.id, title: task.title, reason: 'assigned_not_claimed_retry' })
      assert.equal(reached(), true, 'the late boundary was reached')
      assert.deepEqual(result, { ok: false, reason: 'workspace_paused_or_draining' })
      assert.deepEqual(calls.filter((call) => PANE_WRITES.includes(call[0])), [])
    } finally {
      await db.close()
    }
  })

  test(`${dbEngine}: a group hold created after wake eligibility refuses the final send with no pane write`, async () => {
    const { db, service, calls } = await newService(dbEngine)
    try {
      const wsId = `wg-late-hold-${dbEngine}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Late hold', paths: [`/tmp/${wsId}`] })
      const dev = await bound(service, wsId, 'late-hold-session', 42)
      const task = await readyTask(service, wsId, 'New work', dev.id)
      const group = await service.createWorkspaceGroupAsync({ title: 'Member, not yet held', memberWorkspaceIds: [wsId], actor: OP })
      const reached = await lateBoundary(service, () => service.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP }).then(() => undefined))
      const [binding] = await service.listTerminalBindings(wsId)
      calls.length = 0
      const result = await (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent: dev, binding, target: `${binding.tmuxSessionName}:0.42`, taskId: task.id, title: task.title, reason: 'assigned_not_claimed_retry' })
      assert.equal(reached(), true, 'the late boundary was reached')
      assert.deepEqual(result, { ok: false, reason: 'workspace_paused_or_draining' })
      assert.deepEqual(calls.filter((call) => PANE_WRITES.includes(call[0])), [])
    } finally {
      await db.close()
    }
  })

  test(`${dbEngine}: owned in-flight work is still woken through the final send under a draining group hold`, async () => {
    const { db, service } = await newService(dbEngine)
    try {
      const wsId = `wg-late-owned-${dbEngine}`
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Owned continuation', paths: [`/tmp/${wsId}`] })
      const dev = await bound(service, wsId, 'late-owned-session', 43)
      const owned = await readyTask(service, wsId, 'Owned work', dev.id)
      await claim(service, owned.id, dev.id)
      const group = await service.createWorkspaceGroupAsync({ title: 'Draining', memberWorkspaceIds: [wsId], actor: OP })
      const hold = await service.createOperatorHoldAsync({ scope: 'group', groupId: group.id, actor: OP })
      assert.equal(hold.state, 'draining')
      const [binding] = await service.listTerminalBindings(wsId)
      const result = await (service as any).sendWakeToBindingAsync({ workspaceId: wsId, agent: dev, binding, target: `${binding.tmuxSessionName}:0.43`, taskId: owned.id, title: owned.title, reason: 'idle_tick' })
      assert.notEqual(result.reason, 'workspace_paused_or_draining', 'the owned in-flight task may continue to a safe handoff')
    } finally {
      await db.close()
    }
  })
}

// Finding c469ee46: the final read can find no workspace row (or fail). Neither is evidence that
// nothing is held, so both delivery branches withhold the wake with zero pane or message writes.
for (const dbEngine of ['sqlite', 'postgres'] as const) {
  for (const branch of ['terminal', 'message'] as const) {
    for (const read of ['missing', 'failing'] as const) {
      test(`${dbEngine}: a ${read} workspace at the final ${branch} send withholds the wake`, async () => {
        const { db, service, calls } = await newService(dbEngine)
        try {
          const wsId = `wg-final-${read}-${branch}-${dbEngine}`
          await service.upsertWorkspaceAsync({ id: wsId, title: 'Final read', paths: [`/tmp/${wsId}`] })
          const dev = await bound(service, wsId, `final-${read}-${branch}-session`, 44)
          const task = await readyTask(service, wsId, 'New work', dev.id)
          // The tested-ownership refusal runs once early and once just before the final hold read.
          let testedChecks = 0
          const tested = (service as any).refuseUnownedTestedWakeAsync.bind(service)
          ;(service as any).refuseUnownedTestedWakeAsync = async (...args: unknown[]) => {
            const refusal = await tested(...args)
            if (++testedChecks === 2) {
              ;(service as any).getWorkspaceByIdAsync = async () => {
                if (read === 'failing') throw new Error('workspace read failed')
                return null
              }
            }
            return refusal
          }
          let prompts = 0
          const addMessage = service.addMessageAsync.bind(service)
          ;(service as any).addMessageAsync = async (input: any) => {
            if (input.metadata?.kind === 'control_plane_prompt') prompts++
            return addMessage(input)
          }
          const [binding] = await service.listTerminalBindings(wsId)
          calls.length = 0
          const result = await (service as any).sendWakeToBindingAsync({
            workspaceId: wsId, agent: dev, binding, target: `${binding.tmuxSessionName}:0.44`,
            skipTerminalInjection: branch === 'message', taskId: task.id, title: task.title, reason: 'assigned_not_claimed_retry'
          })
          assert.equal(testedChecks, 2, 'the final boundary was reached')
          assert.deepEqual(result, { ok: false, reason: 'workspace_paused_or_draining' })
          assert.deepEqual(calls.filter((call) => PANE_WRITES.includes(call[0])), [])
          assert.equal(prompts, 0)
        } finally {
          await db.close()
        }
      })
    }
  }
}
