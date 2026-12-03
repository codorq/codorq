import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentFamilyPolicyService, type AgentFamilyPolicyPorts, type PolicyClock } from '../src/core/agent-family-policy-service.js'
import type { WorkspaceRecord } from '../src/core/workspaces.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture() {
  const events: string[] = []
  const audits: Parameters<AgentFamilyPolicyPorts['logEvent']>[0][] = []
  const published: Array<Parameters<AgentFamilyPolicyPorts['publishWorkspaceUpdated']>> = []
  const writes: Array<{ json: string; at: string }> = []
  const workspaceWrites: Array<{ id: string; metadata: Record<string, unknown> }> = []
  const workspace: WorkspaceRecord = {
    id: 'w', title: 'Workspace', namespace: 'n', paths: ['/owned'], status: 'active',
    leadState: 'missing', createdAt: 'created', updatedAt: 'updated',
    metadata: { untouched: { marker: 'kept' }, familyPauses: { codex: true } }
  }
  let now = 0
  let iso = 0
  let reads = 0
  let stored: string | undefined
  const ports: AgentFamilyPolicyPorts = {
    storage: {
      readGlobalRaw: () => { events.push('global.read'); reads++; return stored === undefined ? undefined : { value: stored } },
      writeGlobalRaw: (json, at) => { events.push('global.write'); writes.push({ json, at }); stored = json },
      readWorkspace: async id => { events.push('workspace.read'); assert.equal(id, 'w'); return workspace },
      writeWorkspaceMetadata: (id, metadata, clock) => {
        events.push('workspace.adapter')
        clock('iso')
        events.push('workspace.serialize')
        JSON.stringify(metadata)
        workspaceWrites.push({ id, metadata })
      }
    },
    invalidateWorkspace: id => { assert.equal(id, 'w'); events.push('invalidate') },
    publishWorkspaceUpdated: (id, payload) => { events.push('publish'); published.push([id, payload]) },
    logEvent: value => { events.push('audit'); audits.push(value) },
    clock: ((op: 'now' | 'iso') => {
      events.push('clock.' + op)
      return op === 'now' ? now : 'iso-' + ++iso
    }) as PolicyClock
  }
  return { service: new AgentFamilyPolicyService(ports), ports, events, audits, published,
    workspace, writes, workspaceWrites, setNow: (value: number) => { now = value },
    setStored: (value: string | undefined) => { stored = value }, reads: () => reads }
}

test('construction performs no effects; immediate SQLite read/cache effects precede Promise return', async () => {
  const f = fixture()
  assert.deepEqual(f.events, [])
  const first = f.service.getGlobal()
  assert.ok(first instanceof Promise)
  assert.deepEqual(f.events, ['clock.now', 'global.read'])
  const second = f.service.getGlobal()
  assert.deepEqual(f.events, ['clock.now', 'global.read', 'clock.now'])
  const policy = await first
  assert.equal(await second, policy)
  assert.deepEqual(Object.values(policy).map(value => value.enabled), [true, true, true, true])
})

test('cache expires at 5000ms, not at 4999ms; instances never share cache', async () => {
  const f = fixture()
  const first = await f.service.getGlobal()
  f.setNow(4999)
  assert.equal(await f.service.getGlobal(), first)
  f.setNow(5000)
  assert.notEqual(await f.service.getGlobal(), first)
  assert.equal(f.reads(), 2)
  const other = fixture()
  await other.service.getGlobal()
  assert.equal(other.reads(), 1)
})

for (const raw of ['', '{malformed', 'null', '[]', '{"codex":{"enabled":"invalid"}}']) {
  test(`missing/malformed policy defaults without rejecting: ${raw}`, async () => {
    const f = fixture()
    f.setStored(raw)
    assert.equal((await f.service.getGlobal()).codex.enabled, true)
    assert.equal(f.reads(), 1)
  })
}

