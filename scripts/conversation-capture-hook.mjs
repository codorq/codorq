#!/usr/bin/env node
// Mirrors the operator/agent conversation from the pane's own transcript into the Codorq
// conversation view. Fired from the post-response hook, which is the moment new turns exist.
//
// Best effort with a bounded capture child: failures never break the host CLI and exit remains 0.
// Claude Stop keeps this child attached within the capture budget so native ancestry is still
// inspectable. Missing identity/transcript refuses capture with a sanitized receipt.
//
// Claude writes Claude-shaped JSONL transcripts; Codex writes a rollout whose response_item payloads
// are Responses-API items; Antigravity writes one native step per line. Each shape is parsed by the
// extractor the family selects - the workspace lead is often Codex, so leaving that family out left
// the primary Operator <-> lead transcript empty (finding 0a47fab5).
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyCliStderr, readCaptureSetting, resolveHookIdentity, resolveWorkspace, writeCaptureLog } from './lib/capture-hook.mjs'
import { findCodexRolloutPath } from './lib/codex-model.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const rootDir = join(__dirname, '..')
const distEntry = join(rootDir, 'dist', 'index.js')
const CAPTURE_TIMEOUT_MS = Number(process.env.CODORQ_CONVERSATION_CAPTURE_TIMEOUT_MS || '5000')
// One pass reads at most one capture window. A backlog larger than that used to wait for the next
// response, so a long tool-heavy turn left the view behind while every receipt said "stored". The
// hook now continues while the capture reports more unread data, within the same total budget and
// at most this many passes, and only while enough of the budget remains for a pass to finish.
const MAX_CAPTURE_PASSES = 4
const CONTINUE_MIN_REMAINING_MS = 1000
// Fixed refusal codes from resolveCodexThreadIdentityAsync. Recording which identity predicate
// refused keeps a stalled Codex capture diagnosable; anything else still collapses to child_failed.
const CODEX_THREAD_IDENTITY_REASONS = new Set([
  'thread_session_not_live',
  'thread_agent_mismatch',
  'thread_agent_not_live',
  'thread_binding_not_live',
  'thread_identity_conflict'
])

// Family -> transcript shape. The value is what the capture command's --format expects.
const TRANSCRIPT_FORMATS = new Map([
  ['claude', 'claude'],
  ['antigravity', 'antigravity'],
  ['codex', 'codex']
])

