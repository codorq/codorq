#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const mode = process.argv[process.argv.indexOf('--mode') + 1]
if (!['session-start', 'prompt', 'stop', 'session-end'].includes(mode)) process.exit(0)

let payload
try {
  payload = JSON.parse(readFileSync(0, 'utf8'))
} catch {
  process.exit(0)
}

const paneId = process.env.TMUX_PANE?.trim()
const sessionId = typeof payload?.session_id === 'string'
  ? payload.session_id.trim()
  : typeof payload?.sessionId === 'string'
    ? payload.sessionId.trim()
    : ''
if (!paneId || !/^%\d+$/.test(paneId) || !sessionId) process.exit(0)

const dataDir = process.env.CODORQ_DATA_DIR || join(homedir(), '.codorq')
const activityDir = process.env.CODORQ_TURN_ACTIVITY_DIR || join(dataDir, 'turn-activity')
const statePath = join(activityDir, `pane-${paneId}.json`)

if (mode === 'prompt') {
  try {
    mkdirSync(activityDir, { recursive: true, mode: 0o700 })
    const tempPath = `${statePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tempPath, JSON.stringify({
      schemaVersion: 1,
      paneId,
      sessionId,
      state: 'active',
      startedAt: new Date().toISOString()
    }), { mode: 0o600 })
    renameSync(tempPath, statePath)
  } catch {
    // Prompt hooks are advisory; never block Claude when local activity state cannot be written.
  }
  process.exit(0)
}

try {
  if (mode === 'session-start') {
    unlinkSync(statePath)
  } else {
    const current = JSON.parse(readFileSync(statePath, 'utf8'))
    if (current?.paneId === paneId && current?.sessionId === sessionId) unlinkSync(statePath)
  }
} catch {
  // A missing, unreadable or already-retired marker is harmless during lifecycle cleanup.
}
