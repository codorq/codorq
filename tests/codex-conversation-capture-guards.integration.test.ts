import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { THREAD, line, message, sandbox } from './support/codex-capture-sandbox.js'

test('a rollout naming another thread in its session_meta is never attributed', async () => {
  const s = await sandbox({ rolloutThread: '01a0aaaa-bbbb-7ccc-8ddd-eeeeffff9999' })
  try {
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 0)
  } finally {
    await s.cleanup()
  }
})

test('a notify from the shared app-server daemon is not attributed to any identity', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.captureHook({ type: 'agent-turn-complete', 'thread-id': THREAD, cwd: s.root, tmuxPaneReason: 'shared_app_server_daemon' }).status, 0)
    assert.equal(s.rows().length, 0)
    assert.equal(s.captureHook({ type: 'agent-turn-complete', 'thread-id': THREAD, cwd: s.root }).status, 0)
    assert.equal(s.rows().length, 2, 'the same payload without the daemon marker is captured')
  } finally {
    await s.cleanup()
  }
})

// Finding 9d49ba13: a resumed pass starts after session_meta, so rows lost their session and id-less
// items changed their fallback source id between passes.
const later = (second: number) => new Date(Date.now() + 120_000 + second * 1000).toISOString()

test('a turn appended after the checkpoint keeps the validated thread as its session', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 2)
    s.append(message('m-next', 'assistant', 'Next lead turn.', later(1)))
    assert.equal(s.notify().status, 0)
    const stored = s.rows()
    assert.equal(stored.length, 3)
    assert.ok(stored.every((row) => row.session_id === THREAD), `every row carries the thread: ${JSON.stringify(stored.map((r) => r.session_id))}`)
  } finally {
    await s.cleanup()
  }
})

test('id-less items keep one fallback source id across passes, so a full replay adds nothing', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.notify().status, 0)
    const idless = (text: string, second: number) => line({ timestamp: later(second), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
    s.append(idless('First id-less turn.', 1), idless('Second id-less turn.', 2))
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 4)
    s.dropCheckpoints()
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 4, 'replaying the whole rollout from the start stores nothing twice')
  } finally {
    await s.cleanup()
  }
})

// Task aaa525c4: the operator switch stops capture without touching stored rows or the cursor, and
// turning it back on continues from the stored cursor, so a turn from the off period is stored then.
test('capture turned off stores nothing new, and turned back on resumes from the stored cursor', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 2)
    const setting = join(s.root, 'data', 'conversation-capture.json')
    writeFileSync(setting, '{"enabled":false}')
    s.append(message('m-off', 'assistant', 'Said while capture was off.', later(1)))
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 2, 'nothing is stored while capture is off, and stored rows stay')
    writeFileSync(setting, '{"enabled":true}')
    assert.equal(s.notify().status, 0)
    const stored = s.rows()
    assert.equal(stored.length, 3)
    assert.equal(stored[2].content, 'Said while capture was off.')
  } finally {
    await s.cleanup()
  }
})
