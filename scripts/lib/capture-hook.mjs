import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { classifyNativeModuleError } from './node-version-policy.mjs'

export function parseMaybeJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function pickValue(input, keys) {
  if (!input || typeof input !== 'object') return null
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return null
}

export function readString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function sanitize(input) {
  return String(input || '').replace(/[^a-zA-Z0-9._-]/g, '_')
}

export function defaultCaptureLogDir() {
  return process.env.CODORQ_CAPTURE_LOG_DIR || join(homedir(), '.codorq', 'logs', 'capture')
}

export function writeCaptureLog(input, logDir = defaultCaptureLogDir()) {
  try {
    mkdirSync(logDir, { recursive: true })
    const day = new Date().toISOString().slice(0, 10)
    appendFileSync(join(logDir, `${day}.jsonl`), `${JSON.stringify({
      at: new Date().toISOString(),
      ...input
    })}\n`)
  } catch {
    // Hook logging is best effort; never stall the host CLI.
  }
}

const POSTGRES_UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET'])

// A CLI child that throws prints the error to stderr and exits 1 (src/index.ts), which left hook
// logs with an exit status and no cause (task c08bd409). The text itself can carry hosts, user
// names and paths, so it is never logged: only the fixed class of known startup failure it names.
export function classifyCliStderr(stderr) {
  const text = typeof stderr === 'string' ? stderr : ''
  if (!text.trim()) return { failureClass: 'no_stderr' }
  if (text.includes('does not support SSL connections')) return { failureClass: 'postgres_ssl_unsupported' }
  const unreachable = /Cannot reach Postgres at [^\n]*\(([A-Z]+)\)\./.exec(text)
  if (unreachable) {
    return { failureClass: 'postgres_unreachable', ...(POSTGRES_UNREACHABLE_CODES.has(unreachable[1]) ? { code: unreachable[1] } : {}) }
  }
  if (/password authentication failed|role "[^"\n]*" does not exist/.test(text)) return { failureClass: 'postgres_auth_failed' }
  if (/database "[^"\n]*" does not exist/.test(text)) return { failureClass: 'postgres_database_missing' }
  if (classifyNativeModuleError({ message: text }).abiMismatch) return { failureClass: 'native_module_abi_mismatch' }
  if (/ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/.test(text)) return { failureClass: 'module_missing' }
  return { failureClass: 'unclassified' }
}

// Same answers as readConversationCaptureSetting in src/core/conversation-capture-setting.ts, without
// importing the build: the hook has to decide before it spawns anything. A missing file is the
// default (on); anything else that cannot be read pauses capture and is reported as invalid.
/**
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {{ enabled: boolean, invalid: boolean }}
 */
export function readCaptureSetting({ env = process.env } = {}) {
  const path = join(env.CODORQ_DIR || join(homedir(), '.codorq'), 'conversation-capture.json')
  try {
    if (statSync(path).size > 4 * 1024) return { enabled: false, invalid: true }
    const stored = JSON.parse(readFileSync(path, 'utf-8'))
    if (typeof stored?.enabled !== 'boolean') return { enabled: false, invalid: true }
    return { enabled: stored.enabled, invalid: false }
  } catch (error) {
    if (error?.code === 'ENOENT') return { enabled: true, invalid: false }
    return { enabled: false, invalid: true }
  }
}

export function readChannelState({ stateDir, family, sessionId }) {
  if (!sessionId) return null
  try {
    const statePath = join(stateDir, `${sanitize(`${family}-${sessionId}`)}.json`)
    if (!existsSync(statePath)) return null
    return JSON.parse(readFileSync(statePath, 'utf-8'))
  } catch {
    return null
  }
}

// Resolve the runtime session id + agent id a post-response hook should attribute a
// sample to. Runtime-launched agents carry CODORQ_SESSION_ID/CODORQ_AGENT_ID in env,
// but manually-started / long-running / resumed sessions (notably the lead) do not; for
// those we fall back to the hook payload's session id and the durable channel-state file
// written by session-channel-presence.mjs earlier in the same hook. Mirrors the fallback
// in precompact-flush.mjs so env-less sessions still attribute.
/**
 * @param {{ env?: Record<string, string | undefined>, payload?: Record<string, unknown> | null, family?: string, channelStateDir?: string, readState?: (args: { stateDir: string, family: string, sessionId: string }) => (Record<string, unknown> | null) }} [options]
 * @returns {{ sessionId: string | null, agentId: string | null }}
 */
export function resolveHookIdentity({ env = {}, payload = null, family = 'claude', channelStateDir, readState = readChannelState } = {}) {
  const sessionId =
    readString(env.CODORQ_SESSION_ID) ||
    pickValue(payload, ['sessionId', 'session_id', 'conversationId', 'conversation_id'])
  let agentId = readString(env.CODORQ_AGENT_ID)
  if (!agentId && sessionId && channelStateDir) {
    const state = readState({ stateDir: channelStateDir, family, sessionId })
    agentId = readString(state?.agentId)
  }
  return { sessionId: sessionId || null, agentId: agentId || null }
}

export function resolveWorkspace({ distEntry, rootDir, projectPath, env = process.env }) {
  const effectiveProjectPath = projectPath && projectPath.trim() ? projectPath.trim() : process.cwd()
  if (!effectiveProjectPath) return null
  try {
    const result = spawnSync(process.execPath, [distEntry, 'workspace-resolve', '--project', effectiveProjectPath], {
      cwd: rootDir,
      env,
      encoding: 'utf-8'
    })
    if ((result.status ?? 1) !== 0) return null
    const parsed = parseMaybeJson((result.stdout || '').trim())
    return readString(parsed?.workspace?.id)
  } catch {
    return null
  }
}

/**
 * @param {{
 *   distEntry: string,
 *   trigger: string,
 *   workspaceId?: string,
 *   sessionId?: string,
 *   projectPath?: string,
 *   family?: string,
 *   agentId?: string,
 *   note?: string,
 *   tags?: string[],
 *   autoDigest?: boolean
 * }} input
 */
export function buildLifecycleCaptureArgs({
  distEntry,
  trigger,
  workspaceId,
  sessionId,
  projectPath,
  family,
  agentId,
  note,
  tags = [],
  autoDigest = true
}) {
  const args = [
    distEntry,
    'lifecycle-capture',
    '--trigger', trigger,
    '--family', family
  ]
  if (workspaceId) args.push('--workspace', workspaceId)
  if (sessionId) args.push('--session', sessionId)
  if (projectPath) args.push('--project', projectPath)
  if (agentId) args.push('--agent-id', agentId)
  if (note) args.push('--note', note)
  for (const tag of tags) args.push('--tag', tag)
  if (autoDigest) args.push('--auto-digest')
  return args
}
