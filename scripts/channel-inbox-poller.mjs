#!/usr/bin/env node
import {
  existsSync,
  readFileSync,
  readdirSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { clearDaemonLiveness, writeDaemonLiveness } from './lib/daemon-liveness.mjs'
import { appendPrivateInboxRecord, ensurePrivateInboxDirectory, writePrivateInboxState } from './lib/private-inbox-files.mjs'

const args = process.argv.slice(2)
const agent = normalizeAgent(readFlag(args, '--agent') || process.env.MEMORY_START_AGENT || '')
if (!agent) process.exit(0)

const workspaceIdRaw = readFlag(args, '--workspace')
  || process.env.CODORQ_WORKSPACE_ID
  || ''
const workspaceId = typeof workspaceIdRaw === 'string' ? workspaceIdRaw.trim() : ''

const agentId = readNonEmpty(readFlag(args, '--agent-id')) || readNonEmpty(process.env.CODORQ_AGENT_ID)
const roles = parseRoles(readFlag(args, '--roles') || process.env.CODORQ_AGENT_ROLES || '')

const inboxMode = readFlag(args, '--mode') || process.env.CODORQ_CHANNEL_INBOX_MODE || (workspaceId ? 'workspace' : 'global')

const watchPid = parsePid(readFlag(args, '--watch-pid'))
// Same ps-free ownership evidence as the heartbeat daemon: this process is reaped by the same
// loop, so without a record of its own it stays unprovable wherever ps is denied (finding eaa8df88).
const livenessPath = readFlag(args, '--liveness-path')
const intervalRaw = Number(
  readFlag(args, '--interval-ms')
  || process.env.CODORQ_CHANNEL_INBOX_POLL_INTERVAL_MS
  || '15000'
)
const intervalMs = Number.isFinite(intervalRaw) && intervalRaw >= 500
  ? Math.floor(intervalRaw)
  : 15_000

const historyDir = (
  readFlag(args, '--history-dir')
  || process.env.CODORQ_CHANNEL_HISTORY_DIR
  || join(homedir(), '.codorq', 'channel-events')
).trim()

const inboxDir = process.env.CODORQ_CHANNEL_INBOX_DIR
  || join(homedir(), '.codorq', 'channel-inbox')
const topicFilterRaw = readFlag(args, '--topics')
  || process.env.CODORQ_CHANNEL_INBOX_TOPICS
  || ''
const topicFilter = parseTopicFilter(topicFilterRaw)

// An agent-scoped inbox is what makes lead-addressed and agent-addressed routing real: a
// family-shared claude.jsonl is read by every Claude pane, so a lead post landing in it is a
// post delivered to every worker regardless of how the relevance predicate filtered it.
const inboxKey = agentId ? `${sanitize(agent)}-${sanitize(agentId)}` : sanitize(agent)
const outPath = readFlag(args, '--out-path')
  || join(inboxDir, `${inboxKey}.jsonl`)
const cursorPath = readFlag(args, '--cursor-path')
  || join(inboxDir, 'state', `${inboxKey}.cursor.json`)

ensurePrivateInboxDirectory(dirname(outPath))
ensurePrivateInboxDirectory(dirname(cursorPath))

let stopped = false
let cursor = readCursor(cursorPath)

const runOnce = args.includes('--once')

process.on('SIGINT', stop)
process.on('SIGTERM', stop)

if (runOnce) {
  await poll()
  process.exit(0)
} else {
  void poll()
  const timer = setInterval(() => {
    void poll()
  }, intervalMs)
  timer.unref()
}

async function poll() {
  if (stopped) return
  if (watchPid && !isPidAlive(watchPid)) {
    stop()
    return
  }
  writeDaemonLiveness(livenessPath, { pid: process.pid, role: 'inbox-poller' })
  if (!existsSync(historyDir)) return

  const files = readdirSync(historyDir)
    .filter((file) => file.endsWith('.jsonl'))
    .sort()

  if (files.length === 0) return

  let dirty = false
  const existing = new Set(files)

  for (const key of Object.keys(cursor.files)) {
    if (!existing.has(key)) {
      delete cursor.files[key]
      dirty = true
    }
  }

  for (const file of files) {
    const path = join(historyDir, file)
    const text = readText(path)
    if (text === null) continue
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    const previous = clampLineCount(cursor.files[file], lines.length)

    for (let index = previous; index < lines.length; index += 1) {
      const parsed = parseJson(lines[index])
      const message = parseChannelMessage(parsed)
      if (!message) continue
      if (topicFilter.size > 0 && !topicFilter.has(message.topic)) continue
      if (!isRelevantForAgent(message, agent)) continue
      appendInboxRecord(outPath, {
        capturedAt: new Date().toISOString(),
        agent,
        topic: message.topic,
        sender: message.sender || null,
        timestamp: message.timestamp,
        message: message.message,
        metadata: message.metadata || undefined,
        parsed: message.parsed || undefined
      })
    }

    if (previous !== lines.length) {
      cursor.files[file] = lines.length
      dirty = true
    }
  }

  if (dirty) {
    writeCursor(cursorPath, cursor)
  }
}

function appendInboxRecord(path, record) {
  appendPrivateInboxRecord(path, `${JSON.stringify(record)}\n`)
}

function parseChannelMessage(input) {
  if (!input || typeof input !== 'object') return null
  if (input.type !== 'message') return null
  if (typeof input.topic !== 'string' || !input.topic.trim()) return null
  if (typeof input.timestamp !== 'string' || !input.timestamp.trim()) return null

  const metadata = parseObject(input.metadata)
  const parsedMessage = parseJson(String(input.message || '').trim())
  const parsedPayload = parseObject(parsedMessage)

  return {
    topic: input.topic.trim(),
    sender: typeof input.sender === 'string' ? input.sender.trim() : null,
    timestamp: input.timestamp.trim(),
    message: typeof input.message === 'string' ? input.message : String(input.message || ''),
    metadata,
    parsed: parsedPayload
  }
}

// ...
function isRelevantForAgent(message, agentKey) {
  const metadataEvent = typeof message.metadata?.event === 'string'
    ? message.metadata.event
    : ''

  if (
    message.sender === 'codorq'
    && (metadataEvent === 'agent_registered' || metadataEvent === 'agent_unregistered')
  ) {
    return false
  }

  const targets = new Set()
  collectTargets(targets, message.metadata)
  collectTargets(targets, message.parsed)

  if (inboxMode === 'workspace' && workspaceId) {
    if (!message.topic.startsWith(`workspace/${workspaceId}/`) && message.topic !== `workspace/${workspaceId}`) {
      return false
    }
  }

  // The topic is the address. A post on workspace/<ws>/lead or workspace/<ws>/agent/<id> was
  // addressed to one recipient, so an absent recipient key in the payload must not be read as
  // "relevant to everyone" — that fallback is what fanned integrity-guard chatter, whose payloads
  // carry only {event, taskId, ...}, into every family inbox.
  const audience = classifyTopicAudience(message.topic)
  const audienceMatches = audience.kind === 'broadcast'
    || (audience.kind === 'lead' && roles.has('lead'))
    || (audience.kind === 'agent' && addressesThisAgent(audience.agentId, agentKey))

  if (targets.size === 0) {
    return audienceMatches
  }

  // Only a broadcast lane may match on the family token in the topic: on
  // workspace/<ws>/agent/<agentId> that token names the addressee, not the reader.
  if (audienceMatches && topicContainsAgent(message.topic, agentKey)) {
    return true
  }

  const aliases = aliasesForAgent(agentKey)
  for (const target of targets) {
    const normalized = normalizeIdentity(target)
    if (!normalized) continue
    if (normalized === 'all' || normalized === 'everyone' || normalized === 'any') return true
    for (const alias of aliases) {
      if (normalized === alias) return true
      if (normalized.startsWith(`${alias}#`)) return true
      if (normalized.startsWith(`${alias}-`)) return true
    }
  }

  return false
}

// workspace/<ws>/lead is lead-only, workspace/<ws>/agent/<agentId> is that agent only, and
// everything else (workspace/<ws>, workspace/<ws>/tasks, agents/presence, operator broadcasts)
// keeps the previous audience rules so genuine all-agents posts still reach everyone.
function classifyTopicAudience(topic) {
  const segments = String(topic || '').split('/').filter(Boolean)
  if (segments[0] !== 'workspace' || segments.length < 3) return { kind: 'broadcast' }
  if (segments.length === 3 && segments[2] === 'lead') return { kind: 'lead' }
  if (segments.length >= 4 && segments[2] === 'agent') {
    return { kind: 'agent', agentId: segments.slice(3).join('/') }
  }
  return { kind: 'broadcast' }
}

// With a known backend agent id the match is exact. Without one the poller only knows its family,
// so it falls back to the family token the topic carries (claude-<ws>-<n>) rather than dropping
// agent-addressed posts a pane would otherwise never see.
function addressesThisAgent(topicAgentId, agentKey) {
  const target = normalizeIdentity(topicAgentId)
  if (!target) return false
  if (agentId) return target === normalizeIdentity(agentId)
  for (const alias of aliasesForAgent(agentKey)) {
    if (target === alias || target.startsWith(`${alias}-`) || target.startsWith(`${alias}#`)) return true
  }
  return false
}

function parseRoles(raw) {
  return new Set(
    String(raw || '')
      .split(',')
      .map((role) => role.trim().toLowerCase())
      .filter(Boolean)
  )
}

function readNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function collectTargets(out, input) {
  if (!input || typeof input !== 'object') return
  const keys = [
    'to',
    'target',
    'agent',
    'agents',
    'assignee',
    'assignees',
    'ownerAgent',
    'owner',
    'mention',
    'mentions'
  ]

  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) {
      out.add(value.trim())
      continue
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string' && entry.trim()) {
          out.add(entry.trim())
        }
      }
    }
  }
}

