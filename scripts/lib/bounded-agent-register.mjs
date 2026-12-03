import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function readLock(lockPath) {
  try {
    return JSON.parse(readFileSync(lockPath, 'utf-8'))
  } catch {
    return null
  }
}

function killPidBounded(pid, graceMs) {
  if (!isPidAlive(pid)) return
  try { process.kill(pid, 'SIGTERM') } catch { return }
  const timer = setTimeout(() => {
    if (isPidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
    }
  }, graceMs)
  timer.unref()
}

export async function runBoundedAgentRegister({
  execPath = process.execPath,
  args,
  cwd,
  env,
  lockPath,
  sessionId,
  timeoutMs = 15_000,
  killGraceMs = 500
}) {
  if (lockPath) {
    mkdirSync(dirname(lockPath), { recursive: true })
    const existing = readLock(lockPath)
    if (existing && isPidAlive(Number(existing.pid))) {
      return {
        skippedInFlight: true,
        timedOut: false,
        status: null,
        signal: null,
        stdout: '',
        stderr: '',
        inFlightPid: Number(existing.pid)
      }
    }
    try { rmSync(lockPath, { force: true }) } catch { /* ignore */ }
    try {
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, sessionId, startedAt: new Date().toISOString() }),
        { flag: 'wx' }
      )
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const raced = readLock(lockPath)
        if (raced && isPidAlive(Number(raced.pid))) {
          return {
            skippedInFlight: true,
            timedOut: false,
            status: null,
            signal: null,
            stdout: '',
            stderr: '',
            inFlightPid: Number(raced.pid)
          }
        }
      }
    }
  }

  let childPid = null
  const removeLock = () => {
    if (!lockPath) return
    const current = readLock(lockPath)
    if (!current || Number(current.pid) === process.pid || (childPid && Number(current.pid) === childPid)) {
      try { rmSync(lockPath, { force: true }) } catch { /* ignore */ }
    }
  }

  return new Promise((resolve) => {
    const child = spawn(execPath, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    childPid = child.pid ?? null
    if (lockPath && childPid) {
      try {
        writeFileSync(lockPath, JSON.stringify({ pid: childPid, sessionId, startedAt: new Date().toISOString() }))
      } catch { /* ignore */ }
    }

    const stdoutChunks = []
    const stderrChunks = []
    child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk))

    let settled = false
    let timedOut = false
    let killTimer = null

    const cleanupSignals = () => {
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.off(sig, onParentSignal)
      }
    }

    const finish = (status, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      cleanupSignals()
      removeLock()
      resolve({
        skippedInFlight: false,
        timedOut,
        status,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: Buffer.concat(stderrChunks).toString('utf-8')
      })
    }

    const terminateChild = () => {
      if (!childPid) return
      killPidBounded(childPid, killGraceMs)
    }

    const onParentSignal = (sig) => {
      terminateChild()
      finish(null, sig)
      process.exit(1)
    }
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, onParentSignal)
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      terminateChild()
      killTimer = setTimeout(() => {
        finish(null, 'SIGKILL')
      }, killGraceMs + 100)
      killTimer.unref()
    }, timeoutMs)
    timeoutTimer.unref()

    child.on('error', (error) => {
      stderrChunks.push(Buffer.from(String(error?.message || error)))
      finish(1, null)
    })
    child.on('exit', (code, signal) => {
      finish(code, signal)
    })
  })
}
