import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { readStdinBounded } from '../scripts/lib/read-stdin-bounded.mjs'

/**
 * Task 857d99a3 AC5: the session-channel-presence hook read stdin until EOF, so a
 * launcher that holds the pipe open without writing left the hook process hanging
 * forever -- five such processes, 1-2 days old, had accumulated under one long-lived
 * antigravity CLI, never reaching agent registration or heartbeat spawn. The bounded
 * read returns whatever arrived once the timeout fires, so the hook always proceeds
 * (its empty-payload fallback path is long-established behavior).
 */

test('returns the full payload when the stream ends normally', async () => {
  const stream = new PassThrough()
  const pending = readStdinBounded(stream, 5_000)
  stream.end(JSON.stringify({ sessionId: 'abc' }))
  assert.equal(await pending, '{"sessionId":"abc"}')
})

test('resolves with collected bytes when the stream never ends (the zombie shape)', async () => {
  const stream = new PassThrough()
  const startedAt = Date.now()
  const pending = readStdinBounded(stream, 200)
  stream.write('{"partial":')
  // No end() and no further writes: exactly the held-open hook pipe.
  const text = await pending
  const elapsed = Date.now() - startedAt
  assert.equal(text, '{"partial":')
  assert.ok(elapsed < 5_000, `bounded read must not hang (took ${elapsed}ms)`)
})

test('resolves empty when nothing is ever written (held-open pipe with no payload)', async () => {
  const stream = new PassThrough()
  const text = await readStdinBounded(stream, 200)
  assert.equal(text, '')
})

test('negative control: the previous unbounded read shape never settles on a held-open stream', async () => {
  const stream = new PassThrough()
  stream.write('{"partial":')
  // This is verbatim what session-channel-presence.mjs's readStdin() did before the fix.
  const unbounded = (async () => {
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    }
    return 'eof'
  })()
  const sentinel = new Promise((resolve) => setTimeout(() => resolve('still-pending'), 400))
  assert.equal(
    await Promise.race([unbounded, sentinel]),
    'still-pending',
    'the unbounded read must be shown to hang, or the bounded read fixes nothing'
  )
  stream.destroy()
  await unbounded.catch(() => {})
})

test('short-circuits to empty on a TTY stdin', async () => {
  const stream = new PassThrough() as PassThrough & { isTTY?: boolean }
  stream.isTTY = true
  assert.equal(await readStdinBounded(stream, 200), '')
})
