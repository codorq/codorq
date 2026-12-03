/**
 * Read a hook payload from a stdin-like stream, bounded by a timeout.
 *
 * The session-channel-presence hook used to iterate stdin until EOF. When the
 * launching CLI holds the pipe's write end open without ever writing or closing
 * it, that read never completes and the hook process hangs forever before
 * registering anything — five such processes, one to two days old, were found
 * accumulated under one long-lived antigravity CLI (task 857d99a3 AC5). A hook
 * payload, when there is one, arrives immediately at spawn time, so a bounded
 * read loses nothing: on timeout the collected bytes (usually none) are returned
 * and the caller proceeds down its documented empty-payload fallback path.
 */
export async function readStdinBounded(stream, timeoutMs = 3000) {
  if (stream.isTTY) return ''
  const chunks = []
  let timer = null
  const timeout = new Promise((resolve) => {
    // Deliberately not unref'd: the timer must be able to fire even when the held-open
    // stream contributes no libuv handle of its own; it is cleared as soon as the read
    // completes, so it never delays a normal exit.
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  const read = (async () => {
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    }
    return 'eof'
  })()
  const outcome = await Promise.race([read, timeout])
  if (timer) clearTimeout(timer)
  if (outcome === 'timeout' && typeof stream.destroy === 'function') {
    // Stop the pending iteration so the process can exit; swallow the destroy error.
    read.catch(() => {})
    stream.destroy()
  }
  return Buffer.concat(chunks).toString('utf-8').trim()
}
