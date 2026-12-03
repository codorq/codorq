import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import {
  ChannelSocketUnavailableError,
  DEFAULT_CHANNEL_SOCKET_PATH,
  derivedRuntimeChannelSocketPath,
  heartbeatChannelAgent,
  registerChannelAgent,
  recordActiveChannelSocket,
  resolveChannelSocketPath,
  resolveRuntimeChannelSocketPath,
  sendChannelPost,
  startChannelServer,
  subscribeChannel,
  unregisterChannelAgent
} from '../src/channel/socket.js'

function socketPath() {
  return join('/tmp', `memorybridge-${randomUUID()}.sock`)
}

test('runtime socket selection uses the data directory for default ports', () => {
  const dataDir = join(tmpdir(), `memorybridge-data-${randomUUID()}`)
  const selected = resolveRuntimeChannelSocketPath({
    dataDir,
    env: {},
    mcpPort: 8787,
    webPort: 4173
  })

  assert.equal(selected.socketPath, derivedRuntimeChannelSocketPath(dataDir))
  assert.equal(selected.source, 'default')
})

test('runtime socket selection keeps explicit socket for custom ports', () => {
  const dataDir = join(tmpdir(), `memorybridge-data-${randomUUID()}`)
  const selected = resolveRuntimeChannelSocketPath({
    explicitSocketPath: DEFAULT_CHANNEL_SOCKET_PATH,
    dataDir,
    env: {},
    mcpPort: 8788,
    webPort: 4174
  })

  assert.equal(selected.socketPath, DEFAULT_CHANNEL_SOCKET_PATH)
  assert.equal(selected.source, 'explicit')
})

test('runtime socket selection keeps env socket for custom ports', () => {
  const dataDir = join(tmpdir(), `memorybridge-data-${randomUUID()}`)
  const envSocket = socketPath()
  const selected = resolveRuntimeChannelSocketPath({
    dataDir,
    env: { CODORQ_CHANNEL_SOCKET: envSocket },
    mcpPort: 8788,
    webPort: 4174
  })

  assert.equal(selected.socketPath, envSocket)
  assert.equal(selected.source, 'env')
})

test('runtime socket selection derives isolated socket for custom ports', () => {
  const dataDir = join(tmpdir(), `memorybridge-data-${randomUUID()}`)
  const selected = resolveRuntimeChannelSocketPath({
    dataDir,
    env: {},
    mcpPort: 8788,
    webPort: 4174
  })

  assert.equal(selected.socketPath, derivedRuntimeChannelSocketPath(dataDir))
  assert.notEqual(selected.socketPath, DEFAULT_CHANNEL_SOCKET_PATH)
  assert.equal(selected.source, 'derived')
})

test('channel-register assigns sequential numbers per agent in a topic', async () => {
  const path = socketPath()
  const parentMode = statSync(dirname(path)).mode & 0o777
  const server = await startChannelServer({ socketPath: path, historySize: 20 })
  try {
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600)
      assert.equal(statSync(dirname(path)).mode & 0o777, parentMode)
    }
    const first = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'claude'
    })
    const second = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'claude'
    })
    const third = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'antigravity'
    })

    assert.equal(first.name, 'Claude Code #1')
    assert.ok(first.registrationId.length > 10)
    assert.equal(second.name, 'Claude Code #2')
    assert.equal(third.name, 'Antigravity #1')
  } finally {
    server.close()
  }
})

test('presence expires after TTL without heartbeat and frees the slot', async () => {
  const path = socketPath()
  const server = await startChannelServer({
    socketPath: path,
    historySize: 20,
    presenceTtlMs: 80
  })
  try {
    const first = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'codex'
    })
    assert.match(first.name, /^Codex #1$/)
    await sleep(180)

    const second = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'codex'
    })
    assert.equal(second.name, 'Codex #1')
  } finally {
    server.close()
  }
})

