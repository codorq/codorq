#!/usr/bin/env node
import {
  existsSync,
  readdirSync,
  readFileSync
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readChannelStateCandidates } from './lib/channel-state-candidates.mjs'
import { resolveCurrentTmuxPane } from './lib/current-tmux-pane.mjs'
import { reconcileAgentIdWithPaneEvidence } from './lib/resolve-agent-id.mjs'
import { ensurePrivateInboxDirectory, writePrivateInboxState } from './lib/private-inbox-files.mjs'

const args = process.argv.slice(2)
const agent = normalizeAgent(readFlag(args, '--agent') || process.env.MEMORY_START_AGENT || '')
if (!agent) process.exit(0)

const maintenance = args.includes('--maintenance') || process.env.CODORQ_MAINTENANCE === 'true'
const maxRaw = Number(readFlag(args, '--max') || process.env.CODORQ_CHANNEL_INBOX_PRINT_MAX || '8')
const max = Number.isFinite(maxRaw) && maxRaw >= 0 ? Math.floor(maxRaw) : 8
const backlogLimitRaw = Number(
  readFlag(args, '--backlog-limit')
    || process.env.CODORQ_CHANNEL_INBOX_BACKLOG_PRINT_LIMIT
    || String(max)
)
const backlogLimit = Number.isFinite(backlogLimitRaw) && backlogLimitRaw >= 0
  ? Math.floor(backlogLimitRaw)
  : max
const silent = args.includes('--silent') || process.env.CODORQ_CHANNEL_INBOX_SILENT === 'true'
const inboxDir = process.env.CODORQ_CHANNEL_INBOX_DIR
  || join(homedir(), '.codorq', 'channel-inbox')
const stateDir = join(inboxDir, 'state')
const ownAgentId = resolveOwnAgentId()
// Sibling panes of the same family must not share one offsets file: the stale-key prune
// below would drop each other's read positions and re-deliver already-read messages.
const checkpointPath = join(
  stateDir,
  ownAgentId
    ? `${sanitize(agent)}-${sanitize(ownAgentId)}.offsets.json`
    : `${sanitize(agent)}.offsets.json`
)
const timeoutMs = Number(process.env.CODORQ_PRECOMPACT_TIMEOUT_MS || (maintenance ? '4000' : '0'))

if (timeoutMs > 0) {
  setTimeout(() => {
    process.exit(0)
  }, timeoutMs).unref()
}

if (!existsSync(inboxDir)) process.exit(0)
try {
  ensurePrivateInboxDirectory(inboxDir)
  ensurePrivateInboxDirectory(stateDir)
} catch (err) {
  console.error(`[WARNING] Failed to secure channel inbox state directory: ${err.message}`)
  process.exitCode = 1
  process.exit()
}

// A prefix match over the family name reads every sibling Claude pane's inbox, which
// re-delivers lead- and agent-addressed posts to agents they were never addressed to.
// With a resolved identity, read exactly this agent's own file plus the shared family
// file; without one, fall back to the prefix scan so an unbound pane still sees mail.
const files = readdirSync(inboxDir)
  .filter((file) => file.endsWith('.jsonl'))
  .filter((file) => (
    ownAgentId
      ? file === `${sanitize(agent)}.jsonl` || file === `${sanitize(agent)}-${sanitize(ownAgentId)}.jsonl`
      : file.startsWith(`${sanitize(agent)}`)
  ))
  .sort()

if (files.length === 0) process.exit(0)

const checkpoints = readCheckpoints(checkpointPath)
let dirty = false
const fresh = []

for (const file of files) {
  const path = join(inboxDir, file)
  const lines = readLines(path)
  if (!lines) continue

  const previous = clampOffset(checkpoints[file], lines.length)
  for (let index = previous; index < lines.length; index += 1) {
    const parsed = parseJson(lines[index])
    if (!parsed || typeof parsed !== 'object') continue
    fresh.push(parsed)
  }

  if (previous !== lines.length) {
    checkpoints[file] = lines.length
    dirty = true
  }
}

for (const key of Object.keys(checkpoints)) {
  if (!files.includes(key)) {
    delete checkpoints[key]
    dirty = true
  }
}

if (dirty) {
  try {
    writePrivateInboxState(checkpointPath, JSON.stringify(checkpoints, null, 2))
  } catch (err) {
    console.error(`[WARNING] Failed to write private channel inbox checkpoint: ${err.message}`)
    process.exitCode = 1
    process.exit()
  }
}

if (fresh.length === 0) {
  process.exit(0)
}

