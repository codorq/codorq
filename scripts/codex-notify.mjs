#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveCurrentTmuxPane } from './lib/current-tmux-pane.mjs'
import { resolveCodexProfile } from './lib/codex-model.mjs'
import {
  buildNotifyGateReceipt,
  classifyPresenceChildResult,
  resolveNotifyReceiptDir,
  resolveRootOrigin,
  resolveSourceFingerprint,
  writeNotifyGateReceipt
} from './lib/codex-notify-receipt.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = join(__dirname, '..')

const sessionPresenceScript = join(__dirname, 'session-channel-presence.mjs')
const inboxCheckScript = join(__dirname, 'channel-inbox-check.mjs')
const contextMeasurementScript = join(__dirname, 'context-measurement-heartbeat.mjs')
const conversationCaptureScript = join(__dirname, 'conversation-capture-hook.mjs')
const stateDir = process.env.CODORQ_CHANNEL_STATE_DIR
  || join(homedir(), '.codorq', 'channel-state')
const rootOrigin = resolveRootOrigin(process.env)
const receiptDir = resolveNotifyReceiptDir(stateDir, process.env)
const sourceFingerprint = resolveSourceFingerprint(__filename)
const distEntry = join(rootDir, 'dist', 'index.js')

if (process.env.DEBUG_NOTIFY) {
  console.log('DEBUG: rootDir:', rootDir)
  console.log('DEBUG: distEntry:', distEntry)
  console.log('DEBUG: exists:', existsSync(distEntry))
}

const parentPid = Number.isFinite(process.ppid) && process.ppid > 1
  ? Math.floor(process.ppid)
  : null

let payload = null
const argPayload = process.argv.slice(2).find(arg => arg.trim().startsWith('{'))
if (argPayload) {
  payload = parseMaybeJson(argPayload)
}
if (!payload) {
  const rawStdin = await readStdin()
  payload = parseMaybeJson(rawStdin)
}
const type = pickString(payload, ['type', 'event', 'action'])
const isPostTurn = type === 'agent-turn-complete' || type === 'turn-complete'
const sessionSource = isPostTurn ? 'post-response' : 'startup'
const trustworthyPid = isPostTurn ? null : parentPid
const projectPath = (
  pickString(payload, ['projectPath', 'project_path', 'cwd', 'workspace'])
  || process.env.PWD
  || process.cwd()
).trim()
const sessionId = (
  pickString(payload, ['thread-id', 'sessionId', 'session_id', 'conversationId', 'conversation_id'])
  || `codex-${parentPid || 'session'}`
).trim()
const { model, effortLevel } = resolveCodexProfile({
  sessionId,
  payloadModel: pickString(payload, ['model', 'agentModel', 'agent_model', 'selectedModel', 'selected_model']),
  payloadEffort: pickString(payload, ['effortLevel', 'effort', 'reasoning_effort']),
  envModel: readEnvString('CODORQ_CODEX_AGENT_MODEL') || readEnvString('CODORQ_AGENT_MODEL') || readEnvString('ASSISTANT_AGENT_MODEL')
})
const tmuxBin = process.env.CODORQ_SESSION_PRESENCE_TMUX || 'tmux'
const primaryPaneId = resolveCurrentTmuxPane({ tmuxBin, spawnSync, allowMissingTmuxEnv: true }) || null
// A Codex TUI attached to the shared app-server daemon runs its turns, and so this notify, inside
// the daemon: the ancestry ends at launchd and the env belongs to whichever pane started the daemon.
// No evidence ties the thread back to its pane, so name the cause instead of guessing (task bf37e5ff).
const primaryPaneReason = primaryPaneId ? null : (spawnedBySharedCodexDaemon() ? 'shared_app_server_daemon' : null)
const workspaceId = readEnvString('CODORQ_WORKSPACE_ID')
const roles = parseCsvEnv('CODORQ_AGENT_ROLES', 'CODORQ_AGENT_ROLE')
const metadata = {
  projectPath,
  source: `codex-notify-${sessionSource}`,
  ...(effortLevel ? { effortLevel } : {})
}

mkdirSync(stateDir, { recursive: true })
if (!isPostTurn) {
  ensureDurableSession(sessionId, projectPath)
}
if (workspaceId && roles.length > 0 && !isPostTurn) {
  ensureWorkspaceAgentRegistration({ workspaceId, sessionId, roles, metadata, model, primaryPaneId })
}