test('PG raw rows are interpreted after its original Promise resolves; cache uses initial time', async () => {
  const f = fixture()
  const query = deferred<{ rows: Array<{ value: unknown }> }>()
  f.ports.storage.readGlobalRaw = () => { f.events.push('pg.read'); return query.promise }
  const pending = f.service.getGlobal()
  assert.deepEqual(f.events, ['clock.now', 'pg.read'])
  let rowReads = 0
  const row = { get value() { rowReads++; return '{"codex":{"enabled":false}}' } }
  assert.equal(rowReads, 0)
  f.setNow(5000)
  query.resolve({ rows: [row] })
  assert.equal((await pending).codex.enabled, false)
  assert.equal(rowReads, 1)
  f.ports.storage.readGlobalRaw = () => { f.events.push('expired.read'); return undefined }
  assert.equal((await f.service.getGlobal()).codex.enabled, true)
  assert.deepEqual(f.events, ['clock.now', 'pg.read', 'clock.now', 'expired.read'])
})

test('SQLite read failure rejects publicly and leaves cache cold', async () => {
  const f = fixture()
  const failure = new Error('read')
  f.ports.storage.readGlobalRaw = () => { f.events.push('failed.read'); throw failure }
  let result: Promise<unknown> | undefined
  assert.doesNotThrow(() => { result = f.service.getGlobal() })
  await assert.rejects(result!, value => value === failure)
  f.ports.storage.readGlobalRaw = () => { f.events.push('retry.read'); return undefined }
  await f.service.getGlobal()
  assert.deepEqual(f.events, ['clock.now', 'failed.read', 'clock.now', 'retry.read'])
})

test('global write keeps distinct clock calls, trimmed storage, raw audit and cache-before-audit', async () => {
  const f = fixture()
  await f.service.getGlobal()
  f.events.length = 0
  f.ports.logEvent = event => {
    f.events.push('audit')
    f.audits.push(event)
    // A reentrant read must observe the new cache synchronously, without storage access.
    void f.service.getGlobal()
  }
  const pending = f.service.setGlobal({ family: 'codex', enabled: false, reason: ' why ', updatedBy: ' ', actorAgentId: ' actor ' })
  assert.deepEqual(f.events, ['clock.now'])
  const result = await pending
  assert.deepEqual(f.events, ['clock.now', 'clock.iso', 'clock.iso', 'global.write', 'clock.now', 'audit', 'clock.now'])
  assert.deepEqual(result.codex, { family: 'codex', enabled: false, reason: 'why', updatedAt: 'iso-1', updatedBy: 'actor' })
  assert.equal(f.writes[0].at, 'iso-2')
  assert.deepEqual(JSON.parse(f.writes[0].json).codex, result.codex)
  assert.deepEqual(f.audits[0], { action: 'set_global_agent_family_policy', entity: 'system', entityId: 'global',
    metadata: { family: 'codex', enabled: false, reason: ' why ', updatedBy: ' ' } })
})

for (const asyncWrite of [false, true]) {
  test(`global ${asyncWrite ? 'PG' : 'SQLite'} write failure preserves old cache and skips audit`, async () => {
    const f = fixture()
    const old = await f.service.getGlobal()
    f.events.length = 0
    const failure = new Error('write')
    const query = deferred<unknown>()
    f.ports.storage.writeGlobalRaw = () => {
      f.events.push('failed.write')
      if (asyncWrite) return query.promise
      throw failure
    }
    const result = f.service.setGlobal({ family: 'codex', enabled: false })
    if (asyncWrite) { await Promise.resolve(); query.reject(failure) }
    await assert.rejects(result, value => value === failure)
    assert.equal(await f.service.getGlobal(), old)
    assert.deepEqual(f.events, ['clock.now', 'clock.iso', 'clock.iso', 'failed.write', 'clock.now'])
    assert.deepEqual(f.audits, [])
  })
}