function readFlag(argv, name) {
  const idx = argv.indexOf(name)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined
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

async function main() {
  const args = process.argv.slice(2)
  const family = readFlag(args, '--agent') || 'claude'
  const format = TRANSCRIPT_FORMATS.get(family)
  const receipt = (status, reason, extra = {}) => writeCaptureLog({ trigger: 'conversation_capture', family, status, reason, ...extra })
  if (!format) { receipt('refused', 'unsupported_family'); return }

  let payload = {}
  try {
    const raw = await readStdin()
    if (raw.trim()) payload = JSON.parse(raw)
  } catch {
    payload = {}
  }

  // The operator's global switch, read after stdin is drained so the host never sees a broken pipe,
  // and before any identity, workspace, transcript or child work. Nothing about the session is logged.
  const setting = readCaptureSetting({ env: process.env })
  if (!setting.enabled) { receipt('disabled', setting.invalid ? 'capture_setting_invalid' : 'capture_disabled'); return }

  // The Codex notify only carries a thread id. A notify run by the shared app-server daemon is not
  // the agent's own process and is never attributed, as in the context heartbeat (task bf37e5ff).
  const threadId = family === 'codex' && typeof payload['thread-id'] === 'string' && /^[a-zA-Z0-9_-]+$/.test(payload['thread-id'])
    ? payload['thread-id']
    : undefined
  if (family === 'codex' && payload.tmuxPaneReason === 'shared_app_server_daemon') { receipt('refused', 'shared_app_server_daemon'); return }

  // Claude hooks report transcript_path; Codex reports rollout_path, or only its thread id, whose
  // rollout is then located by name and verified by the capture command. Antigravity payload keys
  // are camelCase, so its native hook forwards transcriptPath with the conversation it belongs to;
  // the capture command refuses a path outside that conversation.
  const antigravityConversation = family === 'antigravity' && typeof payload.conversationId === 'string' && /^[A-Za-z0-9-]+$/.test(payload.conversationId)
    ? payload.conversationId : undefined
  const transcriptPath = family === 'antigravity'
    ? (typeof payload.transcriptPath === 'string' ? payload.transcriptPath : undefined)
    : typeof payload.transcript_path === 'string'
      ? payload.transcript_path
      : typeof payload.rollout_path === 'string'
        ? payload.rollout_path
        : threadId
          ? findCodexRolloutPath(threadId) ?? undefined
          : undefined
  if (!transcriptPath) { receipt('refused', 'transcript_missing'); return }
  if (family === 'antigravity' && !antigravityConversation) { receipt('refused', 'conversation_missing'); return }

  const channelStateDir = process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state')
  const { agentId } = resolveHookIdentity({ env: process.env, payload, family, channelStateDir })
  // Without an identity in the environment or channel state, a Codex thread names its live
  // identity; the capture command resolves and verifies it (and its workspace) itself.
  const nativeSessionId = family === 'claude' && typeof payload.session_id === 'string' && /^[a-zA-Z0-9-]+$/.test(payload.session_id)
    ? payload.session_id : undefined
  if (!agentId && !threadId && !nativeSessionId) { receipt('refused', 'identity_missing'); return }

  const projectPath = typeof payload.cwd === 'string' ? payload.cwd : process.cwd()
  const workspaceId = agentId && !nativeSessionId ? resolveWorkspace({ distEntry, rootDir, projectPath, env: process.env }) : undefined
  if (agentId && !nativeSessionId && !workspaceId) { receipt('refused', 'workspace_missing'); return }
  const scopeHash = createHash('sha256').update(JSON.stringify([family, nativeSessionId || threadId || '', projectPath])).digest('hex')
  const attribution = nativeSessionId ? 'process_verified_claude' : threadId ? 'codex_thread' : 'mapped_identity'
  receipt('started', 'capture_started', { attribution, scopeHash })

  const cliArgs = [
    distEntry,
    'conversation-capture',
    ...(agentId ? [...(workspaceId ? ['--workspace', workspaceId] : []), '--agent-id', agentId] : []),
    ...(threadId ? ['--codex-thread', threadId] : []),
    ...(nativeSessionId ? ['--claude-session', nativeSessionId, '--project', projectPath] : []),
    ...(antigravityConversation ? ['--antigravity-conversation', antigravityConversation] : []),
    '--transcript', transcriptPath,
    '--format', format,
    '--capture-progress'
  ]
  const displayName = process.env.CODORQ_AGENT_DISPLAY_NAME
  if (displayName) cliArgs.push('--display-name', displayName)

  // The capture runs after every response, so its cost sits on the response path. Each pass reads a
  // bounded window of newly appended bytes and checkpoints only after storing them, so cutting it
  // short costs a replay rather than a lost turn - and a long backlog can never hold the agent
  // beyond the capture budget (finding 0a47fab5). Passes run one at a time, never in parallel.
  const deadline = Date.now() + CAPTURE_TIMEOUT_MS
  let passes = 0
  let inserted = 0
  let bytesRead = 0
  let completedPasses = 0
  for (;;) {
    passes += 1
    const pass = await runCapturePass(cliArgs, Math.max(0, deadline - Date.now()))
    inserted += pass.inserted
    bytesRead += pass.bytesRead
    if (pass.status === 'captured') completedPasses += 1
    // Counters cover completed replies only. A killed child may already have
    // stored rows or advanced a checkpoint without returning its result.
    const totals = { attribution, scopeHash, passes, completedPasses, inserted, bytesRead,
      progressKnown: pass.progressKnown, lastPhase: pass.phase, phaseDurationsMs: pass.phaseDurationsMs }
    if (pass.status !== 'captured') { receipt(pass.status, pass.reason, pass.failure ? { ...totals, failure: pass.failure } : totals); return }
    if (!pass.hasMore) { receipt('captured', 'capture_stored', { ...totals, hasMore: false }); return }
    // A pass that reports more data but read nothing cannot make progress by repeating.
    if (pass.bytesRead <= 0) { receipt('captured', 'capture_no_progress', { ...totals, hasMore: true }); return }
    // Stored but not caught up: say so instead of reporting the view as current. The next response
    // continues from the stored checkpoint.
    if (passes >= MAX_CAPTURE_PASSES || deadline - Date.now() < CONTINUE_MIN_REMAINING_MS) {
      receipt('captured', 'capture_stored_more_pending', { ...totals, hasMore: true })
      return
    }
  }
}

function runCapturePass(cliArgs, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, cliArgs, { cwd: rootDir, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let errorOutput = ''
    let phase = 'startup'
    let phaseStartedAt = Date.now()
    const phaseDurationsMs = {}
    let phaseBuffer = ''
    child.stdout.on('data', chunk => { if (output.length < 4096) output += chunk.toString().slice(0, 4096 - output.length) })
    child.stderr.on('data', chunk => {
      const text = chunk.toString()
      if (errorOutput.length < 4096) errorOutput += text.slice(0, 4096 - errorOutput.length)
      // Parse only complete fixed-code lines, even when a write is split across
      // pipe chunks. Neither raw stderr nor arbitrary phase names reach logs.
      phaseBuffer += text
      let newline
      while ((newline = phaseBuffer.indexOf('\n')) >= 0) {
        const line = phaseBuffer.slice(0, newline)
        phaseBuffer = phaseBuffer.slice(newline + 1)
        const match = /^codorq_capture_phase:(startup|identity|read|store|checkpoint|retention|complete)$/.exec(line)
        if (!match || match[1] === phase) continue
        const now = Date.now()
        phaseDurationsMs[phase] = (phaseDurationsMs[phase] || 0) + Math.max(0, now - phaseStartedAt)
        phase = match[1]
        phaseStartedAt = now
      }
      phaseBuffer = phaseBuffer.slice(-128)
    })
    let settled = false
    const finish = (status, reason, extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      phaseDurationsMs[phase] = (phaseDurationsMs[phase] || 0) + Math.max(0, Date.now() - phaseStartedAt)
      resolve({ status, reason, inserted: 0, bytesRead: 0, hasMore: false,
        progressKnown: status === 'captured', phase, phaseDurationsMs, ...extra })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish('timeout', 'capture_timeout')
    }, timeoutMs)
    timer.unref?.()
    child.on('error', () => finish('failed', 'capture_spawn_failed'))
    child.on('close', code => {
      let result
      try { result = JSON.parse(output) } catch { /* never log raw child output */ }
      if (code === 0 && result?.ok === true) {
        finish('captured', 'capture_stored', {
          inserted: Number.isSafeInteger(result.inserted) ? result.inserted : 0,
          bytesRead: Number.isSafeInteger(result.bytesRead) && result.bytesRead > 0 ? result.bytesRead : 0,
          hasMore: result.hasMore === true
        })
      } else {
        const reason = typeof result?.reason === 'string' && /^capture_[a-z_]+$/.test(result.reason) ? result.reason :
          result?.status === 'identity_mismatch' && CODEX_THREAD_IDENTITY_REASONS.has(result.reason) ? `capture_${result.reason}` :
          result?.status === 'source_identity_mismatch' ? 'capture_source_session_mismatch' : 'capture_child_failed'
        finish('refused', reason, reason === 'capture_child_failed' && code !== 0 ? { failure: { exitStatus: code, ...classifyCliStderr(errorOutput) } } : {})
      }
    })
  })
}

main().then(() => process.exit(0)).catch(() => {
  writeCaptureLog({ trigger: 'conversation_capture', status: 'failed', reason: 'capture_hook_failed' })
  process.exit(0)
})
