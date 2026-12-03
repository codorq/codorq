#!/usr/bin/env node
// Pillar 2 (Slice 4) context measurement: fired from the post-response hook, the
// moment context grows. Reads the hook payload from stdin, derives the transcript
// path + model, and hands them to the `measure-context` CLI command which samples
// per-agent context usage and heartbeats it onto the binding row.
//
// Measurement-only: this MUST never disrupt the agent. Every failure is swallowed
// and the process exits 0. Codex resolves a live pane-bound identity and records
// missing source/identity outcomes; other families keep their hook identity flow.
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyCliStderr, resolveHookIdentity, writeCaptureLog } from './lib/capture-hook.mjs'
import { findCodexRolloutPath } from './lib/codex-model.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const distEntry = join(__dirname, '..', 'dist', 'index.js')

function readFlag(argv, name) {
  const idx = argv.indexOf(name)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined
}

async function main() {
  const args = process.argv.slice(2)
  const family = readFlag(args, '--agent') || 'claude'

  let payload = {}
  try {
    const raw = await readStdin()
    if (raw.trim()) payload = JSON.parse(raw)
  } catch {
    payload = {}
  }

  if (family === 'codex') {
    measureCodexNotify(payload)
    return
  }

  const channelStateDir = process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state')
  const hookIdentity = resolveHookIdentity({ env: process.env, payload, family, channelStateDir })
  const { sessionId } = hookIdentity
  let { agentId } = hookIdentity
  // Presence records the agent only under the session id that registered it, so after a /clear
  // rotates the hook's session id that lookup misses and every sample was silently dropped (task
  // fe0ead6a). The pane may then name the agent, but only when its runtime session is this hook's own.
  if (sessionId && !agentId && family === 'claude') agentId = resolveClaudePaneAgent(sessionId)
  // No resolvable runtime identity → nothing to attribute a sample to. No-op.
  if (!sessionId || !agentId) return

  const transcriptPath = typeof payload.transcript_path === 'string' ? payload.transcript_path : undefined
  const rolloutPath = typeof payload.rollout_path === 'string' ? payload.rollout_path : undefined
  const model = (typeof payload.model === 'string' && payload.model) || process.env.CODORQ_MODEL || undefined

  const cliArgs = [distEntry, 'measure-context', '--session-id', sessionId, '--agent-id', agentId, '--family', family]
  if (transcriptPath) cliArgs.push('--transcript-path', transcriptPath)
  if (rolloutPath) cliArgs.push('--rollout-path', rolloutPath)
  if (model) cliArgs.push('--model', model)

  const measure = () => new Promise((resolve) => {
    const child = spawn(process.execPath, cliArgs, { cwd: join(__dirname, '..'), env: process.env, stdio: 'ignore' })
    child.on('error', () => resolve())
    child.on('exit', () => resolve())
  })
  const isClaudeStop = family === 'claude' && Boolean(transcriptPath) && payload.hook_event_name === 'Stop'
  const preMeasure = isClaudeStop ? lastTranscriptUsageEntry(transcriptPath) : null
  await measure()
  if (isClaudeStop) {
    const afterMeasure = lastTranscriptUsageEntry(transcriptPath)
    if (afterMeasure && !afterMeasure.toolUse) {
      // If the transcript did not yet show the final non-tool_use entry before measure() started,
      // measure() may have read the pre-checkpoint entry before the final entry landed.
      if (!preMeasure || preMeasure.toolUse) await measure()
    } else if (afterMeasure?.toolUse && await waitForFinalTranscriptEntry(transcriptPath)) {
      await measure()
    }
  }
}

// Claude can run the Stop hook before the turn's final assistant entry reaches the transcript. A
// Stop turn ends on a message without a tool call, so a last usage entry that still carries tool_use
// means the file is behind. Sampling only that entry gave an idle pane no sample after its
// checkpoint, and its compact cycle never became deliverable (task e8cfee56).
const FINAL_ENTRY_WAIT_MS = 15000
const FINAL_ENTRY_POLL_MS = 250
const TRANSCRIPT_TAIL_BYTES = 512 * 1024