function topicContainsAgent(topic, agentKey) {
  const normalizedTopic = topic.toLowerCase()
  return normalizedTopic.includes(`/${agentKey}`)
    || normalizedTopic.endsWith(`:${agentKey}`)
    || normalizedTopic.endsWith(`-${agentKey}`)
}

function aliasesForAgent(agentKey) {
  switch (agentKey) {
    case 'claude':
      return ['claude', 'claudecode']
    case 'codex':
      return ['codex', 'openaicodex']
    case 'antigravity':
      return ['antigravity', 'agy', 'antigravitycli']
    default:
      return [agentKey]
  }
}

function parseTopicFilter(raw) {
  if (!raw || typeof raw !== 'string') return new Set()
  const entries = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return new Set(entries)
}

function normalizeAgent(raw) {
  const value = String(raw || '').trim().toLowerCase()
  if (!value) return ''
  if (value === 'claudecode') return 'claude'
  if (value === 'openaicodex') return 'codex'
  if (value === 'geminicli' || value === 'agy' || value === 'antigravitycli') return 'antigravity'
  return value
}

function normalizeIdentity(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9#-]+/g, '')
}

function readCursor(path) {
  if (!existsSync(path)) return { files: {} }
  const parsed = parseJson(readText(path))
  if (!parsed || typeof parsed !== 'object') return { files: {} }
  const files = parseObject(parsed.files)
  if (!files) return { files: {} }
  const out = {}
  for (const [name, value] of Object.entries(files)) {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric >= 0) {
      out[name] = Math.floor(numeric)
    }
  }
  return { files: out }
}

function writeCursor(path, value) {
  writePrivateInboxState(path, JSON.stringify(value, null, 2))
}

function clampLineCount(raw, max) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return 0
  const rounded = Math.floor(value)
  return rounded <= max ? rounded : max
}

function parseObject(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return input
}

function parseJson(input) {
  if (typeof input !== 'string' || !input.trim()) return null
  try {
    return JSON.parse(input)
  } catch {
    return null
  }
}

function readText(path) {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return null
  }
}

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

function parsePid(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 1) return null
  return Math.floor(value)
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function sanitize(input) {
  return String(input || '').replace(/[^a-zA-Z0-9._-]/g, '_')
}

function stop() {
  if (stopped) return
  stopped = true
  clearDaemonLiveness(livenessPath)
  process.exit(0)
}