test('heartbeat keeps registration alive before TTL expires', async () => {
  // The server reads its clock through the injected `now`, so the lease timeline below is exact
  // instead of two 70ms sleeps racing a 120ms TTL: under a loaded suite the second sleep alone could
  // overrun the lease and the test failed with the server behaving correctly (task bf316182).
  let clock = 0
  const path = socketPath()
  const server = await startChannelServer({
    socketPath: path,
    historySize: 20,
    presenceTtlMs: 120,
    now: () => clock
  })
  try {
    const first = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'claude'
    })
    assert.equal(first.name, 'Claude Code #1')
    assert.equal(Date.parse(first.expiresAt), 120)

    clock = 70
    const beat = await heartbeatChannelAgent(path, {
      registrationId: first.registrationId
    })
    assert.equal(beat.ok, true)
    assert.equal(Date.parse(beat.expiresAt!), 190, 'the heartbeat must extend the lease from its own time')

    // Past the original lease, inside the renewed one: the slot is still taken only if renewal worked.
    clock = 140
    const second = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'claude'
    })
    assert.equal(second.name, 'Claude Code #2')

    // Past the renewed lease as well, and with no further heartbeat, both registrations are gone.
    clock = 200
    const third = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'claude'
    })
    assert.equal(third.name, 'Claude Code #1')
  } finally {
    server.close()
  }
})

test('channel history is persisted and replayed after server restart', async () => {
  const path = socketPath()
  const historyDir = join(tmpdir(), `memorybridge-history-${randomUUID()}`)

  const firstServer = await startChannelServer({
    socketPath: path,
    historySize: 20,
    persistenceDir: historyDir
  })
  try {
    await sendChannelPost(path, {
      topic: 'coverage-90',
      sender: 'codex',
      message: 'persist me'
    })
    await sleep(50)
  } finally {
    await firstServer.close()
  }

  const secondServer = await startChannelServer({
    socketPath: path,
    historySize: 20,
    persistenceDir: historyDir
  })
  try {
    const replayed = await new Promise<string>((resolve, reject) => {
      let socketRef: ReturnType<typeof subscribeChannel> | null = null
      const timeout = setTimeout(() => {
        socketRef?.end()
        reject(new Error('Replay timeout'))
      }, 1000)
      const socket = subscribeChannel(
        path,
        { topic: 'coverage-90', replay: 1 },
        (message) => {
          clearTimeout(timeout)
          socket.end()
          resolve(message.message)
        }
      )
      socketRef = socket
    })
    assert.equal(replayed, 'persist me')
  } finally {
    await secondServer.close()
  }
})

test('channel-post resolves active runtime socket from recorded state', async () => {
  const path = socketPath()
  const dataDir = join(tmpdir(), `memorybridge-data-${randomUUID()}`)
  const server = await startChannelServer({ socketPath: path, historySize: 20 })
  try {
    recordActiveChannelSocket(dataDir, path, 'up')
    const selected = resolveChannelSocketPath({ dataDir, env: {} })
    assert.equal(selected.socketPath, path)
    assert.equal(selected.source, 'runtime-state')

    const delivered = new Promise<string>((resolve, reject) => {
      let socketRef: ReturnType<typeof subscribeChannel> | null = null
      const timeout = setTimeout(() => {
        socketRef?.end()
        reject(new Error('Delivery timeout'))
      }, 1000)
      const socket = subscribeChannel(
        selected,
        { topic: 'workspace/ws-a/lead' },
        (message) => {
          clearTimeout(timeout)
          socket.end()
          resolve(message.message)
        }
      )
      socketRef = socket
    })

    await sleep(25)
    await sendChannelPost(selected, {
      topic: 'workspace/ws-a/lead',
      sender: 'codex',
      message: 'active socket delivery'
    })
    assert.equal(await delivered, 'active socket delivery')
  } finally {
    server.close()
  }
})

