import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const STATE_VERSION = 1
const SERVER_URL_PATTERN = /opencode server listening on (https?:\/\/\S+)/i
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_KILL_GRACE_MS = 5_000
const DEFAULT_STATUS_TIMEOUT_MS = 2_000
const DEFAULT_STATUS_URL = 'http://127.0.0.1:4173/api/workspaces/agents/update'
const CONTEXT_MANAGEMENT_STATUS = 'unmanaged'
const CONTEXT_MANAGEMENT_REASON = 'OpenCode does not expose calibrated context usage; automatic compact and clear are disabled.'

export function parseOpenCodeAdapterArgs(argv) {
  const parsed = {
    workspaceId: process.env.CODORQ_WORKSPACE_ID || 'default',
    adapterKey: process.env.CODORQ_AGENT_ID || process.env.CODORQ_AGENT_LABEL || 'opencode',
    codorqAgentId: process.env.CODORQ_AGENT_ID || undefined,
    codorqSessionId: process.env.CODORQ_SESSION_ID || undefined,
    model: undefined,
    openCodeSessionId: undefined,
    cwd: process.env.CODORQ_PROJECT_PATH || process.cwd(),
    stateDir: process.env.CODORQ_OPENCODE_STATE_DIR || undefined,
    opencodeBin: process.env.CODORQ_OPENCODE_BIN || 'opencode',
    turnTimeoutMs: readPositiveInteger(process.env.CODORQ_OPENCODE_TURN_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS),
    killGraceMs: readPositiveInteger(process.env.CODORQ_OPENCODE_KILL_GRACE_MS, DEFAULT_KILL_GRACE_MS),
    statusTimeoutMs: readPositiveInteger(process.env.CODORQ_OPENCODE_STATUS_TIMEOUT_MS, DEFAULT_STATUS_TIMEOUT_MS),
    statusUrl: process.env.CODORQ_OPENCODE_STATUS_URL || DEFAULT_STATUS_URL,
    enablePresenceClaim: process.env.CODORQ_OPENCODE_ENABLE_PRESENCE_CLAIM === 'true',
    presenceScript: process.env.CODORQ_OPENCODE_PRESENCE_SCRIPT || undefined,
    runtimeEntry: process.env.CODORQ_OPENCODE_RUNTIME_ENTRY || undefined
  }

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`)
    }
    if (flag === '--workspace') parsed.workspaceId = value
    else if (flag === '--adapter-key') parsed.adapterKey = value
    else if (flag === '--agent-id') parsed.codorqAgentId = value
    else if (flag === '--codorq-session') parsed.codorqSessionId = value
    else if (flag === '--model') parsed.model = value
    else if (flag === '--session') parsed.openCodeSessionId = value
    else if (flag === '--cwd') parsed.cwd = value
    else if (flag === '--state-dir') parsed.stateDir = value
    else if (flag === '--opencode-bin') parsed.opencodeBin = value
    else if (flag === '--turn-timeout-ms') parsed.turnTimeoutMs = readPositiveInteger(value)
    else if (flag === '--kill-grace-ms') parsed.killGraceMs = readPositiveInteger(value)
    else if (flag === '--status-timeout-ms') parsed.statusTimeoutMs = readPositiveInteger(value)
    else if (flag === '--status-url') parsed.statusUrl = value
    else if (flag === '--enable-presence-claim') parsed.enablePresenceClaim = value === 'true'
    else if (flag === '--presence-script') parsed.presenceScript = value
    else throw new Error(`Unknown option: ${flag}`)
    index += 1
  }

  return parsed
}

export function resolveOpenCodeStatePath(input) {
  const root = input.stateDir || (process.env.CODORQ_DIR
    ? join(process.env.CODORQ_DIR, 'opencode-adapter')
    : join(homedir(), '.codorq', 'opencode-adapter'))
  const identity = `${input.workspaceId}\0${input.adapterKey}`
  const key = sanitizeStateKey(`${input.workspaceId}-${input.adapterKey}`)
  const suffix = createHash('sha256').update(identity).digest('hex').slice(0, 12)
  return join(root, `${key}-${suffix}.json`)
}

export function readOpenCodeAdapterState(path, expected) {
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed?.version !== STATE_VERSION) return null
    if (parsed.workspaceId !== expected.workspaceId || parsed.adapterKey !== expected.adapterKey) return null
    if (typeof parsed.openCodeSessionId !== 'string' || !parsed.openCodeSessionId.trim()) return null
    return parsed
  } catch {
    return null
  }
}

export function writeOpenCodeAdapterState(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  chmodSync(temporaryPath, 0o600)
  renameSync(temporaryPath, path)
}

export function buildOpenCodeServeArgs() {
  return ['serve', '--hostname', '127.0.0.1', '--port', '0']
}

export function buildOpenCodeRunArgs(input) {
  const args = [
    'run',
    '--attach', input.serverUrl,
    '--session', input.openCodeSessionId,
    '--dir', input.cwd
  ]
  if (input.model) args.push('--model', input.model)
  args.push(input.prompt)
  return args
}

export function buildOpenCodeAdapterState(input) {
  return {
    version: STATE_VERSION,
    workspaceId: input.workspaceId,
    adapterKey: input.adapterKey,
    codorqAgentId: input.codorqAgentId,
    codorqSessionId: input.codorqSessionId,
    model: input.model,
    projectPath: input.cwd,
    tmuxPaneId: process.env.TMUX_PANE || undefined,
    openCodeSessionId: input.openCodeSessionId,
    contextManagementStatus: CONTEXT_MANAGEMENT_STATUS,
    contextManagementReason: CONTEXT_MANAGEMENT_REASON,
    transportStatus: input.transportStatus || 'ready',
    transportReason: input.transportReason,
    activePromptKind: input.activePromptKind,
    queuedPromptCount: input.queuedPromptCount ?? 0,
    coalescedWakeCount: input.coalescedWakeCount ?? 0,
    lastTurn: input.lastTurn,
    lastFailure: input.lastFailure,
    updatedAt: new Date().toISOString()
  }
}

export function classifyOpenCodePrompt(prompt) {
  const normalized = String(prompt || '').trim().toLowerCase()
  if (normalized === 'c' || normalized === 'wake:auto' || normalized.startsWith('codorq-wake:')) {
    return 'generic_wake'
  }
  return 'specific'
}

// Finding b57cdc41 (task 5c88dc64): forwarding a raw "c"/"codorq-wake:" prompt verbatim leaves
// OpenCode standing in the interactive Presence Mode convention Claude/Codex use, where staying
// idle after a check-in is correct because the CLI process persists. OpenCode's adapter has no
// such persistence: each turn is its own `opencode run` child, so a model that "stays idle"
// instead of concluding the turn never exits, and the adapter has to force-kill it at the turn
// timeout. A generic wake must therefore be translated into an explicit, bounded instruction with
// its own stopping condition before it reaches the model.
export function buildBoundedGenericWakePrompt() {
  return [
    'This is an automated, bounded Codorq check-in. This process exits the moment you finish',
    'responding, so you must reach a concrete stopping point in THIS response -- do not wait for',
    'further input.',
    '1. Call agent_register (if not already registered this session), session_start, then',
    '   workspace_my_work.',
    '2. If assigned or claimable work exists, either complete one concrete action toward it or',
    '   state your plan in one line, then stop.',
    '3. If no work is available, say so in one line, then stop.',
    'End your response now that the check-in is complete; do not remain idle waiting for a prompt.'
  ].join('\n')
}

export function createOpenCodePromptQueue() {
  const specific = []
  let generic
  let activeKind
  let coalescedWakeCount = 0

  return {
    enqueue(prompt) {
      const kind = classifyOpenCodePrompt(prompt)
      if (kind === 'generic_wake') {
        if (activeKind === 'generic_wake' || generic) {
          coalescedWakeCount += 1
          return { accepted: false, coalesced: true, kind, coalescedWakeCount }
        }
        generic = { prompt, kind }
      } else {
        specific.push({ prompt, kind })
      }
      return { accepted: true, coalesced: false, kind, coalescedWakeCount }
    },
    shift() {
      const next = specific.shift() || generic
      if (next === generic) generic = undefined
      activeKind = next?.kind
      return next
    },
    completeActive() {
      activeKind = undefined
    },
    get activeKind() {
      return activeKind
    },
    get size() {
      return specific.length + (generic ? 1 : 0)
    },
    get coalescedWakeCount() {
      return coalescedWakeCount
    }
  }
}

export async function startOpenCodeServer(input) {
  const child = spawn(input.opencodeBin, buildOpenCodeServeArgs(), {
    cwd: input.cwd,
    env: input.env,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  let settled = false
  let output = ''
  const timeoutMs = input.timeoutMs ?? 15_000

  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      reject(new Error(`Timed out waiting ${timeoutMs}ms for opencode serve`))
    }, timeoutMs)

    const inspect = (chunk, stream) => {
      stream.write(chunk)
      output = `${output}${chunk}`.slice(-8_192)
      const match = output.match(SERVER_URL_PATTERN)
      if (!match || settled) return
      settled = true
      clearTimeout(timeout)
      resolve({ child, serverUrl: match[1] })
    }

    child.stdout.on('data', chunk => inspect(String(chunk), input.stdout))
    child.stderr.on('data', chunk => inspect(String(chunk), input.stderr))
    child.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(new Error(`opencode serve exited before becoming ready (${code ?? signal ?? 'unknown'})`))
    })
  })

  return ready
}

export async function createOpenCodeSession(input) {
  const headers = { 'content-type': 'application/json' }
  const password = input.env.OPENCODE_SERVER_PASSWORD
  if (password) {
    const username = input.env.OPENCODE_SERVER_USERNAME || 'opencode'
    headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
  }
  const response = await input.fetchImpl(`${input.serverUrl}/session`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: input.title })
  })
  if (!response.ok) {
    throw new Error(`OpenCode session creation failed with HTTP ${response.status}`)
  }
  const body = await response.json()
  if (!body || typeof body.id !== 'string' || !body.id.trim()) {
    throw new Error('OpenCode session creation returned no session id')
  }
  return body.id
}

export function runOpenCodePrompt(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(input.opencodeBin, buildOpenCodeRunArgs(input), {
      cwd: input.cwd,
      env: input.env,
      stdio: ['ignore', 'inherit', 'inherit']
    })
    const timeoutMs = input.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS
    const killGraceMs = input.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    let timedOut = false
    let forceKillSent = false
    let killTimer
    const timeout = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        forceKillSent = child.kill('SIGKILL')
      }, killGraceMs)
    }, timeoutMs)

    const clearTimers = () => {
      clearTimeout(timeout)
      if (killTimer) clearTimeout(killTimer)
    }

    child.once('error', error => {
      clearTimers()
      reject(error)
    })
    child.once('exit', (exitCode, signal) => {
      clearTimers()
      resolve({ child, exitCode, signal, timedOut, forceKillSent, timeoutMs, killGraceMs })
    })
    input.onSpawn?.(child)
  })
}

export async function updateCodorqAdapterStatus(input) {
  if (!input.codorqAgentId || !input.statusUrl || input.statusUrl === 'off') {
    return { ok: false, skipped: true }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS)
  try {
    const response = await input.fetchImpl(input.statusUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        agentId: input.codorqAgentId,
        metadata: {
          activityState: input.activityState,
          activityReason: input.reason,
          activityUpdatedAt: new Date().toISOString(),
          blockedReason: input.activityState === 'blocked' ? input.reason : null,
          openCodeTerminalMode: 'linear',
          adapterTransportStatus: input.transportStatus,
          adapterOpenCodeSessionId: input.openCodeSessionId,
          adapterStatePath: input.statePath,
          contextManagementStatus: CONTEXT_MANAGEMENT_STATUS,
          contextManagementReason: CONTEXT_MANAGEMENT_REASON
        }
      })
    })
    if (!response.ok) {
      return { ok: false, status: response.status, error: `HTTP ${response.status}` }
    }
    return { ok: true, status: response.status }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timeout)
  }
}

function sanitizeStateKey(value) {
  const sanitized = String(value || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return sanitized || 'opencode'
}

function readPositiveInteger(value, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback
    throw new Error('Expected a positive integer')
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, received: ${value}`)
  }
  return parsed
}