if (silent || max === 0 || backlogLimit === 0) {
  process.exit(0)
}

const sorted = fresh
  .filter((entry) => typeof entry.timestamp === 'string')
  .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))

const total = sorted.length
const displayTotal = Math.min(total, backlogLimit)
const shown = displayTotal > 0 ? sorted.slice(-Math.min(max, displayTotal)) : []

const prefix = maintenance ? '[Maintenance] ' : '[Codorq Inbox] '
if (shown.length === 0) {
  console.log(`${prefix}caught up ${total} unread message(s) for ${agent}; details suppressed.`)
  process.exit(0)
}

const countLabel = total > displayTotal
  ? `${shown.length} recent of ${total} unread`
  : `${shown.length} new`

console.log(`${prefix}${countLabel} message(s) for ${agent}.`) // intentional stdout for hook context
for (const entry of shown) {
  const ts = formatTimestamp(entry.timestamp)
  const topic = typeof entry.topic === 'string' ? entry.topic : 'unknown-topic'
  const sender = typeof entry.sender === 'string' && entry.sender.trim() ? entry.sender.trim() : 'unknown'
  const summary = summarize(entry)
  console.log(`- [${ts}] ${topic} | ${sender} | ${summary}`)
}
if (total > shown.length) {
  console.log(`- ... ${total - shown.length} older unread message(s) marked read`) // concise tail
}

process.exit(0)

function summarize(entry) {
  const candidates = []
  const parsed = parseObject(entry.parsed)
  if (parsed) {
    for (const key of ['event', 'taskId', 'status', 'note']) {
      const value = parsed[key]
      if (typeof value === 'string' && value.trim()) {
        candidates.push(`${key}=${value.trim()}`)
      }
    }
  }

  if (candidates.length > 0) {
    return clip(candidates.join(' | '), 180)
  }

  if (typeof entry.message === 'string' && entry.message.trim()) {
    return clip(oneLine(entry.message), 180)
  }

  return 'message'
}

function formatTimestamp(raw) {
  const date = new Date(String(raw || ''))
  if (Number.isNaN(date.getTime())) return String(raw || 'n/a')
  return date.toLocaleString()
}

function oneLine(input) {
  return String(input || '').replace(/\s+/g, ' ').trim()
}

function clip(input, maxLen) {
  if (input.length <= maxLen) return input
  return `${input.slice(0, Math.max(0, maxLen - 3))}...`
}

function parseObject(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return input
}

function readCheckpoints(path) {
  if (!existsSync(path)) return {}
  const parsed = parseJson(readFileSync(path, 'utf-8'))
  if (!parsed || typeof parsed !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(parsed)) {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric >= 0) {
      out[key] = Math.floor(numeric)
    }
  }
  return out
}

function clampOffset(raw, max) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return 0
  const rounded = Math.floor(value)
  return rounded <= max ? rounded : max
}

function readLines(path) {
  try {
    const text = readFileSync(path, 'utf-8')
    return text.split('\n').map((line) => line.trim()).filter(Boolean)
  } catch {
    return null
  }
}

function parseJson(input) {
  if (typeof input !== 'string' || !input.trim()) return null
  try {
    return JSON.parse(input)
  } catch {
    return null
  }
}

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

function normalizeAgent(raw) {
  const value = String(raw || '').trim().toLowerCase()
  if (!value) return ''
  if (value === 'claudecode') return 'claude'
  if (value === 'openaicodex') return 'codex'
  if (value === 'geminicli' || value === 'agy' || value === 'antigravitycli') return 'antigravity'
  return value
}

function sanitize(input) {
  return String(input || '').replace(/[^a-zA-Z0-9._-]/g, '_')
}

// A pane's baked-in CODORQ_AGENT_ID can name a prior occupant after a same-pane reclaim,
// so live channel-state claims for this exact pane outrank it (same reconciliation the
// session-start summary uses).
function resolveOwnAgentId() {
  const explicit = readFlag(args, '--agent-id') || process.env.CODORQ_AGENT_ID || null
  const envAgentId = typeof explicit === 'string' && explicit.trim() ? explicit.trim() : null
  if (!process.env.TMUX && !process.env.TMUX_PANE) return envAgentId
  const tmuxPane = resolveCurrentTmuxPane({ spawnSync })
  if (!tmuxPane) return envAgentId
  const candidates = readChannelStateCandidates({
    stateDir: process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state'),
    familyHint: agent
  })
  return reconcileAgentIdWithPaneEvidence(envAgentId, candidates, { tmuxPane }).agentId || null
}