function lastTranscriptUsageEntry(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES)
    const tail = Buffer.alloc(length)
    readSync(fd, tail, 0, length, size - length)
    const lines = tail.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let entry
      try { entry = JSON.parse(lines[i]) } catch { continue }
      const message = entry?.message
      if (!message?.usage || typeof message.usage !== 'object') continue
      return { toolUse: Array.isArray(message.content) && message.content.some(block => block?.type === 'tool_use') }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

async function waitForFinalTranscriptEntry(path) {
  const deadline = Date.now() + FINAL_ENTRY_WAIT_MS
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, FINAL_ENTRY_POLL_MS))
    const entry = lastTranscriptUsageEntry(path)
    if (entry && !entry.toolUse) return true
  }
  return false
}

// Each pane-identity gate names its own reason, so a refused sample records which check failed
// instead of one undifferentiated identity_mismatch (task b48e430c). The gates and their order are
// unchanged: a sample is still taken only for a runtime-session-backed pane whose identity agrees
// with any injected agent and session id.
function paneIdentityRefusal({ value: identity, failure }, env) {
  if (failure) return { reason: 'pane_resolver_failed', resolver: failure }
  if (!identity?.ok || !identity.agentId || !identity.sessionId) {
    return { reason: identity?.reason || 'pane_resolution_incomplete' }
  }
  const resolved = { resolvedAgentId: identity.agentId, resolvedSessionId: identity.sessionId }
  if (!identity.evidence?.includes('runtime_session.primaryPaneId')) {
    const resolvedEvidence = Array.isArray(identity.evidence)
      ? identity.evidence.filter(item => typeof item === 'string' && /^[a-z_]+\.[A-Za-z_]+$/.test(item)).slice(0, 8) : []
    return { reason: 'pane_not_runtime_session_backed', ...resolved, resolvedEvidence }
  }
  if (env.CODORQ_AGENT_ID && env.CODORQ_AGENT_ID !== identity.agentId) return { reason: 'agent_env_conflict', ...resolved }
  if (env.CODORQ_SESSION_ID && env.CODORQ_SESSION_ID !== identity.sessionId) return { reason: 'session_env_conflict', ...resolved }
  return null
}

