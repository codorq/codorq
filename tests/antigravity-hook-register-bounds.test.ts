import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBoundedAgentRegister } from '../scripts/lib/bounded-agent-register.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

test('runBoundedAgentRegister kills timed-out child by PID and leaves no orphan or lockfile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-hook-timeout-'))
  const lockPath = join(root, 'antigravity-sess-1.register.lock')
  let observedChildPid = 0
  try {
    const res = await runBoundedAgentRegister({
      execPath: process.execPath,
      args: ['-e', 'console.error("pid=" + process.pid); setInterval(() => {}, 1000)'],
      cwd: root,
      env: process.env,
      lockPath,
      sessionId: 'sess-1',
      timeoutMs: 250,
      killGraceMs: 100
    })

    assert.equal(res.skippedInFlight, false)
    assert.equal(res.timedOut, true)
    const match = /pid=(\d+)/.exec(res.stderr)
    assert.ok(match, `expected child pid in stderr, got: ${res.stderr}`)
    observedChildPid = Number(match[1])
    assert.equal(isPidAlive(observedChildPid), false, 'timed-out child must be killed, not orphaned')
    assert.equal(existsSync(lockPath), false, 'lockfile must be cleaned up after timeout')
  } finally {
    if (observedChildPid && isPidAlive(observedChildPid)) {
      try { process.kill(observedChildPid, 'SIGKILL') } catch { /* ignore */ }
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('runBoundedAgentRegister skips duplicate spawn while another register for the same session is running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-hook-singleflight-'))
  const lockPath = join(root, 'antigravity-sess-2.register.lock')
  mkdirSync(root, { recursive: true })
  try {
    const firstPromise = runBoundedAgentRegister({
      execPath: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("done"); process.exit(0) }, 600)'],
      cwd: root,
      env: process.env,
      lockPath,
      sessionId: 'sess-2',
      timeoutMs: 5_000
    })

    // Wait briefly for lockfile to record child PID
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(existsSync(lockPath), true)
    const lockData = JSON.parse(readFileSync(lockPath, 'utf-8'))

    const second = await runBoundedAgentRegister({
      execPath: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: root,
      env: process.env,
      lockPath,
      sessionId: 'sess-2',
      timeoutMs: 5_000
    })
    assert.equal(second.skippedInFlight, true)
    assert.equal(second.inFlightPid, lockData.pid)

    const first = await firstPromise
    assert.equal(first.skippedInFlight, false)
    assert.equal(first.status, 0)
    assert.equal(existsSync(lockPath), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI agent-register exits promptly without spinning when stderr pipe breaks (EPIPE)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-cli-epipe-'))
  try {
    const child = spawn(process.execPath, [
      '--import', 'tsx',
      join(repo, 'src/index.ts'),
      'agent-register',
      '--workspace', 'ws-missing',
      '--family', 'antigravity',
      '--roles', 'dev',
      '--session', 'sess-epipe',
      '--warm-start-from', 'antigravity-ws-missing-1'
    ], {
      cwd: repo,
      env: { ...process.env, NODE_ENV: 'test', CODORQ_DIR: root, CODORQ_DB_ENGINE: 'sqlite' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stderr.destroy()
    child.stdout.destroy()

    const exitResult = await new Promise<{ exited: boolean; code: number | null }>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve({ exited: false, code: null })
      }, 10_000)
      child.on('exit', (code) => {
        clearTimeout(timer)
        resolve({ exited: true, code })
      })
    })

    assert.equal(exitResult.exited, true, 'CLI must exit promptly on broken stderr pipe instead of spinning')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