test('PG successful write does not cache or audit before persistence completes', async () => {
  const f = fixture()
  const old = await f.service.getGlobal()
  const query = deferred<unknown>()
  f.ports.storage.writeGlobalRaw = () => { f.events.push('pg.write'); return query.promise }
  const pending = f.service.setGlobal({ family: 'codex', enabled: false })
  await Promise.resolve()
  assert.equal(await f.service.getGlobal(), old)
  assert.deepEqual(f.audits, [])
  query.resolve({ rowCount: 1 })
  const updated = await pending
  assert.equal((await f.service.getGlobal()), updated)
  assert.equal(f.audits.length, 1)
})

test('workspace write preserves metadata, row time, readback/invalidation/global/event/audit order', async () => {
  const f = fixture()
  const untouched = f.workspace.metadata!.untouched
  Object.freeze(f.workspace.metadata!.familyPauses)
  Object.freeze(f.workspace.metadata)
  Object.freeze(f.workspace)
  const result = await f.service.setWorkspace({ workspaceId: 'w', family: 'codex', mode: 'disabled',
    reason: ' why ', updatedBy: ' ', actorAgentId: ' actor ' })
  assert.deepEqual(f.events, ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso',
    'workspace.serialize', 'workspace.read', 'invalidate', 'clock.now', 'global.read', 'publish', 'audit'])
  const metadata = f.workspaceWrites[0].metadata
  assert.equal(metadata.untouched, untouched)
  assert.equal(metadata.familyPauses, f.workspace.metadata!.familyPauses)
  assert.equal(f.workspace.metadata!.agentFamilyPolicy, undefined)
  assert.equal(metadata.agentFamilyPolicy, result.workspacePolicy)
  assert.equal(result.workspace, f.workspace)
  assert.equal(result.workspacePolicy.codex.updatedAt, 'iso-1')
  assert.equal(result.workspacePolicy.codex.updatedBy, 'actor')
  assert.equal(result.workspacePolicy.codex.reason, 'why')
  assert.equal(result.effectivePolicy.codex.effective, false)
  assert.deepEqual(f.published, [['w', { workspaceId: 'w', title: 'Workspace', status: 'active', agentFamilyPolicy: result.workspacePolicy }]])
  assert.deepEqual(f.audits[0].metadata, { family: 'codex', mode: 'disabled', reason: ' why ', updatedBy: ' ' })
})

test('workspace missing/readback errors keep the original messages and stop later effects', async () => {
  for (const missingAt of [1, 2]) {
    const f = fixture()
    let count = 0
    f.ports.storage.readWorkspace = async () => { f.events.push('workspace.read'); return ++count === missingAt ? null : f.workspace }
    await assert.rejects(f.service.setWorkspace({ workspaceId: 'w', family: 'codex', mode: 'inherit' }),
      { message: missingAt === 1 ? 'Workspace not found: w' : 'Unable to load updated workspace: w' })
    assert.deepEqual(f.published, [])
    assert.deepEqual(f.audits, [])
    assert.equal(f.events.includes('invalidate'), false)
  }
})

for (const failAt of ['write', 'invalidate', 'global', 'publish', 'audit'] as const) {
  test(`workspace ${failAt} failure propagates without later effects`, async () => {
    const f = fixture()
    const failure = new Error(failAt)
    if (failAt === 'write') f.ports.storage.writeWorkspaceMetadata = () => { f.events.push('failed.write'); throw failure }
    if (failAt === 'invalidate') f.ports.invalidateWorkspace = () => { f.events.push('failed.invalidate'); throw failure }
    if (failAt === 'global') f.ports.storage.readGlobalRaw = () => { f.events.push('failed.global'); throw failure }
    if (failAt === 'publish') f.ports.publishWorkspaceUpdated = () => { f.events.push('failed.publish'); throw failure }
    if (failAt === 'audit') f.ports.logEvent = () => { f.events.push('failed.audit'); throw failure }
    await assert.rejects(f.service.setWorkspace({ workspaceId: 'w', family: 'codex', mode: 'enabled' }), value => value === failure)
    const tails = {
      write: ['workspace.read', 'clock.iso', 'failed.write'],
      invalidate: ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso', 'workspace.serialize', 'workspace.read', 'failed.invalidate'],
      global: ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso', 'workspace.serialize', 'workspace.read', 'invalidate', 'clock.now', 'failed.global'],
      publish: ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso', 'workspace.serialize', 'workspace.read', 'invalidate', 'clock.now', 'global.read', 'failed.publish'],
      audit: ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso', 'workspace.serialize', 'workspace.read', 'invalidate', 'clock.now', 'global.read', 'publish', 'failed.audit']
    }
    assert.deepEqual(f.events, tails[failAt])
  })
}

