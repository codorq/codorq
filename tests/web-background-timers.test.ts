import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'

test('web request-scoped services do not start background wake timers', async () => {
  const originalSetInterval = globalThis.setInterval
  const intervals: number[] = []
  globalThis.setInterval = ((handler: Parameters<typeof globalThis.setInterval>[0], timeout?: number, ...args: unknown[]) => {
    intervals.push(Number(timeout))
    return originalSetInterval(handler as any, timeout, ...args as any[])
  }) as typeof globalThis.setInterval

  const db = await createTestMemoryDb()
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    runtime = await startWebServer({
      db,
      host: '127.0.0.1',
      port: 0,
      startIdleWakeTimer: true,
      frontendDistDir: testFixturePath('web-dist')
    })

    assert.equal(intervals.filter((ms) => ms === 120_000).length, 1)
    assert.equal(intervals.filter((ms) => ms === 60_000).length, 1)

    const response = await fetch(`http://${runtime.host}:${runtime.port}/api/operator-actions`)
    assert.equal(response.status, 200)
    const body = await response.json() as { ok?: boolean }
    assert.equal(body.ok, true)

    assert.equal(intervals.filter((ms) => ms === 120_000).length, 1)
    assert.equal(intervals.filter((ms) => ms === 60_000).length, 1)
  } finally {
    if (runtime) await runtime.close()
    await db.close()
    globalThis.setInterval = originalSetInterval
  }
})

test('web listen failure drains its timers and preserves a borrowed database', async (t) => {
  const db = await createTestMemoryDb()
  const blocker = createServer()
  blocker.listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  const address = blocker.address()
  assert.ok(address && typeof address === 'object')
  const closeDatabase = t.mock.method(db, 'close')
  const set = t.mock.method(globalThis, 'setInterval')
  const clear = t.mock.method(globalThis, 'clearInterval')

  try {
    await assert.rejects(startWebServer({
      db,
      host: '127.0.0.1',
      port: address.port,
      startIdleWakeTimer: true,
      frontendDistDir: testFixturePath('web-dist')
    }), { code: 'EADDRINUSE' })
    const scheduler = set.mock.calls.find(call => call.arguments[1] === 10_000)?.result
    assert.ok(scheduler)
    assert.ok(clear.mock.calls.some(call => call.arguments[0] === scheduler))
    assert.equal(closeDatabase.mock.callCount(), 0)
  } finally {
    await new Promise<void>((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()))
    await db.close()
  }
})
