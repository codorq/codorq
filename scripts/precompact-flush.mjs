#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildLifecycleCaptureArgs,
  parseMaybeJson,
  pickValue,
  readChannelState,
  readString,
  resolveWorkspace,
  sanitize,
  writeCaptureLog
} from './lib/capture-hook.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = join(__dirname, '..')
const distEntry = join(rootDir, 'dist', 'index.js')

const args = process.argv.slice(2)
const agent = readFlag(args, '--agent') || process.env.MEMORY_FLUSH_AGENT || 'codex'
const note = readString(process.env.MEMORY_FLUSH_NOTE)
const tags = (process.env.MEMORY_FLUSH_TAGS || 'precompact,auto').split(',').map((tag) => tag.trim()).filter(Boolean)
const maintenance = args.includes('--maintenance') || process.env.CODORQ_MAINTENANCE === 'true'
const debounceMsRaw = Number(process.env.CODORQ_PRECOMPACT_DEBOUNCE_MS || (maintenance ? '15000' : '0'))
const debounceMs = Number.isFinite(debounceMsRaw) && debounceMsRaw > 0 ? Math.floor(debounceMsRaw) : 0
const hookStateDir = process.env.CODORQ_HOOK_STATE_DIR || join(homedir(), '.codorq', 'hook-state')
const channelStateDir = process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state')
const timeoutMs = Number(process.env.CODORQ_PRECOMPACT_TIMEOUT_MS || (maintenance ? '4000' : '0'))

if (timeoutMs > 0) {
  setTimeout(() => {
    process.exit(0)
  }, timeoutMs).unref()
}

if (!existsSync(distEntry)) {
  writeCaptureLog({
    ok: false,
    trigger: 'pre_compact',
    agent,
    reason: 'dist_entry_missing',
    distEntry
  })
  process.exit(0)
}

const stdinText = await readStdin()
const payload = parseMaybeJson(stdinText)
const payloadSessionId = pickValue(payload, [
  'sessionId',
  'session_id',
  'conversationId',
  'conversation_id'
])
const sessionId = payloadSessionId || readString(process.env.CODORQ_SESSION_ID)
const projectPath = pickValue(payload, ['projectPath', 'project_path', 'cwd', 'workspace']) || readString(process.env.PWD) || process.cwd()
const state = readChannelState({ stateDir: channelStateDir, family: agent, sessionId })
const workspaceId =
  pickValue(payload, ['workspaceId', 'workspace_id']) ||
  readString(process.env.CODORQ_WORKSPACE_ID) ||
  readString(state?.workspaceId) ||
  resolveWorkspace({ distEntry, rootDir, projectPath })
const agentId = readString(process.env.CODORQ_AGENT_ID) || readString(state?.agentId)

if (!sessionId && !projectPath && !workspaceId) {
  writeCaptureLog({
    ok: false,
    trigger: 'pre_compact',
    agent,
    reason: 'missing_context',
    sessionId,
    workspaceId,
    projectPath
  })
  process.exit(0)
}

if (shouldDebounce({ agent, workspaceId, sessionId, projectPath, stateDir: hookStateDir, debounceMs })) {
  writeCaptureLog({
    ok: true,
    trigger: 'pre_compact',
    agent,
    workspaceId,
    sessionId,
    projectPath,
    skipped: true,
    reason: 'debounced'
  })
  process.exit(0)
}

if (!workspaceId) {
  writeCaptureLog({
    ok: false,
    trigger: 'pre_compact',
    agent,
    reason: 'workspace_unresolved',
    sessionId,
    workspaceId,
    projectPath
  })
  process.exit(0)
}

const childEnv = {
  ...process.env,
  CODORQ_MAINTENANCE: maintenance ? 'true' : 'false'
}
if (typeof sessionId === 'string' && sessionId.trim()) {
  childEnv.CODORQ_SESSION_ID = sessionId.trim()
}
if (!childEnv.CODORQ_AGENT_DISPLAY_NAME && typeof workspaceId === 'string' && workspaceId.trim()) {
  childEnv.CODORQ_AGENT_DISPLAY_NAME = `${agent}-${workspaceId.trim()}`
}


try {
  const captureArgs = buildLifecycleCaptureArgs({
    distEntry,
    trigger: 'pre_compact',
    workspaceId,
    sessionId,
    projectPath,
    family: agent,
    agentId,
    note,
    tags,
    autoDigest: true
  })
  const result = spawnSync(process.execPath, captureArgs, {
    cwd: rootDir,
    env: childEnv,
    encoding: 'utf-8',
    timeout: timeoutMs > 0 ? timeoutMs : undefined
  })
  if (result.error) throw result.error
  const exitCode = result.status ?? 0
  const parsed = parseMaybeJson(result.stdout || '')
  writeCaptureLog({
    ok: exitCode === 0 && parsed?.ok === true,
    trigger: 'pre_compact',
    agent,
    agentId,
    workspaceId,
    sessionId,
    projectPath,
    exitCode,
    stderr: result.stderr || '',
    candidateId: parsed?.candidateId || null
  })
} catch (err) {
  writeCaptureLog({
    ok: false,
    trigger: 'pre_compact',
    agent,
    agentId,
    workspaceId,
    sessionId,
    projectPath,
    reason: 'capture_exception',
    stderr: err instanceof Error ? err.message : String(err)
  })
  if (maintenance) process.exit(0)
  throw err
}

process.exit(0)

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf-8').trim()
}

function shouldDebounce({ agent, workspaceId, sessionId, projectPath, stateDir, debounceMs }) {
  if (debounceMs <= 0) return false
  const identity = workspaceId || sessionId || projectPath
  if (!identity) return false

  const stampPath = join(stateDir, `${sanitize(agent)}-precompact.json`)
  const now = Date.now()
  const nextRecord = {
    identity,
    at: now
  }

  try {
    mkdirSync(stateDir, { recursive: true })
    const previous = JSON.parse(readFileSync(stampPath, 'utf-8'))
    if (
      previous
      && previous.identity === identity
      && Number.isFinite(previous.at)
      && now - previous.at < debounceMs
    ) {
      writeFileSync(stampPath, JSON.stringify(nextRecord))
      return true
    }
  } catch {
    return false
  }

  try {
    writeFileSync(stampPath, JSON.stringify(nextRecord))
  } catch {
    return false
  }
  return false
}