test('effective read waits for global before workspace and global-disable overrides workspace enable', async () => {
  const f = fixture()
  const query = deferred<{ rows: Array<{ value: unknown }> }>()
  f.ports.storage.readGlobalRaw = () => { f.events.push('pg.read'); return query.promise }
  f.workspace.metadata!.agentFamilyPolicy = { codex: { mode: 'enabled' } }
  const result = f.service.getEffective('w')
  assert.deepEqual(f.events, ['clock.now', 'pg.read'])
  query.resolve({ rows: [{ value: '{"codex":{"enabled":false}}' }] })
  assert.equal((await result).codex.effective, false)
  assert.deepEqual(f.events, ['clock.now', 'pg.read', 'workspace.read'])
})

test('workspace read rejects missing workspace and does not read global policy', async () => {
  const f = fixture()
  f.ports.storage.readWorkspace = async () => null
  await assert.rejects(f.service.getWorkspace('missing'), { message: 'Workspace not found: missing' })
  assert.deepEqual(f.events, [])
})

test('PG workspace write awaits persistence before readback; rejection leaves later effects absent', async () => {
  for (const succeeds of [true, false]) {
    const f = fixture()
    const query = deferred<unknown>()
    const failure = new Error('pg workspace write')
    f.ports.storage.writeWorkspaceMetadata = (_id, _metadata, clock) => {
      f.events.push('workspace.adapter')
      clock('iso')
      f.events.push('pg.write')
      return query.promise
    }
    const pending = f.service.setWorkspace({ workspaceId: 'w', family: 'claude', mode: 'disabled' })
    await Promise.resolve()
    assert.deepEqual(f.events, ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso', 'pg.write'])
    if (succeeds) {
      query.resolve({ rowCount: 1 })
      await pending
      assert.deepEqual(f.events, ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso', 'pg.write',
        'workspace.read', 'invalidate', 'clock.now', 'global.read', 'publish', 'audit'])
    } else {
      query.reject(failure)
      await assert.rejects(pending, error => error === failure)
      assert.deepEqual(f.events, ['workspace.read', 'clock.iso', 'workspace.adapter', 'clock.iso', 'pg.write'])
    }
  }
})

test('global audit failure rejects after persisted state and cache have already changed', async () => {
  const f = fixture()
  const failure = new Error('audit')
  f.ports.logEvent = () => { f.events.push('failed.audit'); throw failure }
  await assert.rejects(f.service.setGlobal({ family: 'codex', enabled: false }), error => error === failure)
  assert.equal(f.writes.length, 1)
  assert.equal((await f.service.getGlobal()).codex.enabled, false)
  assert.equal(f.reads(), 1)
  assert.deepEqual(f.events, ['clock.now', 'global.read', 'clock.iso', 'clock.iso', 'global.write',
    'clock.now', 'failed.audit', 'clock.now'])
})

test('PG read rejection preserves the exact error and never fills the cache', async () => {
  const f = fixture()
  const query = deferred<{ rows: Array<{ value: unknown }> }>()
  const failure = new Error('pg read')
  f.ports.storage.readGlobalRaw = () => { f.events.push('pg.read'); return query.promise }
  const pending = f.service.getGlobal()
  query.reject(failure)
  await assert.rejects(pending, error => error === failure)
  f.ports.storage.readGlobalRaw = () => { f.events.push('fresh.read'); return undefined }
  await f.service.getGlobal()
  assert.deepEqual(f.events, ['clock.now', 'pg.read', 'clock.now', 'fresh.read'])
})
