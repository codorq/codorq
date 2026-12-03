import test from 'node:test'
import assert from 'node:assert/strict'
import { retireInactiveAgent, type RetirementSnapshot } from '../src/web/agent-retirement.js'

const current: RetirementSnapshot = {
  id: 'owned-agent', workspaceId: 'owned-workspace', sessionId: 'owned-session',
  status: 'transport_dead', exitReason: undefined, isLive: false
}

async function checkRefusal(fresh: RetirementSnapshot | null) {
  const calls: string[] = []
  const result = await retireInactiveAgent(current, {
    readAgent: async id => { assert.equal(id, current.id); calls.push('read'); return fresh },
    unregister: async () => { calls.push('unregister'); return true }
  })
  assert.deepEqual(calls, ['read'])
  assert.deepEqual(result, { kind: 'refused', error: 'Agent is no longer consistently inactive. Refresh before closing it.' })
}

for (const status of ['transport_dead', 'expired'] as const) {
  test(`eligible ${status} snapshot delegates the exact fresh tuple once`, async () => {
    const snapshot = { ...current, status }
    const calls: unknown[][] = []
    const result = await retireInactiveAgent(snapshot, {
      readAgent: async id => { calls.push(['read', id]); return { ...snapshot } },
      unregister: async (...args) => { calls.push(['unregister', ...args]); return true }
    })
    assert.deepEqual(calls, [['read', current.id], ['unregister', current.id, current.sessionId, status]])
    assert.deepEqual(result, { kind: 'attempted', ok: true })
  })
}

test('live fresh evidence refuses even when the identity and session tuple are unchanged', async () => {
  await checkRefusal({ ...current, isLive: true })
})

const changes: Array<[string, Partial<RetirementSnapshot>]> = [
  ['identity', { id: 'other-agent' }], ['workspace', { workspaceId: 'other-workspace' }],
  ['session', { sessionId: 'other-session' }], ['status', { status: 'expired' }],
  ['exit reason', { exitReason: 'operator' }]
]
for (const [name, change] of changes) {
  test(`fresh ${name} drift refuses without unregistering`, async () => { await checkRefusal({ ...current, ...change }) })
}

for (const status of ['active', 'idle'] as const) {
  test(`${status} is refused even with a false canonical boolean and consistent tuple`, async () => {
    let mutations = 0
    const snapshot = { ...current, status }
    const result = await retireInactiveAgent(snapshot, {
      readAgent: async () => snapshot, unregister: async () => { mutations++; return true }
    })
    assert.equal(result.kind, 'refused')
    assert.equal(mutations, 0)
  })
}

test('missing fresh record refuses without mutation', async () => { await checkRefusal(null) })
test('malformed boolean is not treated as canonical false', async () => {
  await checkRefusal({ ...current, isLive: 0 } as unknown as RetirementSnapshot)
})
test('fresh read error refuses without invoking the mutation', async () => {
  let mutations = 0
  const result = await retireInactiveAgent(current, {
    readAgent: async () => { throw new Error('read failed') },
    unregister: async () => { mutations++; return true }
  })
  assert.deepEqual(result, { kind: 'refused', error: 'Current agent state is unavailable. Refresh before closing it.' })
  assert.equal(mutations, 0)
})

test('unregister waits for the fresh read and preserves read-before-write order', async () => {
  const calls: string[] = []
  let release!: (snapshot: RetirementSnapshot) => void
  const read = new Promise<RetirementSnapshot>(resolve => { release = resolve })
  const pending = retireInactiveAgent(current, {
    readAgent: () => { calls.push('read'); return read },
    unregister: async (...args) => {
      assert.deepEqual(args, [current.id, current.sessionId, current.status])
      calls.push('unregister'); return true
    }
  })
  assert.deepEqual(calls, ['read'])
  release({ ...current })
  assert.deepEqual(await pending, { kind: 'attempted', ok: true })
  assert.deepEqual(calls, ['read', 'unregister'])
})

test('a false CAS outcome remains an attempted false result', async () => {
  assert.deepEqual(await retireInactiveAgent(current, {
    readAgent: async () => ({ ...current }), unregister: async () => false
  }), { kind: 'attempted', ok: false })
})
test('mutation errors propagate instead of being relabelled as read refusals', async () => {
  const error = new Error('mutation failed')
  await assert.rejects(retireInactiveAgent(current, {
    readAgent: async () => ({ ...current }), unregister: async () => { throw error }
  }), cause => cause === error)
})