// A daemon-owned notify cannot establish terminal identity or restart pane presence.
// Thread-only measurement below may still record telemetry for an already-live binding.
if (!primaryPaneId) {
  const reason = primaryPaneReason || 'missing_pane_evidence'
  console.error(`[codex-notify] presence_skipped: ${reason}; no verified pane, no agent registration or presence restart`)
  const receipt = buildNotifyGateReceipt({
    stage: 'pane_gate',
    status: 'skipped',
    reason,
    primaryPaneId: null,
    stateDir,
    sessionId,
    rootOrigin,
    sourceFingerprint
  })
  writeNotifyGateReceipt(receipt, { receiptDir, sessionId })
} else if (!existsSync(sessionPresenceScript)) {
  const receipt = buildNotifyGateReceipt({
    stage: 'presence_child',
    status: 'skipped',
    reason: 'presence_script_missing',
    primaryPaneId,
    stateDir,
    sessionId,
    rootOrigin,
    sourceFingerprint
  })
  writeNotifyGateReceipt(receipt, { receiptDir, sessionId })
} else {
  mkdirSync(stateDir, { recursive: true })
  const presenceArgs = [
    sessionPresenceScript,
    '--agent',
    'codex',
    '--mode',
    'start'
  ]
  if (trustworthyPid) {
    presenceArgs.push('--watch-pid', String(trustworthyPid))
  }
  const presencePayload = {
    source: sessionSource,
    sessionId,
    pid: trustworthyPid,
    projectPath,
    workspaceId,
    model,
    effortLevel
  }
  const presenceResult = spawnSync(
    process.execPath,
    presenceArgs,
    {
      cwd: rootDir,
      env: process.env,
      input: JSON.stringify(presencePayload),
      encoding: 'utf-8'
    }
  )
  const childOutcome = classifyPresenceChildResult(presenceResult)
  const receipt = buildNotifyGateReceipt({
    stage: 'presence_child',
    status: childOutcome.status,
    reason: childOutcome.reason,
    primaryPaneId,
    stateDir,
    sessionId,
    rootOrigin,
    sourceFingerprint,
    childResult: childOutcome
  })
  writeNotifyGateReceipt(receipt, { receiptDir, sessionId })
}

if (isPostTurn && existsSync(contextMeasurementScript)) {
  spawnSync(process.execPath, [contextMeasurementScript, '--agent', 'codex'], {
    cwd: rootDir,
    env: process.env,
    input: JSON.stringify({ ...payload, 'thread-id': sessionId, tmuxPane: primaryPaneId, tmuxPaneReason: primaryPaneReason, workspaceId }),
    encoding: 'utf-8',
    timeout: 25000
  })
}

// Mirror the turn into the conversation view. The installed notify is the only Codex hook, so
// without this the lead's prose was never captured and the Operator <-> Lead view stayed empty
// (task fa1eebf3). The hook bounds its own capture time and swallows every failure.
if (isPostTurn && existsSync(conversationCaptureScript)) {
  spawnSync(process.execPath, [conversationCaptureScript, '--agent', 'codex'], {
    cwd: rootDir,
    env: process.env,
    input: JSON.stringify({ ...payload, 'thread-id': sessionId, cwd: projectPath, tmuxPane: primaryPaneId, tmuxPaneReason: primaryPaneReason }),
    encoding: 'utf-8',
    timeout: 15000
  })
}

if (existsSync(inboxCheckScript)) {
  spawnSync(
    process.execPath,
    [
      inboxCheckScript,
      '--agent',
      'codex',
      '--max',
      String(process.env.CODORQ_CHANNEL_INBOX_PRINT_MAX || '8')
    ],
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    }
  )
}

process.exit(0)

function parseMaybeJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf-8').trim()
}

