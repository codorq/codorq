import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createAsyncDrain, createDrainedClose, createRuntimeShutdown, installShutdownSignals } from '../src/runtime/shutdown.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test('one shutdown waits for independent listeners and admitted service writes before closing storage', async () => {
  const web = deferred(), mcp = deferred(), coreHttp = deferred(), service = deferred(), serviceStarted = deferred()
  const events: string[] = []
  const close = createRuntimeShutdown({
    stopTelemetry: () => { events.push('telemetry') },
    closeChannel: async () => { events.push('channel') },
    closeWeb: async () => {
      events.push('web')
      await web.promise
    },
    closeMcp: async () => {
      events.push('mcp')
      await mcp.promise
    },
    closeCoreHttp: async () => {
      events.push('coreHttp')
      await coreHttp.promise
    },
    closeService: async () => {
      events.push('service')
      serviceStarted.resolve()
      await service.promise
      events.push('write drained')
    },
    closeDatabase: async () => { events.push('database') }
  })
  const first = close()
  assert.equal(close(), first)
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(events, ['telemetry', 'channel', 'web', 'mcp', 'coreHttp'])
  web.resolve()
  mcp.resolve()
  await Promise.resolve()
  assert.equal(events.includes('service'), false)
  coreHttp.resolve()
  await serviceStarted.promise
  assert.equal(events.includes('database'), false)
  service.resolve()
  await first
  assert.deepEqual(events.slice(-2), ['write drained', 'database'])
  await close()
  assert.equal(events.filter(event => event === 'database').length, 1)
})

test('repeated mixed signals keep their handlers and never interrupt or repeat async cleanup', async () => {
  const signals = new EventEmitter(), writing = deferred(), started = deferred(), released = deferred()
  let calls = 0, finished = false
  let holds = 0
  const failures: unknown[] = []
  const close = async () => {
    calls++
    started.resolve()
    await writing.promise
    finished = true
  }
  const remove = installShutdownSignals(signals, close, error => { failures.push(error) }, () => {
    holds++
    return () => {
      holds--
      released.resolve()
    }
  })
  assert.equal(signals.emit('SIGTERM'), true)
  await started.promise
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGTERM']) assert.equal(signals.emit(signal), true)
  assert.equal(calls, 1)
  assert.equal(finished, false)
  assert.equal(holds, 1)
  assert.equal(signals.listenerCount('SIGTERM'), 1)
  writing.resolve()
  await released.promise
  signals.emit('SIGINT')
  assert.equal(calls, 1)
  assert.equal(finished, true)
  assert.equal(holds, 0)
  assert.deepEqual(failures, [])
  remove()
  assert.equal(signals.listenerCount('SIGTERM'), 0)
  assert.equal(signals.listenerCount('SIGINT'), 0)
})

test('one cleanup failure still attempts every peer drain and preserves storage on unverified drain', async () => {
  const peer = deferred(), started = deferred()
  const failure = new Error('web drain failed')
  let database = false, peers = 0
  const close = createRuntimeShutdown({
    stopTelemetry: () => { peers++ },
    closeChannel: async () => { peers++ },
    closeWeb: () => { throw failure },
    closeMcp: async () => {
      peers++
      started.resolve()
      await peer.promise
    },
    closeCoreHttp: async () => { peers++ },
    closeService: async () => { peers++ },
    closeDatabase: () => { database = true }
  })
  const closing = close()
  const rejected = assert.rejects(closing, error => error instanceof AggregateError && error.errors.includes(failure))
  await started.promise
  assert.equal(database, false)
  peer.resolve()
  await rejected
  assert.equal(peers, 5)
  assert.equal(database, false)
  assert.equal(close(), closing)
})

test('a coreHttp close failure also preserves storage while still draining peers', async () => {
  const failure = new Error('coreHttp drain failed')
  let database = false, serviceClosed = false
  const close = createRuntimeShutdown({
    stopTelemetry: () => undefined,
    closeChannel: async () => undefined,
    closeWeb: async () => undefined,
    closeMcp: async () => undefined,
    closeCoreHttp: async () => { throw failure },
    closeService: async () => { serviceClosed = true },
    closeDatabase: async () => { database = true }
  })
  await assert.rejects(close(), error => error instanceof AggregateError && error.errors.includes(failure))
  assert.equal(serviceClosed, true)
  assert.equal(database, false)
})

test('drain includes admitted callbacks that have not started and rejects new work without executing it', async () => {
  const drain = createAsyncDrain(), writing = deferred()
  let writes = 0, drained = false, refused = false
  const admitted = drain.run(async () => {
    writes++
    await writing.promise
  })
  const closing = drain.close().then(() => { drained = true })
  await assert.rejects(drain.run(async () => { refused = true }), /runtime_closing/)
  assert.equal(writes, 1)
  assert.equal(refused, false)
  assert.equal(drained, false)
  writing.resolve()
  await admitted
  await closing
  assert.equal(drained, true)
})

test('a rejected admitted callback settles the drain and reports its original failure to its caller', async () => {
  const drain = createAsyncDrain(), failure = new Error('write failed')
  const rejected = assert.rejects(drain.run(async () => { throw failure }), error => error === failure)
  await drain.close()
  await rejected
})

test('signal cleanup failure is reported once without removing repeat-signal protection', async () => {
  const signals = new EventEmitter(), reported = deferred(), failure = new Error('close failed')
  const errors: unknown[] = []
  const remove = installShutdownSignals(signals, async () => { throw failure }, error => {
    errors.push(error)
    reported.resolve()
  })
  signals.emit('SIGTERM')
  await reported.promise
  signals.emit('SIGTERM')
  signals.emit('SIGINT')
  assert.deepEqual(errors, [failure])
  assert.equal(signals.listenerCount('SIGTERM'), 1)
  remove()
})

test('SDK tool drain can complete before persistent response streams are closed', async () => {
  const tools = createAsyncDrain(), write = deferred(), toolStarted = deferred()
  const events: string[] = []
  const tool = tools.run(async () => {
    toolStarted.resolve()
    await write.promise
    events.push('tool write')
  })
  const stream = deferred()
  const closeSession = createDrainedClose(tools, async () => {
    events.push('close SDK stream')
    stream.resolve()
  })
  await toolStarted.promise
  const closing = closeSession()
  assert.deepEqual(events, [])
  write.resolve()
  await closing
  await tool
  await stream.promise
  assert.deepEqual(events, ['tool write', 'close SDK stream'])
})
