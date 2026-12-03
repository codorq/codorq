import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clearAllResources,
  fetchResource,
  getResourceSnapshot,
  scheduleResourceFetch
} from '../web/src/lib/resource-cache.js'
import { resourceStatus } from '../web/src/lib/useResource.js'
import { DEFAULT_FETCH_TIMEOUT_MS, fetchJson, RuntimeTimeoutError } from '../web/src/utils.js'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('resource cache deduplicates in-flight requests by key', async () => {
  clearAllResources()
  let calls = 0
  const fetcher = async () => {
    calls += 1
    await sleep(20)
    return { ok: true }
  }

  const [left, right] = await Promise.all([
    fetchResource('dedup', fetcher),
    fetchResource('dedup', fetcher)
  ])

  assert.equal(calls, 1)
  assert.deepEqual(left, { ok: true })
  assert.deepEqual(right, { ok: true })
})

test('resource cache debounces scheduled refetches', async () => {
  clearAllResources()
  let calls = 0
  const fetcher = async () => {
    calls += 1
    return calls
  }

  scheduleResourceFetch('debounce', fetcher, { debounceMs: 25 })
  scheduleResourceFetch('debounce', fetcher, { debounceMs: 25 })
  scheduleResourceFetch('debounce', fetcher, { debounceMs: 25 })
  await sleep(60)

  assert.equal(calls, 1)
  assert.equal(getResourceSnapshot<number>('debounce').data, 1)
})

test('resource cache keeps stale data visible during failed refetch', async () => {
  clearAllResources()
  await fetchResource('stale', async () => 'first')

  await assert.rejects(
    () => fetchResource('stale', async () => {
      throw new Error('temporary outage')
    }, { retry: 0 }),
    /temporary outage/
  )

  const snapshot = getResourceSnapshot<string>('stale')
  assert.equal(snapshot.data, 'first')
  assert.equal(snapshot.error?.message, 'temporary outage')
  assert.equal(snapshot.isLoading, false)
})

test('resource cache keeps the last failure through an in-flight refresh until a success clears it', async () => {
  clearAllResources()
  await fetchResource('last-error', async () => 'first', { retry: 0 })
  assert.equal(getResourceSnapshot<string>('last-error').lastError, null)
  await assert.rejects(fetchResource('last-error', async () => { throw new Error('outage') }, { retry: 0 }), /outage/)

  let resolve!: (value: string) => void
  const pending = fetchResource<string>('last-error', () => new Promise(done => { resolve = done }), { retry: 0 })
  const inFlight = getResourceSnapshot<string>('last-error')
  assert.equal(inFlight.error, null, 'error keeps its existing meaning: cleared when a refresh starts')
  assert.equal(inFlight.lastError?.message, 'outage', 'the failure stays known while the refresh is in flight')

  resolve('second')
  await pending
  const recovered = getResourceSnapshot<string>('last-error')
  assert.equal(recovered.data, 'second')
  assert.equal(recovered.lastError, null, 'only a success clears it')
})

test('resource cache retries once before exposing an error', async () => {
  clearAllResources()
  let calls = 0
  const value = await fetchResource('retry', async () => {
    calls += 1
    if (calls === 1) throw new Error('first failure')
    return 'ok'
  }, { retry: 1, retryDelayMs: 1 })

  assert.equal(value, 'ok')
  assert.equal(calls, 2)
  assert.equal(getResourceSnapshot<string>('retry').error, null)
})

test('resource status distinguishes first load, empty, ready, and terminal error', () => {
  assert.equal(resourceStatus({ data: undefined, error: null }), 'loading')
  assert.equal(resourceStatus({ data: [], error: null }), 'empty')
  assert.equal(resourceStatus({ data: ['item'], error: null }), 'ready')
  assert.equal(resourceStatus({ data: undefined, error: new Error('offline') }), 'error')
  assert.equal(
    resourceStatus({ data: { items: [] }, error: null }, (data) => data.items.length === 0),
    'empty'
  )
})

test('fetchJson times out with an operator-readable runtime error', async () => {
  assert.equal(DEFAULT_FETCH_TIMEOUT_MS, 12_000)
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
  })) as typeof fetch
  try {
    await assert.rejects(
      fetchJson('/api/slow', { timeoutMs: 5 }),
      (error: unknown) => error instanceof RuntimeTimeoutError && /Runtime not responding/.test(error.message)
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('resource cache exposes a runtime timeout without silently waiting through a retry', async () => {
  clearAllResources()
  let calls = 0
  await assert.rejects(
    fetchResource('timeout', async () => {
      calls += 1
      throw new RuntimeTimeoutError(12_000)
    }, { retry: 1, retryDelayMs: 1 }),
    /Runtime not responding/
  )
  assert.equal(calls, 1)
  assert.equal(getResourceSnapshot('timeout').error?.name, 'RuntimeTimeoutError')
})