test('channel server invokes onPost after durable post handling', async () => {
  const path = socketPath()
  const historyDir = join(tmpdir(), `memorybridge-history-${randomUUID()}`)
  const observed: string[] = []
  const server = await startChannelServer({
    socketPath: path,
    historySize: 20,
    persistenceDir: historyDir,
    onPost: (message) => {
      observed.push(`${message.topic}:${message.message}`)
    }
  })
  try {
    await sendChannelPost(path, {
      topic: 'workspace/ws-a/agent/agent-1',
      sender: 'codex',
      message: 'wake target'
    })
    await sleep(25)

    assert.deepEqual(observed, ['workspace/ws-a/agent/agent-1:wake target'])

    const replayed = await new Promise<string>((resolve, reject) => {
      let socketRef: ReturnType<typeof subscribeChannel> | null = null
      const timeout = setTimeout(() => {
        socketRef?.end()
        reject(new Error('Replay timeout'))
      }, 1000)
      const socket = subscribeChannel(
        path,
        { topic: 'workspace/ws-a/agent/agent-1', replay: 1 },
        (message) => {
          clearTimeout(timeout)
          socket.end()
          resolve(message.message)
        }
      )
      socketRef = socket
    })
    assert.equal(replayed, 'wake target')
  } finally {
    server.close()
  }
})

test('channel-post missing active socket reports actionable recovery details', async () => {
  const path = socketPath()
  const dataDir = join(tmpdir(), `memorybridge-data-${randomUUID()}`)
  recordActiveChannelSocket(dataDir, path, 'up')
  const selected = resolveChannelSocketPath({ dataDir, env: {} })

  await assert.rejects(
    () => sendChannelPost(selected, {
      topic: 'workspace/ws-a/lead',
      sender: 'codex',
      message: 'cannot deliver'
    }),
    (error: unknown) => {
      assert.ok(error instanceof ChannelSocketUnavailableError)
      assert.equal(error.socketPath, path)
      assert.equal(error.source, 'runtime-state')
      assert.match(error.message, /channel_post could not reach/)
      assert.match(error.message, /Selection source: runtime-state/)
      assert.match(error.message, /CODORQ_CHANNEL_SOCKET=/)
      assert.match(error.message, /--socket/)
      return true
    }
  )
})

test('channel server preserves socket path owned by a live active runtime pid', async () => {
  const path = socketPath()
  const dataDir = mkdtempSync(join(tmpdir(), 'memorybridge-active-state-'))
  const statePath = join(dataDir, 'active-channel-socket.json')
  writeFileSync(path, 'not a socket, but must not be unlinked while active owner is live')
  writeFileSync(statePath, `${JSON.stringify({
    socketPath: path,
    source: 'up',
    pid: process.ppid,
    updatedAt: new Date().toISOString()
  })}\n`)

  await assert.rejects(
    () => startChannelServer({ socketPath: path, activeStatePath: statePath }),
    (error: unknown) => {
      assert.equal((error as NodeJS.ErrnoException).code, 'EADDRINUSE')
      assert.match((error as Error).message, /active runtime pid/)
      return true
    }
  )
  assert.equal(existsSync(path), true, 'active runtime guard must not unlink a socket path owned by a live pid')
})

test('channel-tail missing active socket reports actionable recovery details and exits nonzero', () => {
  const path = socketPath()
  const dataDir = join(tmpdir(), `memorybridge-data-${randomUUID()}`)
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      join(process.cwd(), 'src', 'index.ts'),
      'channel-tail',
      '--topic',
      'workspace/ws-a/lead',
      '--socket',
      path,
      '--replay',
      '0'
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CODORQ_DIR: dataDir
      },
      encoding: 'utf-8'
    }
  )
  const output = `${result.stdout}\n${result.stderr}`
  assert.equal(result.status, 1)
  assert.match(output, /channel_post could not reach/)
  assert.match(output, new RegExp(escapeRegExp(path)))
  assert.match(output, /Selection source: explicit/)
  assert.match(output, /CODORQ_CHANNEL_SOCKET=/)
  assert.match(output, /--socket/)
})

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

test('channel-register counters are isolated by topic', async () => {
  const path = socketPath()
  const server = await startChannelServer({ socketPath: path, historySize: 20 })
  try {
    const a = await registerChannelAgent(path, {
      topic: 'coverage-90',
      agent: 'codex'
    })
    const b = await registerChannelAgent(path, {
      topic: 'release-1',
      agent: 'codex'
    })

    assert.equal(a.name, 'Codex #1')
    assert.equal(b.name, 'Codex #1')
  } finally {
    server.close()
  }
})

