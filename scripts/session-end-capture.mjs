#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  buildLifecycleCaptureArgs,
  writeCaptureLog
} from './lib/capture-hook.mjs'
import {
  armSessionEndWatchdog,
  childTimeoutMs,
  resolveSessionEndDeadline,
  runBounded
} from './lib/session-end-budget.mjs'
import { readStdinBounded } from './lib/read-stdin-bounded.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = join(__dirname, '..')
const distEntry = join(rootDir, 'dist', 'index.js')

const args = process.argv.slice(2)
const agent = readFlag(args, '--agent') || process.env.MEMORY_END_AGENT || 'codex'
const stateDir = process.env.CODORQ_CHANNEL_STATE_DIR
  || join(homedir(), '.codorq', 'channel-state')
const tags = process.env.MEMORY_END_TAGS || 'session-end,checkpoint,auto'
const maintenance = args.includes('--maintenance') || process.env.CODORQ_MAINTENANCE === 'true'
// On the session-end path the budget is the shared deadline, not a private timeout: capture is only
// the first of two processes, and a 4 second child here left nothing for the cleanup that follows
// (task 8231cc5b). An explicit CODORQ_PRECOMPACT_TIMEOUT_MS still wins, for the precompact callers
// that use this script outside a SessionEnd hook.
const explicitTimeoutMs = Number(process.env.CODORQ_PRECOMPACT_TIMEOUT_MS || '0')
const deadlineEpochMs = resolveSessionEndDeadline()
armSessionEndWatchdog(deadlineEpochMs, () => {
  writeCaptureLog({ ok: false, trigger: 'session_end', agent, reason: 'session_end_budget_exhausted' })
})

if (!existsSync(distEntry)) {
  writeCaptureLog({
    ok: false,
    trigger: 'session_end',
    agent,
    reason: 'dist_entry_missing',
    distEntry
  })
  process.exit(0)
}

const stdinTimeoutMs = Math.max(1, childTimeoutMs(deadlineEpochMs, Date.now(), 3000))
const stdinText = await readStdinBounded(process.stdin, stdinTimeoutMs)
const payload = parseMaybeJson(stdinText)
const sessionId = pickValue(payload, [
  'sessionId',
  'session_id',
  'conversationId',
  'conversation_id'
])
const projectPath = pickValue(payload, ['projectPath', 'project_path', 'cwd', 'workspace'])

const state = sessionId ? readState(agent, sessionId) : null
const workspaceId =
  pickValue(payload, ['workspaceId', 'workspace_id'])
  || readString(state?.workspaceId)
  || resolveWorkspace(projectPath)
const focusAgent = readString(state?.agentId) || readString(state?.agent) || agent

const childEnv = {
  ...process.env,
  CODORQ_MAINTENANCE: maintenance ? 'true' : 'false'
}
if (sessionId) childEnv.CODORQ_SESSION_ID = sessionId
if (!childEnv.CODORQ_AGENT_DISPLAY_NAME && workspaceId) {
  childEnv.CODORQ_AGENT_DISPLAY_NAME = `${agent}-${workspaceId}`
}

try {
  if (workspaceId) {
    const result = runBounded(process.execPath, buildLifecycleCaptureArgs({
      distEntry,
      trigger: 'session_end',
      workspaceId,
      sessionId,
      projectPath,
      family: agent,
      agentId: focusAgent,
      tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean),
      autoDigest: true
    }), {
      cwd: rootDir,
      env: childEnv,
      capMs: explicitTimeoutMs > 0 ? explicitTimeoutMs : undefined
    }, deadlineEpochMs)
    const parsed = parseMaybeJson(result.stdout || '')
    writeCaptureLog({
      ok: !result.skipped && !result.timedOut && !result.error && (result.status ?? 0) === 0 && parsed?.ok === true,
      trigger: 'session_end',
      agent,
      agentId: focusAgent,
      workspaceId,
      sessionId,
      projectPath,
      exitCode: result.status ?? 0,
      stderr: result.stderr || '',
      candidateId: parsed?.candidateId || null,
      // Distinguished on purpose: a deferred capture is the budget working, a timed-out one is a
      // slow runtime, and neither is the same as a capture that threw.
      reason: result.skipped
        ? 'session_end_budget_exhausted'
        : result.timedOut
          ? 'capture_timed_out'
          : result.error ? 'capture_exception' : undefined,
      error: result.error ? String(result.error.message || result.error) : undefined
    })
  } else {
    writeCaptureLog({
      ok: false,
      trigger: 'session_end',
      agent,
      agentId: focusAgent,
      workspaceId,
      sessionId,
      projectPath,
      reason: 'workspace_unresolved'
    })
  }
} catch (err) {
  writeCaptureLog({
    ok: false,
    trigger: 'session_end',
    agent,
    agentId: focusAgent,
    workspaceId,
    sessionId,
    projectPath,
    reason: 'capture_exception',
    stderr: err instanceof Error ? err.message : String(err)
  })
  if (!maintenance) throw err
}

process.exit(0)

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

function parseMaybeJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function pickValue(input, keys) {
  if (!input || typeof input !== 'object') return null
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return null
}

function readString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function readState(family, sessionId) {
  try {
    const statePath = join(stateDir, `${sanitize(`${family}-${sessionId}`)}.json`)
    if (!existsSync(statePath)) return null
    return JSON.parse(readFileSync(statePath, 'utf-8'))
  } catch {
    return null
  }
}

function resolveWorkspace(projectPath) {
  const effectiveProjectPath = projectPath && projectPath.trim()
    ? projectPath.trim()
    : process.cwd()
  if (!effectiveProjectPath) return null
  try {
    const result = runBounded(process.execPath, [
      distEntry,
      'workspace-resolve',
      '--project', effectiveProjectPath
    ], {
      cwd: rootDir,
      env: process.env,
    }, deadlineEpochMs)
    if ((result.status ?? 1) !== 0) return null
    const parsed = parseMaybeJson((result.stdout || '').trim())
    return readString(parsed?.workspace?.id)
  } catch {
    return null
  }
}

function sanitize(input) {
  return input.replace(/[^a-zA-Z0-9._-]/g, '_')
}