function pickString(input, keys) {
  if (!input || typeof input !== 'object') return null
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

function sanitize(input) {
  return String(input || '').replace(/[^a-zA-Z0-9._-]/g, '_')
}

function spawnedBySharedCodexDaemon() {
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf-8', timeout: 2000 })
  if ((result?.status ?? 1) !== 0) return false
  const processes = new Map()
  for (const line of String(result.stdout || '').split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
    if (match) processes.set(Number(match[1]), { ppid: Number(match[2]), command: match[3] })
  }
  let cursor = process.pid
  for (let depth = 0; cursor > 1 && depth < 64; depth += 1) {
    const entry = processes.get(cursor)
    if (!entry) return false
    if (/(?:^|\/)codex app-server\b.*--managed-daemon\b/.test(entry.command)) return true
    cursor = entry.ppid
  }
  return false
}

function readEnvString(key) {
  const value = process.env[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseCsvEnv(...keys) {
  for (const key of keys) {
    const value = process.env[key]
    if (typeof value !== 'string' || !value.trim()) continue
    return value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
  }
  return []
}

function ensureDurableSession(currentSessionId, currentProjectPath) {
  if (!existsSync(distEntry)) return
  const result = spawnSync(
    process.execPath,
    [
      distEntry,
      'save-session',
      '--id',
      currentSessionId,
      '--agent',
      'codex',
      '--project',
      currentProjectPath,
      '--title',
      `Codex session ${currentSessionId}`
    ],
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    }
  )
  if (process.env.DEBUG_NOTIFY) {
    console.log('DEBUG: save-session status:', result.status)
    if (result.stdout) console.log('DEBUG: save-session stdout:', result.stdout)
    if (result.stderr) console.log('DEBUG: save-session stderr:', result.stderr)
  }
}

function ensureWorkspaceAgentRegistration(input) {
  if (!existsSync(distEntry)) return null
  // A resumed thread keeps the session id of the identity it started under; the pane decides.
  const paneConflict = input.primaryPaneId
    ? findPaneOwnershipConflict(input.workspaceId, input.primaryPaneId, input.sessionId)
    : null
  if (paneConflict) {
    console.error(`[codex-notify] pane_identity_conflict: ${paneConflict.message}`)
    return null
  }
  const existing = findRegisteredAgent(input.workspaceId, input.sessionId)
  if (existing?.id) return existing.id
  if (!input.primaryPaneId) {
    console.error(`[codex-notify] registration_skipped: ${primaryPaneReason || 'missing_pane_evidence'}; no active agent for thread ${input.sessionId}`)
    return null
  }

  const registerArgs = [
    distEntry,
    'agent-register',
    '--workspace',
    input.workspaceId,
    '--family',
    'codex',
    '--roles',
    input.roles.join(','),
    '--replace-roles',
    '--session',
    input.sessionId,
    '--metadata',
    JSON.stringify(input.metadata)
  ]
  if (input.model) registerArgs.push('--model', input.model)
  if (input.primaryPaneId) registerArgs.push('--primary-pane-id', input.primaryPaneId)
  const result = spawnSync(
    process.execPath,
    registerArgs,
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    }
  )
  if (process.env.DEBUG_NOTIFY) {
    console.log('DEBUG: agent-register status:', result.status)
    if (result.stdout) console.log('DEBUG: agent-register stdout:', result.stdout)
    if (result.stderr) console.log('DEBUG: agent-register stderr:', result.stderr)
  }
  if ((result.status ?? 1) !== 0) return null
  const parsed = parseMaybeJson((result.stdout || '').trim())
  return typeof parsed?.agent?.id === 'string' && parsed.agent.id ? parsed.agent.id : null
}

function findPaneOwnershipConflict(currentWorkspaceId, paneId, currentSessionId) {
  const result = spawnSync(
    process.execPath,
    [
      distEntry,
      'pane-identity-check',
      '--workspace',
      currentWorkspaceId,
      '--family',
      'codex',
      '--tmux-pane',
      paneId,
      '--session',
      currentSessionId
    ],
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    }
  )
  if ((result.status ?? 1) !== 0) return null
  const parsed = parseMaybeJson((result.stdout || '').trim())
  return parsed?.conflict && typeof parsed.conflict === 'object' ? parsed.conflict : null
}

function findRegisteredAgent(currentWorkspaceId, currentSessionId) {
  if (!existsSync(distEntry)) return null
  const result = spawnSync(
    process.execPath,
    [
      distEntry,
      'workspace-bootstrap',
      '--workspace',
      currentWorkspaceId
    ],
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    }
  )
  if ((result.status ?? 1) !== 0) return null
  const parsed = parseMaybeJson((result.stdout || '').trim())
  const agents = Array.isArray(parsed?.bootstrap?.agents) ? parsed.bootstrap.agents : []
  for (const agent of agents) {
    if (!agent || typeof agent !== 'object') continue
    if (agent.family !== 'codex') continue
    if (agent.status !== 'active') continue
    if (agent.sessionId !== currentSessionId) continue
    return agent
  }
  return null
}
