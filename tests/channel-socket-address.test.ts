import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { validateChannelSocketAddress, ChannelSocketAddressError } from '../src/channel/socket-address.js'
import {
  startChannelServer, sendChannelPost, subscribeChannel, registerChannelAgent,
  unregisterChannelAgent, heartbeatChannelAgent, topicHasSubscriber, readPersistedChannelMessages
} from '../src/channel/socket.js'

for (const [platform, max] of [['darwin', 103], ['linux', 107]] as const) {
  test(`${platform}: exact UTF-8 byte boundary and same-prefix overflow`, () => {
    const valid = '/tmp/' + 'x'.repeat(max - 5)
    assert.doesNotThrow(() => validateChannelSocketAddress(valid, platform))
    assert.throws(() => validateChannelSocketAddress(valid + 'x', platform), (error: unknown) => {
      assert.ok(error instanceof ChannelSocketAddressError)
      assert.equal(error.code, 'CODORQ_CHANNEL_SOCKET_ADDRESS_TOO_LONG')
      assert.equal(error.actualBytes, max + 1)
      assert.equal(error.maxBytes, max)
      assert.equal(error.socketPath, valid + 'x', 'the original endpoint is never shortened')
      return true
    })
    const unicode = '/tmp/' + 'é'.repeat(Math.floor((max - 5) / 2))
    assert.doesNotThrow(() => validateChannelSocketAddress(unicode, platform))
    assert.throws(() => validateChannelSocketAddress(unicode + 'é', platform), ChannelSocketAddressError)
    assert.throws(() => validateChannelSocketAddress(valid + 'channel.sock', platform), ChannelSocketAddressError)
    assert.throws(() => validateChannelSocketAddress(valid + 'missing.sock', platform), ChannelSocketAddressError)
  })
}

test('Windows addresses keep native named-pipe validation; other Unix uses an explicit conservative ceiling', () => {
  for (const pipe of [String.raw`\\.\pipe\codorq`, String.raw`\\?\pipe\codorq`]) {
    assert.doesNotThrow(() => validateChannelSocketAddress(pipe + 'long-'.repeat(100), 'win32'))
  }
  assert.doesNotThrow(() => validateChannelSocketAddress('/tmp/codorq.sock', 'freebsd'))
  assert.throws(() => validateChannelSocketAddress('/tmp/' + 'x'.repeat(99), 'freebsd'), ChannelSocketAddressError)
})

test('server refuses an oversized address before creating directories or history', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix filesystem socket contract; Windows native transport is not tested here')
  const root = mkdtempSync('/tmp/cdq-addr-')
  try {
    const dir = join(root, 'x'.repeat(120))
    const history = join(root, 'history')
    await assert.rejects(startChannelServer({ socketPath: join(dir, 'channel.sock'), persistenceDir: history }), ChannelSocketAddressError)
    assert.equal(existsSync(dir), false, 'validation precedes directory creation and stale endpoint cleanup')
    assert.equal(existsSync(history), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('all channel client entry points reject same-prefix overlong endpoints without persisting to the owned server', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix socket fixture; no native Windows acceptance claim')
  const root = mkdtempSync('/tmp/cdq-addr-')
  const max = process.platform === 'linux' ? 107 : 103
  const socketPath = join(root, 's'.repeat(max - Buffer.byteLength(root) - 1))
  const history = join(root, 'history')
  const server = await startChannelServer({ socketPath, persistenceDir: history })
  const topic = 'workspace/socket-address/agent/owner'
  try {
    await sendChannelPost(socketPath, { topic, message: 'valid-boundary-control' })
    for (const suffix of ['channel.sock', 'missing.sock']) {
      const long = socketPath + suffix
      await assert.rejects(sendChannelPost(long, { topic, message: 'must-not-persist' }), ChannelSocketAddressError)
      await assert.rejects(sendChannelPost({ socketPath: long, source: 'explicit' }, { topic, message: 'must-not-persist' }), ChannelSocketAddressError)
      await assert.rejects(registerChannelAgent(long, { topic, agent: 'owner' }), ChannelSocketAddressError)
      await assert.rejects(unregisterChannelAgent(long, { registrationId: 'unused' }), ChannelSocketAddressError)
      await assert.rejects(heartbeatChannelAgent(long, { registrationId: 'unused' }), ChannelSocketAddressError)
      await assert.rejects(topicHasSubscriber(long, { topic }), ChannelSocketAddressError)
      assert.throws(() => subscribeChannel(long, { topic }, () => assert.fail('no subscription callback')), ChannelSocketAddressError)
    }
    const page = readPersistedChannelMessages(history, { workspaceId: 'socket-address', topic })
    assert.deepEqual(page.messages.map((entry) => entry.message), ['valid-boundary-control'])
  } finally {
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
