import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendPrivateInboxRecord, ensurePrivateInboxDirectory, writePrivateInboxState } from '../scripts/lib/private-inbox-files.mjs'

test('inbox private modes refuse a broad shared directory', () => {
  assert.throws(() => ensurePrivateInboxDirectory(tmpdir()), /Refusing to apply inbox private modes/)
})

test('inbox poller and offset hook create and replace private files under umask 022', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'codorq-inbox-modes-'))
  const history = join(root, 'history')
  const inbox = join(root, 'inbox')
  const cursor = join(inbox, 'state', 'codex.cursor.json')
  const offsets = join(inbox, 'state', 'codex.offsets.json')
  const out = join(inbox, 'codex.jsonl')
  const env: NodeJS.ProcessEnv = { ...process.env, CODORQ_CHANNEL_INBOX_DIR: inbox, CODORQ_CHANNEL_STATE_DIR: join(root, 'unused') }
  delete env.TMUX
  delete env.TMUX_PANE
  delete env.CODORQ_AGENT_ID
  try {
    fs.mkdirSync(history)
    const run = (script: string, args: string[]) => {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e',
        `process.umask(0o022); process.argv = ${JSON.stringify([process.execPath, script, ...args])}; await import(${JSON.stringify(new URL(`../scripts/${script}`, import.meta.url).href)})`
      ], { env, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
    }
    for (const cycle of [1, 2]) {
      fs.appendFileSync(join(history, 'history.jsonl'), `${JSON.stringify({ type: 'message', topic: 'workspace/private/tasks', timestamp: new Date().toISOString(), message: `cycle ${cycle}` })}\n`)
      run('channel-inbox-poller.mjs', ['--agent', 'codex', '--workspace', 'private', '--history-dir', history, '--once'])
      run('channel-inbox-check.mjs', ['--agent', 'codex', '--silent'])
      for (const path of [cursor, offsets, out]) assert.equal(fs.statSync(path).mode & 0o777, 0o600, path)
      for (const path of [inbox, join(inbox, 'state')]) assert.equal(fs.statSync(path).mode & 0o777, 0o700, path)
      assert.equal(JSON.parse(fs.readFileSync(offsets, 'utf8'))['codex.jsonl'], cycle)
      assert.equal(JSON.parse(fs.readFileSync(cursor, 'utf8')).files['history.jsonl'], cycle)
      assert.equal(fs.readdirSync(join(inbox, 'state')).filter(name => name.endsWith('.tmp')).length, 0)
      // Simulate the old hook's state before the next replacement/append.
      if (cycle === 1) for (const path of [cursor, offsets, out]) fs.chmodSync(path, 0o644)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

for (const operation of ['writeFileSync', 'renameSync'] as const) {
  test(`failed inbox ${operation} preserves previous offsets and exposes EPERM`, (t) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'codorq-inbox-denied-'))
    const path = join(root, 'offsets.json')
    fs.writeFileSync(path, '{"old":1}')
    const error = Object.assign(new Error('owned target denied'), { code: 'EPERM' })
    t.mock.method(fs, operation, () => { throw error })
    syncBuiltinESMExports()
    try {
      assert.throws(() => writePrivateInboxState(path, '{"new":2}'), e => e === error)
      assert.equal(fs.readFileSync(path, 'utf8'), '{"old":1}')
      assert.deepEqual(fs.readdirSync(root), ['offsets.json'])
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('owned inbox append permission failure propagates before adding content', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'codorq-inbox-append-denied-'))
  const path = join(root, 'codex.jsonl')
  fs.writeFileSync(path, 'old\n')
  fs.chmodSync(path, 0o644)
  const error = Object.assign(new Error('owned chmod denied'), { code: 'EPERM' })
  t.mock.method(fs, 'fchmodSync', () => { throw error })
  syncBuiltinESMExports()
  try {
    assert.throws(() => appendPrivateInboxRecord(path, 'new\n'), e => e === error)
    assert.equal(fs.readFileSync(path, 'utf8'), 'old\n')
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