function measureCodexNotify(payload) {
  const threadId = payload['thread-id']
  const pane = payload.tmuxPane
  const report = (status, extra = {}) => writeCaptureLog({ trigger: 'context-measurement', family: 'codex', status, threadId, ...extra })
  const runCli = (args) => {
    const result = spawnSync(process.execPath, [distEntry, ...args], {
      cwd: join(__dirname, '..'), env: process.env, encoding: 'utf8', timeout: 10000
    })
    if (result.status !== 0) {
      return { failure: { exitStatus: result.status, signal: result.signal || undefined, code: result.error?.code, ...classifyCliStderr(result.stderr) } }
    }
    try { return { value: JSON.parse(result.stdout) } } catch { return { failure: { exitStatus: 0, code: 'invalid_json' } } }
  }
  const invoke = (args) => runCli(args).value ?? null
  if (typeof threadId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(threadId)) {
    report('missing_identity')
    return
  }
  // A notify spawned by the shared Codex app-server daemon keeps bf37e5ff's distinct refusal: that
  // daemon is not the agent's own process, so its notify is not attributed at all, by pane or by
  // thread. Every other pane-less notify is attributed by thread below (task 7fa1c0fe).
  if (payload.tmuxPaneReason === 'shared_app_server_daemon') {
    report('shared_app_server_daemon')
    return
  }
  // The installed notify runs under the Codex app's notifier, not inside the agent's pane, so it
  // usually has no pane evidence. Then the thread id names the runtime session instead, and
  // measure-context resolves and verifies the live identity that holds it (task 7fa1c0fe).
  const hasPane = typeof pane === 'string' && /^%\d+$/.test(pane)
  let identity
  if (hasPane) {
    const args = ['pane-agent-resolve', '--family', 'codex', '--tmux-pane', pane]
    if (payload.workspaceId) args.push('--workspace', payload.workspaceId)
    const resolution = runCli(args)
    identity = resolution.value
    const refusal = paneIdentityRefusal(resolution, process.env)
    if (refusal) {
      report('identity_mismatch', { tmuxPane: pane, ...refusal })
      return
    }
  } else {
    if (process.env.CODORQ_SESSION_ID && process.env.CODORQ_SESSION_ID !== threadId) {
      report('identity_mismatch', { reason: 'thread_session_conflict' })
      return
    }
    identity = { agentId: process.env.CODORQ_AGENT_ID || undefined, sessionId: threadId }
  }
  const rolloutPath = typeof payload.rollout_path === 'string' ? payload.rollout_path : findCodexRolloutPath(threadId)
  // A filename is only a locator. Confirm the rollout's own thread id before attribution.
  let fd
  let matches = false
  let readable = false
  try {
    if (rolloutPath) {
      fd = openSync(rolloutPath, 'r')
      const head = Buffer.alloc(65536)
      const length = readSync(fd, head, 0, head.length, 0)
      readable = length > 0
      const first = JSON.parse(head.subarray(0, length).toString('utf8').split('\n')[0])
      matches = first.type === 'session_meta' && (first.payload?.id ?? first.payload?.session_id) === threadId
    }
  } catch { /* Missing or partially-written source is observable, never fatal. */ }
  finally { if (fd !== undefined) closeSync(fd) }
  if (!matches) {
    report(readable ? 'source_identity_mismatch' : 'missing_source', { agentId: identity.agentId, sessionId: identity.sessionId })
    return
  }
  const result = invoke(['measure-context', '--family', 'codex', '--session-id', identity.sessionId,
    ...(identity.agentId ? ['--agent-id', identity.agentId] : []),
    ...(hasPane ? ['--tmux-pane', pane] : ['--codex-thread', threadId]),
    '--rollout-path', rolloutPath])
  const resetReasons = new Set(['identity_or_binding_mismatch', 'caller_not_in_client_process', 'unsupported_native_reset',
    'missing_explicit_compact_boundary', 'reset_source_unreadable', 'reset_source_unverified', 'reset_event_not_matched_to_cycle'])
  const observation = result?.resetObservation
  const resetObservation = observation && typeof observation.ok === 'boolean' ? {
    ok: observation.ok,
    ...(resetReasons.has(observation.reason) ? { reason: observation.reason } : {}),
    completedCycleIds: Array.isArray(observation.completedCycleIds)
      ? observation.completedCycleIds.filter(id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)).slice(0, 32) : []
  } : undefined
  report(result?.sent ? 'measured' : (result?.status || 'measurement_failed'), {
    agentId: identity.agentId, sessionId: identity.sessionId, measured: result?.measured, error: result?.error,
    ...(result?.reason ? { reason: result.reason } : {}),
    ...(resetObservation ? { resetObservation } : {}), evidence: hasPane ? 'pane' : 'thread'
  })
}

function resolveClaudePaneAgent(sessionId) {
  const pane = process.env.TMUX_PANE
  if (typeof pane !== 'string' || !/^%\d+$/.test(pane)) return null
  const report = (status, extra = {}) => writeCaptureLog({ trigger: 'context-measurement', family: 'claude', status, sessionId, tmuxPane: pane, ...extra })
  const result = spawnSync(process.execPath, [distEntry, 'pane-agent-resolve', '--family', 'claude', '--tmux-pane', pane], {
    cwd: join(__dirname, '..'), env: process.env, encoding: 'utf8', timeout: 10000
  })
  let identity = null
  try { identity = result.status === 0 ? JSON.parse(result.stdout) : null } catch { identity = null }
  if (!identity?.ok || !identity.agentId) {
    report('missing_identity', { reason: identity?.reason || 'pane_resolution_incomplete' })
    return null
  }
  if (!identity.evidence?.includes('runtime_session.primaryPaneId')) {
    report('identity_mismatch', { reason: 'pane_not_runtime_session_backed', resolvedAgentId: identity.agentId })
    return null
  }
  if (identity.sessionId !== sessionId) {
    report('identity_mismatch', { reason: 'pane_session_conflict', resolvedAgentId: identity.agentId, resolvedSessionId: identity.sessionId })
    return null
  }
  report('pane_identity', { agentId: identity.agentId })
  return identity.agentId
}

function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    if (process.stdin.isTTY) return resolve('')
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => { data += chunk })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', () => resolve(data))
  })
}

main().then(() => process.exit(0)).catch(() => process.exit(0))
