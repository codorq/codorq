import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'

const root = process.cwd()
const precompactHook = join(root, 'scripts', 'hooks', 'claude-precompact.sh')

test('claude-precompact hook completes without blocking on stdin', async () => {
  // Spawn the hook and keep its stdin open. Before the < /dev/null fix it would block forever.
  const child = spawn('bash', [precompactHook], {
    cwd: root,
    stdio: ['pipe', 'ignore', 'ignore']
  })

  // We intentionally do NOT call child.stdin.end(): exiting while stdin is still open is the
  // property under test. A wall-clock budget used to stand in for it, but that measured machine
  // load rather than behaviour - the hook exited correctly in 5438 ms under a full parallel suite
  // and failed a 4000 ms bound. The timeout below still catches a genuine block; it just no longer
  // fails a hook that was merely descheduled.
  const BLOCKED_AFTER_MS = 30_000
  let timer: NodeJS.Timeout | undefined
  const blocked = new Promise<'blocked'>((resolve) => {
    timer = setTimeout(() => resolve('blocked'), BLOCKED_AFTER_MS)
  })

  try {
    const outcome = await Promise.race([once(child, 'exit'), blocked])
    assert.notEqual(outcome, 'blocked', `hook still had not exited after ${BLOCKED_AFTER_MS}ms with stdin open`)
    const [code] = outcome as [number | null, NodeJS.Signals | null]
    assert.equal(code, 0, 'Script should exit successfully')
  } finally {
    if (timer) clearTimeout(timer)
    // Cleanup in case it somehow survived.
    child.kill()
  }
})
