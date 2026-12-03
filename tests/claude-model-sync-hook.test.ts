import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readClaudeTranscriptModel } from '../scripts/lib/claude-model.mjs'

// Task b45211a8. SessionStart registers the model a Claude session began with; a /model switch
// afterwards is only visible on the newest assistant message of the transcript. These drive the
// Stop-hook script against a stubbed dist CLI and assert what it does to the registered identity.

const repoRoot = new URL('..', import.meta.url).pathname
const syncScript = join(repoRoot, 'scripts', 'claude-model-sync.mjs')
const SESSION = 'session-model-sync-1'
const AGENT = 'claude-ws-model-sync-1'

const assistant = (model: string) => JSON.stringify({ type: 'assistant', message: { model, content: [] } }) + '\n'
const userLine = JSON.stringify({ type: 'user', message: { content: 'hi' } }) + '\n'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'claude-model-sync-'))
  const log = join(dir, 'invocations.log')
  const stateDir = join(dir, 'state')
  const transcript = join(dir, 'transcript.jsonl')
  const dist = join(dir, 'dist.mjs')
  writeFileSync(dist, [
    "import { appendFileSync } from 'node:fs'",
    `appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')`,
    "process.stdout.write(JSON.stringify({ ok: true, changed: true }))"
  ].join('\n'))
  spawnSync('mkdir', ['-p', stateDir])
  writeFileSync(join(stateDir, `claude-${SESSION}.json`), JSON.stringify({ agentId: AGENT }))
  const run = () => spawnSync(process.execPath, [syncScript], {
    input: JSON.stringify({ session_id: SESSION, transcript_path: transcript }),
    env: { ...process.env, CODORQ_MODEL_SYNC_DIST: dist, CODORQ_CHANNEL_STATE_DIR: stateDir, CODORQ_SESSION_ID: '' },
    encoding: 'utf-8'
  })
  const invocations = () => (existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n').filter(Boolean) : [])
  return { dir, stateDir, transcript, run, invocations }
}

test('the newest assistant model is applied once with its source, not on every turn', () => {
  const s = setup()
  try {
    writeFileSync(s.transcript, userLine + assistant('claude-fable-5-1') + assistant('claude-sonnet-5-5'))
    s.run()
    assert.deepEqual(s.invocations(), [`agent-update --id ${AGENT} --model claude-sonnet-5-5 --model-source transcript`])
    s.run()
    assert.equal(s.invocations().length, 1, 'an unchanged model costs no second update')
  } finally {
    rmSync(s.dir, { recursive: true, force: true })
  }
})

// The applied-model marker is not a presence record, and channel-state counts every record there
// as a presence claim: a marker beside the session's own state file made each synced Claude agent
// duplicate_identity (task b45211a8, live on 9c39418f). It lives in a sibling model-sync directory,
// and the marker older builds wrote into channel-state is removed.
test('the applied-model marker is kept outside channel-state and an old one there is removed', () => {
  const s = setup()
  try {
    const legacy = join(s.stateDir, `claude-model-${SESSION}.json`)
    writeFileSync(legacy, JSON.stringify({ model: 'claude-sonnet-5-5', agentId: AGENT }))
    writeFileSync(s.transcript, assistant('claude-sonnet-5-5'))
    s.run()
    assert.equal(existsSync(legacy), false, 'the legacy marker in channel-state is removed')
    const marker = join(s.dir, 'model-sync', `claude-model-${SESSION}.json`)
    assert.equal(JSON.parse(readFileSync(marker, 'utf-8')).model, 'claude-sonnet-5-5')
    assert.deepEqual(readdirSync(s.stateDir), [`claude-${SESSION}.json`], 'channel-state keeps only the presence record')
    assert.equal(s.invocations().length, 1, 'a legacy marker is not trusted as already applied')
  } finally {
    rmSync(s.dir, { recursive: true, force: true })
  }
})

test('a mid-session switch is applied on the next turn', () => {
  const s = setup()
  try {
    writeFileSync(s.transcript, assistant('claude-fable-5-1'))
    s.run()
    appendFileSync(s.transcript, userLine + assistant('claude-sonnet-5-5'))
    s.run()
    assert.deepEqual(s.invocations().map((line) => line.split(' ')[4]), ['claude-fable-5-1', 'claude-sonnet-5-5'])
  } finally {
    rmSync(s.dir, { recursive: true, force: true })
  }
})

test('a transcript with no real model changes nothing', () => {
  const s = setup()
  try {
    writeFileSync(s.transcript, userLine + assistant('<synthetic>'))
    s.run()
    assert.deepEqual(s.invocations(), [])
  } finally {
    rmSync(s.dir, { recursive: true, force: true })
  }
})

test('the transcript reader skips a partial first line of the tail and synthetic messages', () => {
  const s = setup()
  try {
    writeFileSync(s.transcript, '{"type":"assistant","message":{"mod' + '\n' + assistant('claude-sonnet-5-5') + assistant('<synthetic>'))
    assert.equal(readClaudeTranscriptModel(s.transcript), 'claude-sonnet-5-5')
    assert.equal(readClaudeTranscriptModel(join(s.dir, 'missing.jsonl')), null)
  } finally {
    rmSync(s.dir, { recursive: true, force: true })
  }
})

test('the Stop hook hands its payload to the model sync', () => {
  // The sync is the only path by which a live pane follows /model, so the hook wiring is pinned
  // directly: every script the hook calls is a stub that records it ran and what it was given.
  const dir = mkdtempSync(join(tmpdir(), 'claude-stop-hook-'))
  try {
    const hooksDir = join(dir, 'scripts', 'hooks')
    mkdirSync(hooksDir, { recursive: true })
    copyFileSync(join(repoRoot, 'scripts', 'hooks', 'claude-post-response.sh'), join(hooksDir, 'claude-post-response.sh'))
    const log = join(dir, 'ran.log')
    for (const name of ['session-channel-presence', 'claude-model-sync', 'context-measurement-heartbeat', 'conversation-capture-hook', 'channel-inbox-check']) {
      writeFileSync(join(dir, 'scripts', `${name}.mjs`), [
        "import { appendFileSync, readFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + ' ' + readFileSync(0, 'utf-8') + '\\n')`
      ].join('\n'))
    }
    const payload = JSON.stringify({ session_id: SESSION, transcript_path: '/tmp/transcript.jsonl' })
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }
    delete env.TMUX
    const result = spawnSync('bash', [join(hooksDir, 'claude-post-response.sh')], { input: payload, env, encoding: 'utf-8' })
    assert.equal(result.status, 0, result.stderr)

    // The sync runs in the background; give it a moment to land.
    const deadline = Date.now() + 5000
    const synced = () => existsSync(log) && readFileSync(log, 'utf-8').split('\n').includes(`claude-model-sync ${payload}`)
    while (!synced() && Date.now() < deadline) spawnSync('sleep', ['0.05'])
    assert.ok(synced(), existsSync(log) ? readFileSync(log, 'utf-8') : 'no hook script ran')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
