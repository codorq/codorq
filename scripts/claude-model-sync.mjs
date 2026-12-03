#!/usr/bin/env node
// Keeps the registered model of a Claude identity equal to the model the session runs now.
//
// SessionStart registers the model the session began with. A later /model switch changes what
// the session runs without any hook event that names the new model, so the roster kept the old
// model and capability tier (task b45211a8). The Stop event carries the transcript path, whose
// newest assistant message names the live model; this runs there and updates the identity only
// when that model differs from the one already applied.
//
// Best-effort: an unresolvable identity, a missing build or a failed update leaves the roster
// as it was and is retried on the next turn.

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { resolveAgentId } from './lib/resolve-agent-id.mjs'
import { readClaudeTranscriptModel } from './lib/claude-model.mjs'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const distEntry = process.env.CODORQ_MODEL_SYNC_DIST || join(rootDir, 'dist', 'index.js')
const channelStateDir = process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state')
// Not channel-state: every *.json there is read as a presence claim, and a marker there gave each
// synced Claude agent a second claim, making it duplicate_identity (task b45211a8).
const stateDir = process.env.CODORQ_MODEL_SYNC_STATE_DIR || join(dirname(channelStateDir), 'model-sync')
const sanitize = (value) => String(value).replace(/[^a-zA-Z0-9._-]/g, '_')

function readPayload() {
  try {
    const raw = readFileSync(0, 'utf-8')
    return raw.trim() ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

function readApplied(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'))?.model || null
  } catch {
    return null
  }
}

function main() {
  const payload = readPayload()
  const sessionId = payload?.session_id || payload?.sessionId || process.env.CODORQ_SESSION_ID
  if (!sessionId || !existsSync(distEntry)) return
  const liveModel = readClaudeTranscriptModel(payload?.transcript_path || payload?.transcriptPath)
  if (!liveModel) return

  const markerName = `${sanitize(`claude-model-${sessionId}`)}.json`
  try {
    rmSync(join(channelStateDir, markerName), { force: true })
  } catch {}
  const appliedPath = join(stateDir, markerName)
  if (readApplied(appliedPath) === liveModel) return

  // The session's own state file names the identity this session registered; the launch
  // environment can carry a retired id after a same-pane reclaim.
  const agentId = resolveAgentId(undefined, 'claude', undefined, sessionId)
  if (!agentId) return

  const result = spawnSync(process.execPath, [
    distEntry, 'agent-update', '--id', agentId, '--model', liveModel, '--model-source', 'transcript'
  ], { cwd: rootDir, env: process.env, encoding: 'utf-8' })
  if ((result?.status ?? 1) !== 0) return

  mkdirSync(stateDir, { recursive: true })
  writeFileSync(appliedPath, JSON.stringify({ model: liveModel, agentId, appliedAt: new Date().toISOString() }))
}

main()
