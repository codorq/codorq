#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { probeProviderProcess } from './lib/provider-process.mjs'
import { clearDaemonLiveness, writeDaemonLiveness } from './lib/daemon-liveness.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = join(__dirname, '..')
const distEntry = join(rootDir, 'dist', 'index.js')

const args = process.argv.slice(2)
let registrationId = readFlag(args, '--registration-id')
const sessionId = readFlag(args, '--session-id')
const agentId = readFlag(args, '--agent-id')
const expectedSessionId = readFlag(args, '--expected-session') || sessionId
const nativeSessionId = readFlag(args, '--native-session-id') || sessionId
const psBin = process.env.CODORQ_SESSION_PRESENCE_PS || 'ps'
const agentFamily = readFlag(args, '--agent-family')
  || (agentId && agentId.includes('-') ? agentId.split('-')[0] : null)
const presenceTopic = readFlag(args, '--topic') || 'agents/presence'
const socket = readFlag(args, '--socket') || process.env.CODORQ_CHANNEL_SOCKET || ''
const intervalMsRaw = Number(readFlag(args, '--interval-ms') || '30000')
const watchPid = parsePid(readFlag(args, '--watch-pid'))
// Ownership evidence the reaper can read without ps (finding eaa8df88). Refreshed on every tick,
// so a stale file is not mistaken for a live daemon, and removed on a clean exit.
const livenessPath = readFlag(args, '--liveness-path')
const intervalMs = Number.isFinite(intervalMsRaw) && intervalMsRaw >= 100
  ? Math.floor(intervalMsRaw)
  : 30_000
const spawnTimeoutRaw = Number(process.env.CODORQ_PRESENCE_SPAWN_TIMEOUT_MS || '15000')
const spawnTimeoutMs = Number.isFinite(spawnTimeoutRaw) && spawnTimeoutRaw >= 100
  ? Math.floor(spawnTimeoutRaw)
  : 15_000
// The dead-man logic is keyed on the ABSENCE of a positively acknowledged tick
// within this many intervals, not on a write throwing and not on socket presence
// (finding 37e1b6ef): a tick is acknowledged only when the beat answers ok AND the
// durable session-touch reports it actually landed. Three consecutive
// unacknowledged ticks trigger a channel re-register and reset the count.
const UNACKNOWLEDGED_TICKS_BEFORE_RECOVERY = 3
let consecutiveUnacknowledged = 0

if (!registrationId) process.exit(0)
// A daemon without a watch-pid has no dead-man switch: nothing will ever reap it,
// which is exactly the leak class of finding 1b544e26 (a --watch-pid 0 daemon
// outlived its test run by hours). The hook no longer spawns one; a legacy or
// hand-rolled invocation without a live target refuses to start.
if (!watchPid) process.exit(0)

let stopped = false

writeDaemonLiveness(livenessPath, { pid: process.pid, role: 'heartbeat', registrationId })

process.on('SIGINT', handleStop)
process.on('SIGTERM', handleStop)
process.on('SIGHUP', handleStop)

const timer = setInterval(() => {
  if (stopped) return
  if (watchPid && !isPidAlive(watchPid)) {
    unregister('process-lost')
    return
  }
  const provenance = probeProviderProcess(watchPid, { family: agentFamily || '', nativeSessionId }, { spawnSync, psBin })
  if (provenance.status === 'mismatch') {
    // Recycled PID / changed provider is not a dead process. Stop our own helper without
    // unregistering or signalling the unrelated client or rewriting its durable identity.
    stopNow()
    return
  }
  if (provenance.status !== 'verified') return // unknown is not authority to renew or evidence of death
  // Refreshed before the beat, not after: a beat can block on a spawn for as long as the spawn
  // timeout, and the freshness window must measure this daemon still looping rather than the
  // runtime still answering.
  writeDaemonLiveness(livenessPath, { pid: process.pid, role: 'heartbeat', registrationId })

  const beat = spawnSync(
    process.execPath,
    withOptionalSocket([
      distEntry,
      'channel-heartbeat',
      '--id',
      registrationId
    ], socket),
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8',
      timeout: spawnTimeoutMs
    }
  )

  let touchAcknowledged = true
  if (sessionId) {
    const touch = spawnSync(
      process.execPath,
      [
        distEntry,
        'session-touch',
        '--id',
        sessionId
      ],
      {
        cwd: rootDir,
        env: process.env,
        encoding: 'utf-8',
        timeout: spawnTimeoutMs
      }
    )
    // `touched: false` means the guarded durable write matched zero rows; a crash or
    // timeout means nobody knows. Only an explicit success counts as acknowledged --
    // an older dist without the `touched` field reports ok and stays acknowledged.
    const touchParsed = parseMaybeJson((touch.stdout || '').trim())
    touchAcknowledged = (touch.status ?? 1) === 0 && touchParsed?.touched !== false
  }

  const beatOk = (beat.status ?? 1) === 0 && parseMaybeJson((beat.stdout || '').trim())?.result?.ok === true
  if (!beatOk) {
    stopOnFailedBeat()
    return
  }
  if (!touchAcknowledged) {
    consecutiveUnacknowledged += 1
    if (consecutiveUnacknowledged >= UNACKNOWLEDGED_TICKS_BEFORE_RECOVERY) {
      consecutiveUnacknowledged = 0
      reregisterChannelPresence()
    }
    return
  }
  consecutiveUnacknowledged = 0
}, intervalMs)

