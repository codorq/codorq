#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  buildBoundedGenericWakePrompt,
  buildOpenCodeAdapterState,
  createOpenCodePromptQueue,
  createOpenCodeSession,
  parseOpenCodeAdapterArgs,
  readOpenCodeAdapterState,
  resolveOpenCodeStatePath,
  runOpenCodePrompt,
  startOpenCodeServer,
  updateCodorqAdapterStatus,
  writeOpenCodeAdapterState
} from './lib/opencode-terminal-adapter.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const defaultPresenceScript = join(__dirname, 'session-channel-presence.mjs')

const options = parseOpenCodeAdapterArgs(process.argv.slice(2))
const sessionPresenceScript = options.presenceScript || defaultPresenceScript
// Env-only seam for tests (no launch command sets it): the real entry would consult the ambient
// database, exactly the reason --presence-script exists for the registration side.
const runtimeEntry = options.runtimeEntry || join(__dirname, '..', 'dist', 'index.js')
const env = { ...process.env }
const statePath = resolveOpenCodeStatePath(options)
let server
let activeRun
let closing = false
let adapterState
let presenceReported = false
let cancelledByUser = false
let quitConfirmDeadline = 0
const QUIT_CONFIRM_WINDOW_MS = 2000

// Every other family's `session-start`/`session-end` hook runs in the CLI's own long-lived
// process, so its `$PPID` durably identifies the pane's occupant to session-channel-presence.mjs
// (see scripts/hooks/*-session-start.sh). OpenCode has no such hook: this wrapper is the one
// durable, pane-owning process, while each turn attaches through a short-lived `opencode run`
// child that exits when the turn does. Reporting this wrapper's own pid as the watch-pid gives
// the liveness reaper (boundSessionProcessIsProvenDead, agent-liveness-reaper.ts) a live claim
// that survives every turn boundary, instead of the reaper seeing only the just-exited child's
// pid and expiring the identity before the next line arrives (task 5c88dc64).
function reportAdapterPresence(mode) {
  if (!options.enablePresenceClaim) return
  if (!existsSync(sessionPresenceScript)) return
  if (mode === 'start' && presenceReported) return
  if (mode === 'start') presenceReported = true
  const args = [sessionPresenceScript, '--agent', 'opencode', '--mode', mode]
  if (mode === 'start') args.push('--watch-pid', String(process.pid))
  const payload = {
    source: mode === 'start' ? 'startup' : 'shutdown',
    sessionId: options.codorqSessionId,
    workspaceId: options.workspaceId,
    projectPath: options.cwd,
    model: options.model,
    pid: mode === 'start' ? process.pid : undefined
  }
  const presenceEnv = {
    ...env,
    CODORQ_AGENT_ID: options.codorqAgentId || env.CODORQ_AGENT_ID,
    CODORQ_SESSION_ID: options.codorqSessionId || env.CODORQ_SESSION_ID,
    CODORQ_WORKSPACE_ID: options.workspaceId || env.CODORQ_WORKSPACE_ID,
    CODORQ_AGENT_REGISTER_METADATA: JSON.stringify({ openCodeTerminalMode: 'linear' })
  }
  try {
    spawnSync(process.execPath, args, {
      cwd: join(__dirname, '..'),
      env: presenceEnv,
      input: JSON.stringify(payload),
      encoding: 'utf-8'
    })
  } catch (error) {
    process.stderr.write(`[codorq] Adapter presence report (${mode}) failed: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

// A manual explicit-linear launch has no pre-supplied Codorq agent id: the identity is minted by
// the presence report above. Resolve it from the pane afterwards so status publishes (and with
// them the durable linear-mode marker) are not skipped for that identity (finding 4219c9c8).
function resolveAdapterAgentIdFromPane() {
  if (options.codorqAgentId) return
  const tmuxPane = env.TMUX_PANE
  if (!tmuxPane || !existsSync(runtimeEntry)) return
  try {
    const result = spawnSync(process.execPath, [
      runtimeEntry, 'pane-agent-resolve',
      '--workspace', options.workspaceId,
      '--family', 'opencode',
      '--tmux-pane', tmuxPane
    ], { cwd: join(__dirname, '..'), env, encoding: 'utf-8' })
    if ((result.status ?? 1) !== 0) return
    const parsed = JSON.parse(String(result.stdout || '').trim())
    if (parsed?.ok && typeof parsed.agentId === 'string' && parsed.agentId.trim()) {
      options.codorqAgentId = parsed.agentId.trim()
    }
  } catch {
    // Best-effort: without an id the status handoff stays skipped, exactly as before.
  }
}

const stop = signal => {
  if (closing) return
  closing = true
  reportAdapterPresence('end')
  if (activeRun && activeRun.exitCode === null) activeRun.kill(signal)
  if (server?.child && server.child.exitCode === null) {
    try { server.child.stdin?.end() } catch {}
    server.child.kill(signal)
  }
}

const handleSignal = (signal, exitCode) => {
  stop(signal)
  process.exitCode = exitCode
  process.stdin.destroy()
}

// Ctrl+C used to be forwarded straight to handleSignal, which killed the server child and let the
// process exit -- since this wrapper IS the pane's root process, that took the whole tmux pane down
// on the operator's first interrupt, active turn or not (finding ec4a4559). A SIGINT while a turn is
// running now cancels only that turn's `opencode run` child; the server, session and pane all survive.
// A SIGINT while idle no longer exits on its own either -- it takes a second SIGINT (or an explicit
// exit/quit line) within QUIT_CONFIRM_WINDOW_MS to actually close the pane, so an accidental Ctrl+C at
// the prompt cannot silently destroy a live session.
const handleSigint = () => {
  if (closing) return
  if (activeRun && activeRun.exitCode === null) {
    cancelledByUser = true
    activeRun.kill('SIGINT')
    process.stdout.write('[codorq] Ctrl+C: cancelling the active OpenCode turn; session and pane remain available.\n')
    return
  }
  const now = Date.now()
  if (quitConfirmDeadline && now < quitConfirmDeadline) {
    process.stdout.write('[codorq] Ctrl+C confirmed; closing this OpenCode adapter session.\n')
    handleSignal('SIGINT', 130)
    return
  }
  quitConfirmDeadline = now + QUIT_CONFIRM_WINDOW_MS
  process.stdout.write(
    `[codorq] Ctrl+C again within ${QUIT_CONFIRM_WINDOW_MS}ms (or type exit/quit) to close this OpenCode adapter session; the pane stays open otherwise.\n`
  )
}

process.on('SIGINT', handleSigint)
process.once('SIGTERM', () => handleSignal('SIGTERM', 143))
process.once('SIGHUP', () => handleSignal('SIGHUP', 129))
process.once('exit', () => stop('SIGTERM'))

try {
  server = await startOpenCodeServer({
    opencodeBin: options.opencodeBin,
    cwd: options.cwd,
    env,
    stdout: process.stdout,
    stderr: process.stderr
  })

  const previous = readOpenCodeAdapterState(statePath, options)
  const openCodeSessionId = options.openCodeSessionId || previous?.openCodeSessionId || await createOpenCodeSession({
    serverUrl: server.serverUrl,
    env,
    fetchImpl: fetch,
    title: `Codorq ${options.workspaceId} / ${options.adapterKey}`
  })

  adapterState = buildOpenCodeAdapterState({
    ...options,
    openCodeSessionId,
    transportStatus: 'ready',
    transportReason: 'OpenCode adapter is ready for prompts.',
    coalescedWakeCount: previous?.coalescedWakeCount || 0,
    lastFailure: previous?.lastFailure
  })
  writeOpenCodeAdapterState(statePath, adapterState)
  reportAdapterPresence('start')
  resolveAdapterAgentIdFromPane()

  process.stdout.write(
    `[codorq] OpenCode linear adapter ready (${openCodeSessionId}); each line continues this session with a ${options.turnTimeoutMs}ms deadline. Context telemetry: unmanaged.\n`
  )

  let runtimeStatusDegraded = previous?.transportStatus === 'timed_out' || previous?.transportStatus === 'failed'
  const persistStatus = update => {
    adapterState = buildOpenCodeAdapterState({
      ...options,
      openCodeSessionId,
      ...adapterState,
      ...update
    })
    writeOpenCodeAdapterState(statePath, adapterState)
  }
  const publishRuntimeStatus = async (transportStatus, activityState, reason) => {
    const result = await updateCodorqAdapterStatus({
      codorqAgentId: options.codorqAgentId,
      statusUrl: options.statusUrl,
      timeoutMs: options.statusTimeoutMs,
      fetchImpl: fetch,
      transportStatus,
      activityState,
      reason,
      openCodeSessionId,
      statePath
    })
    if (!result.ok && !result.skipped) {
      process.stderr.write(`[codorq] Adapter status handoff failed (${result.error || result.status || 'unknown'}); local state remains available at ${statePath}.\n`)
    }
  }

  await publishRuntimeStatus(
    'ready',
    'idle',
    runtimeStatusDegraded
      ? 'OpenCode adapter restarted with its prior session and is ready.'
      : 'OpenCode adapter started and is ready.'
  )
  runtimeStatusDegraded = false

  const queue = createOpenCodePromptQueue()
  let processing = false
  let inputClosed = false
  let completionSettled = false
  let resolveCompletion
  let rejectCompletion
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve
    rejectCompletion = reject
  })

  const settleIfFinished = () => {
    if (completionSettled || !inputClosed || processing || queue.size > 0) return
    completionSettled = true
    resolveCompletion()
  }

  const processQueuedPrompts = async () => {
    if (processing || closing) return
    processing = true
    try {
      while (!closing) {
        const queued = queue.shift()
        if (!queued) break
        const startedAt = new Date().toISOString()
        persistStatus({
          transportStatus: 'active',
          transportReason: queued.kind === 'generic_wake'
            ? 'OpenCode is processing a generic runtime wake.'
            : 'OpenCode is processing a specific operator or task instruction.',
          activePromptKind: queued.kind,
          queuedPromptCount: queue.size,
          coalescedWakeCount: queue.coalescedWakeCount,
          lastTurn: { outcome: 'active', startedAt, timeoutMs: options.turnTimeoutMs }
        })

        let result
        let failure
        try {
          result = await runOpenCodePrompt({
            opencodeBin: options.opencodeBin,
            serverUrl: server.serverUrl,
            openCodeSessionId,
            cwd: options.cwd,
            model: options.model,
            prompt: queued.kind === 'generic_wake' ? buildBoundedGenericWakePrompt() : queued.prompt,
            env,
            timeoutMs: options.turnTimeoutMs,
            killGraceMs: options.killGraceMs,
            onSpawn: child => { activeRun = child }
          })
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error)
        } finally {
          activeRun = undefined
          queue.completeActive()
        }

        if (closing) break

        const finishedAt = new Date().toISOString()
        if (result?.timedOut) {
          const reason = `OpenCode prompt timed out after ${result.timeoutMs}ms; child terminated with ${result.signal || (result.forceKillSent ? 'SIGKILL' : 'SIGTERM')}; session remains available.`
          const lastFailure = {
            outcome: 'timed_out',
            startedAt,
            finishedAt,
            timeoutMs: result.timeoutMs,
            signal: result.signal,
            forceKillSent: result.forceKillSent
          }
          persistStatus({
            transportStatus: 'timed_out',
            transportReason: reason,
            activePromptKind: undefined,
            queuedPromptCount: queue.size,
            coalescedWakeCount: queue.coalescedWakeCount,
            lastTurn: lastFailure,
            lastFailure
          })
          process.stderr.write(`[codorq] ${reason}\n`)
          await publishRuntimeStatus('timed_out', 'blocked', reason)
          runtimeStatusDegraded = true
          continue
        }

        if (cancelledByUser && !failure) {
          cancelledByUser = false
          const reason = 'OpenCode turn cancelled by Ctrl+C; adapter is ready for the next prompt.'
          persistStatus({
            transportStatus: 'ready',
            transportReason: reason,
            activePromptKind: undefined,
            queuedPromptCount: queue.size,
            coalescedWakeCount: queue.coalescedWakeCount,
            lastTurn: { outcome: 'cancelled', startedAt, finishedAt, signal: result?.signal }
          })
          process.stdout.write(`[codorq] ${reason}\n`)
          if (runtimeStatusDegraded) {
            await publishRuntimeStatus('ready', 'idle', 'OpenCode adapter recovered in the existing session and is ready.')
            runtimeStatusDegraded = false
          }
          continue
        }

        if (failure || result?.exitCode !== 0) {
          const outcome = failure || result?.exitCode || result?.signal || 'unknown'
          const reason = `OpenCode prompt failed (${outcome}); session remains available.`
          const lastFailure = {
            outcome: 'failed',
            startedAt,
            finishedAt,
            exitCode: result?.exitCode,
            signal: result?.signal,
            error: failure
          }
          persistStatus({
            transportStatus: 'failed',
            transportReason: reason,
            activePromptKind: undefined,
            queuedPromptCount: queue.size,
            coalescedWakeCount: queue.coalescedWakeCount,
            lastTurn: lastFailure,
            lastFailure
          })
          process.stderr.write(`[codorq] ${reason}\n`)
          await publishRuntimeStatus('failed', 'blocked', reason)
          runtimeStatusDegraded = true
          continue
        }

        const reason = 'OpenCode prompt completed; adapter is ready for the next prompt.'
        persistStatus({
          transportStatus: 'ready',
          transportReason: reason,
          activePromptKind: undefined,
          queuedPromptCount: queue.size,
          coalescedWakeCount: queue.coalescedWakeCount,
          lastTurn: {
            outcome: 'completed',
            startedAt,
            finishedAt,
            exitCode: result.exitCode
          }
        })
        if (runtimeStatusDegraded) {
          await publishRuntimeStatus('ready', 'idle', 'OpenCode adapter recovered in the existing session and is ready.')
          runtimeStatusDegraded = false
        }
      }
    } finally {
      processing = false
      settleIfFinished()
    }
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
  lines.on('line', line => {
    const prompt = line.trim()
    if (!prompt || closing) return
    if (/^(exit|quit)$/i.test(prompt)) {
      process.stdout.write('[codorq] Exit command received; closing this OpenCode adapter session.\n')
      handleSignal('SIGTERM', 0)
      // Destroying stdin does not reliably re-emit a 'close' the readline interface reacts to
      // when the write side already ended in the same tick (as when a caller does
      // `stdin.end('exit\n')`) -- settle directly instead of waiting on that race.
      inputClosed = true
      settleIfFinished()
      return
    }
    const queued = queue.enqueue(prompt)
    persistStatus({
      queuedPromptCount: queue.size,
      coalescedWakeCount: queue.coalescedWakeCount
    })
    if (queued.coalesced && queued.coalescedWakeCount === 1) {
      process.stdout.write('[codorq] Coalescing duplicate generic wakes while the current OpenCode turn is active.\n')
    }
    processQueuedPrompts().catch(error => {
      if (completionSettled) return
      completionSettled = true
      rejectCompletion(error)
    })
  })
  lines.once('close', () => {
    inputClosed = true
    settleIfFinished()
  })
  await completion
} catch (error) {
  process.stderr.write(`[codorq] OpenCode adapter failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  stop('SIGTERM')
}