test('channel-unregister releases slot for the next registration', async () => {
  const path = socketPath()
  const server = await startChannelServer({ socketPath: path, historySize: 20 })
  try {
    const first = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'antigravity'
    })
    const second = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'antigravity'
    })
    const unregister = await unregisterChannelAgent(path, {
      registrationId: first.registrationId
    })
    const third = await registerChannelAgent(path, {
      topic: 'agents/presence',
      agent: 'antigravity'
    })

    assert.equal(second.name, 'Antigravity #2')
    assert.equal(unregister.ok, true)
    assert.equal(third.name, 'Antigravity #1')
  } finally {
    server.close()
  }
})

test('channel-server keeps a live socket path owned by an active server', async () => {
  const path = socketPath()
  const liveServer = await startChannelServer({ socketPath: path, historySize: 20 })
  try {
    await assert.rejects(
      async () => {
        await startChannelServer({ socketPath: path, historySize: 20 })
      },
      (error) => {
        const err = error as NodeJS.ErrnoException
        return err.code === 'EADDRINUSE'
      }
    )
    assert.equal(existsSync(path), true)
    await assert.doesNotReject(
      sendChannelPost(path, {
        topic: 'coverage-90',
        sender: 'codex',
        message: 'still live'
      })
    )
  } finally {
    liveServer.close()
  }
})

test('channel-server clears stale non-socket path before binding', async () => {
  const path = socketPath()
  writeFileSync(path, 'stale entry')

  const server = await startChannelServer({ socketPath: path, historySize: 20 })
  try {
    assert.equal(existsSync(path), true)
    await assert.doesNotReject(
      sendChannelPost(path, {
        topic: 'coverage-90',
        sender: 'codex',
        message: 'stale path recovered'
      })
    )
  } finally {
    server.close()
    await sleep(30)
    assert.equal(existsSync(path), false)
  }
})

// Fix coverage for task 9b09c79e review finding bc4e4f1a: sendChannelPost must never report success
// (or emit persisted:true to a caller) unless the server actually acknowledged the write. These
// pin the negative case the earlier tests only proved by source inspection: a connection accepted
// but closed before any post_ack, and a server that accepts the request but fails to persist it.

test('sendChannelPost rejects, and never resolves, when the socket closes before a post_ack arrives', async () => {
  const path = socketPath()
  // A bare TCP-style server that reads and discards the request, then closes the connection
  // without ever writing a post_ack -- exactly the "accepts the connection/input but closes before
  // persistence" case the finding asked for, independent of startChannelServer's own logic.
  const rawServer = createServer((socket) => {
    socket.on('data', () => {
      socket.end()
    })
  })
  await new Promise<void>((resolve) => rawServer.listen(path, resolve))
  try {
    await assert.rejects(
      () => sendChannelPost(path, { topic: 'coverage-bc4e4f1a', sender: 'test', message: 'should not be reported as persisted' }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /was not acknowledged before the connection closed/)
        return true
      }
    )
  } finally {
    rawServer.close()
  }
})

test('startChannelServer: a post that fails to persist gets ok:false, not a false post_ack', async () => {
  const path = socketPath()
  const historyDir = join(tmpdir(), `memorybridge-history-fail-${randomUUID()}`)
  const server = await startChannelServer({ socketPath: path, historySize: 20, persistenceDir: historyDir })
  try {
    // Corrupt today's persistence target *after* startup (so startChannelServer's own history
    // load, which runs first and would otherwise choke on a ".jsonl" that is actually a
    // directory, never sees it): persistChannelMessage's appendFileSync then throws EISDIR the
    // moment a post lands, exercising the server's real failure path rather than a mocked one.
    const todayFile = join(historyDir, `${new Date().toISOString().slice(0, 10)}.jsonl`)
    mkdirSync(todayFile, { recursive: true })
    await assert.rejects(
      () => sendChannelPost(path, { topic: 'coverage-bc4e4f1a-persist-fail', sender: 'test', message: 'persistence will fail' }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /rejected by the server|EISDIR/)
        return true
      }
    )
  } finally {
    server.close()
  }
})
