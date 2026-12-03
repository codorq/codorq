import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repoRoot = new URL('..', import.meta.url).pathname
const activityScript = join(repoRoot, 'scripts', 'claude-turn-activity.mjs')

function runStopFailureHook(sessionId: string, activityDir: string, paneId = '%9') {
  return spawnSync('bash', [join(repoRoot, 'scripts', 'hooks', 'claude-stop-failure.sh')], {
    encoding: 'utf8',
    input: JSON.stringify({ session_id: sessionId, hook_event_name: 'StopFailure', error: 'unknown' }),
    env: { ...process.env, TMUX_PANE: paneId, CODORQ_TURN_ACTIVITY_DIR: activityDir }
  })
}

function runActivity(mode: string, sessionId: string, activityDir: string, paneId = '%9') {
  return spawnSync(process.execPath, [activityScript, '--mode', mode], {
    encoding: 'utf8',
    input: JSON.stringify({ session_id: sessionId }),
    env: { ...process.env, TMUX_PANE: paneId, CODORQ_TURN_ACTIVITY_DIR: activityDir }
  })
}

test('Claude turn activity is pane-scoped and an old Stop cannot clear a newer turn', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-claude-activity-'))
  const activityDir = join(root, 'state')
  const marker = join(activityDir, 'pane-%9.json')
  try {
    assert.equal(runActivity('prompt', 'session-old', activityDir).status, 0)
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).state, 'active')

    assert.equal(runActivity('prompt', 'session-new', activityDir).status, 0)
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).sessionId, 'session-new')

    assert.equal(runActivity('stop', 'session-old', activityDir).status, 0)
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).sessionId, 'session-new')

    assert.equal(runActivity('stop', 'session-new', activityDir).status, 0)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('StopFailure retires its own session marker but not a newer session on the same pane', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-claude-activity-stop-failure-'))
  const activityDir = join(root, 'state')
  const marker = join(activityDir, 'pane-%9.json')
  try {
    assert.equal(runActivity('prompt', 'session-new', activityDir).status, 0)
    assert.equal(runStopFailureHook('session-old', activityDir).status, 0)
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).sessionId, 'session-new')

    assert.equal(runStopFailureHook('session-new', activityDir).status, 0)
    assert.equal(existsSync(marker), false)
    assert.equal(runStopFailureHook('session-new', activityDir).status, 0, 'a repeat is harmless')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SessionStart and SessionEnd retire stale activity for the current pane', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-claude-activity-lifecycle-'))
  const activityDir = join(root, 'state')
  const marker = join(activityDir, 'pane-%9.json')
  try {
    assert.equal(runActivity('prompt', 'session-old', activityDir).status, 0)
    assert.equal(runActivity('session-start', 'session-new', activityDir).status, 0)
    assert.equal(existsSync(marker), false)

    assert.equal(runActivity('prompt', 'session-new', activityDir).status, 0)
    assert.equal(runActivity('session-end', 'session-new', activityDir).status, 0)
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude lifecycle hooks mark prompt activity and clear it at Stop/session boundaries', () => {
  const wiring = readFileSync(join(repoRoot, 'src/hooks/wiring.ts'), 'utf8')
  const promptHook = readFileSync(join(repoRoot, 'scripts/hooks/claude-user-prompt-submit.sh'), 'utf8')
  const startHook = readFileSync(join(repoRoot, 'scripts/hooks/claude-session-start.sh'), 'utf8')
  const stopHook = readFileSync(join(repoRoot, 'scripts/hooks/claude-post-response.sh'), 'utf8')
  const stopFailureHook = readFileSync(join(repoRoot, 'scripts/hooks/claude-stop-failure.sh'), 'utf8')
  const endHook = readFileSync(join(repoRoot, 'scripts/hooks/claude-session-end.sh'), 'utf8')

  assert.match(wiring, /event: 'UserPromptSubmit', command: join\(hooksDir, 'claude-user-prompt-submit\.sh'\)/)
  assert.match(wiring, /event: 'Stop', command: join\(hooksDir, 'claude-post-response\.sh'\)/)
  assert.match(wiring, /event: 'StopFailure', command: join\(hooksDir, 'claude-stop-failure\.sh'\)/)
  assert.match(promptHook, /claude-turn-activity\.mjs" --mode prompt/)
  assert.match(startHook, /claude-turn-activity\.mjs" --mode session-start/)
  assert.match(stopHook, /claude-turn-activity\.mjs" --mode stop/)
  assert.match(stopFailureHook, /claude-turn-activity\.mjs" --mode stop/)
  assert.match(endHook, /claude-turn-activity\.mjs" --mode session-end/)
})