// The interval must keep this daemon's own event loop alive: with an unref'd
// timer the process exits ~30ms after spawn, so no beat, no session-touch, and
// no watch-pid dead-man switch ever ran. The parent already detaches and
// unrefs the child on its side, so holding our loop does not block the hook.

function handleStop() {
  // Stopping a helper (rebind, hook cleanup, runtime maintenance) is not agent intent.
  stopNow()
}

// A failed beat used to stop the heartbeat silently, leaving a possibly dead pane
// wakeable forever -- and, worse, taking the durable session-touch down with it:
// channel registrations are in-memory on the socket server, so every runtime
// restart made the next beat fail and permanently killed the heartbeat of every
// idle agent, whose row then aged out of the roster within one TTL (task
// b4b34f36). While the watched agent process is alive this daemon therefore
// never exits on a failed beat: it re-registers the channel presence (adopting
// the fresh registration id) and keeps ticking even if that re-register fails,
// because the session-touch half is what feeds roster liveness. Only a daemon
// with no watch-pid still stops on failure -- without a dead-man switch an
// orphan must not loop forever.
function stopOnFailedBeat() {
  if (stopped) return
  if (watchPid && !isPidAlive(watchPid)) {
    unregister('process-lost')
    return
  }
  if (!watchPid) {
    stopNow()
    return
  }
  reregisterChannelPresence()
}

function reregisterChannelPresence() {
  if (!agentFamily) return
  const result = spawnSync(
    process.execPath,
    withOptionalSocket([
      distEntry,
      'channel-register',
      '--agent',
      agentFamily,
      '--topic',
      presenceTopic,
      ...(sessionId ? ['--session', sessionId] : [])
    ], socket),
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8',
      timeout: spawnTimeoutMs
    }
  )
  if ((result.status ?? 1) !== 0) return
  const parsed = parseMaybeJson((result.stdout || '').trim())
  const freshId = parsed?.registration?.registrationId
  if (typeof freshId === 'string' && freshId.trim()) {
    registrationId = freshId.trim()
  }
}

function unregister(reason) {
  if (stopped) return
  stopped = true
  clearInterval(timer)
  clearDaemonLiveness(livenessPath)
  if (reason === 'process-lost') {
    if (agentId) {
      spawnSync(
        process.execPath,
        [
          distEntry,
          'agent-unregister',
          '--id',
          agentId,
          '--reason',
          reason,
          ...(expectedSessionId ? ['--expected-session', expectedSessionId] : [])
        ],
        {
          cwd: rootDir,
          env: process.env,
          stdio: 'ignore', timeout: spawnTimeoutMs
        }
      )
    } else if (sessionId) {
      spawnSync(
        process.execPath,
        [
          distEntry,
          'agent-unregister',
          '--session',
          sessionId, '--reason', reason
        ],
        {
          cwd: rootDir,
          env: process.env,
          stdio: 'ignore', timeout: spawnTimeoutMs
        }
      )
    }

    spawnSync(
      process.execPath,
      withOptionalSocket([
        distEntry,
        'channel-unregister',
        '--id',
        registrationId
      ], socket),
      {
        cwd: rootDir,
        env: process.env,
        encoding: 'utf-8'
      }
    )
  }
  process.exit(0)
}

function stopNow() {
  if (stopped) return
  stopped = true
  clearInterval(timer)
  // A clean exit takes its own evidence with it, so the next reaper sees no record rather than a
  // record for a pid the OS is free to hand to someone else.
  clearDaemonLiveness(livenessPath)
  process.exit(0)
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Only ESRCH proves absence; inaccessible/unknown probes cannot establish an end.
    return error?.code !== 'ESRCH'
  }
}

function parseMaybeJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

function withOptionalSocket(argv, socketPath) {
  const selected = typeof socketPath === 'string' ? socketPath.trim() : ''
  return selected ? [...argv, '--socket', selected] : argv
}

function parsePid(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 1) return null
  return Math.floor(value)
}
