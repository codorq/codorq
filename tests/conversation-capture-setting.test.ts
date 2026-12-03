import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONVERSATION_CAPTURE_SETTING_FILE,
  conversationCaptureDataDir,
  readConversationCaptureSetting,
  saveConversationCaptureSetting
} from '../src/core/conversation-capture-setting.js'
import { readCaptureSetting } from '../scripts/lib/capture-hook.mjs'

// The hook carries its own dependency-free reader so it can decide before spawning anything. Both
// readers must give the same answer for every file state, or the hook and the CLI would disagree.

type Fixture = { name: string; prepare?: (dir: string) => void; enabled: boolean; source: 'default' | 'file' | 'invalid-file' }
const write = (content: string) => (dir: string) => writeFileSync(join(dir, CONVERSATION_CAPTURE_SETTING_FILE), content)

const FIXTURES: Fixture[] = [
  { name: 'missing file', enabled: true, source: 'default' },
  { name: 'enabled', prepare: write('{"enabled":true,"updatedAt":"2026-10-25T12:00:00.000Z"}'), enabled: true, source: 'file' },
  { name: 'disabled', prepare: write('{"enabled":false}'), enabled: false, source: 'file' },
  { name: 'invalid JSON', prepare: write('{"enabled":'), enabled: false, source: 'invalid-file' },
  { name: 'wrong type', prepare: write('{"enabled":"yes"}'), enabled: false, source: 'invalid-file' },
  { name: 'missing field', prepare: write('{}'), enabled: false, source: 'invalid-file' },
  { name: 'null document', prepare: write('null'), enabled: false, source: 'invalid-file' },
  { name: 'array document', prepare: write('[true]'), enabled: false, source: 'invalid-file' },
  { name: 'oversized', prepare: write(JSON.stringify({ enabled: true, padding: 'x'.repeat(5000) })), enabled: false, source: 'invalid-file' },
  { name: 'unreadable', prepare: (dir) => mkdirSync(join(dir, CONVERSATION_CAPTURE_SETTING_FILE)), enabled: false, source: 'invalid-file' }
]

function withDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'capture-setting-'))
  try { fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

for (const fixture of FIXTURES) {
  test(`TS and hook readers agree for a ${fixture.name} setting`, () => {
    withDir((dir) => {
      fixture.prepare?.(dir)
      const ts = readConversationCaptureSetting(dir)
      const hook = readCaptureSetting({ env: { CODORQ_DIR: dir } })
      assert.equal(ts.enabled, fixture.enabled)
      assert.equal(ts.source, fixture.source)
      assert.equal(ts.path, join(dir, CONVERSATION_CAPTURE_SETTING_FILE))
      assert.equal(Boolean(ts.error), fixture.source === 'invalid-file', 'only an unreadable setting carries an error')
      assert.deepEqual(hook, { enabled: ts.enabled, invalid: ts.source === 'invalid-file' })
    })
  })
}

test('a data directory that does not exist yet reads as the default', () => {
  withDir((dir) => {
    const missing = join(dir, 'not-created')
    assert.equal(readConversationCaptureSetting(missing).source, 'default')
    assert.deepEqual(readCaptureSetting({ env: { CODORQ_DIR: missing } }), { enabled: true, invalid: false })
  })
})

test('the data directory follows CODORQ_DIR, then the home default', () => {
  assert.equal(conversationCaptureDataDir({ CODORQ_DIR: '/tmp/codorq-fixture' }), '/tmp/codorq-fixture')
  assert.equal(conversationCaptureDataDir({}), join(homedir(), '.codorq'))
})

test('saving replaces the file atomically with a private file both readers accept, and repairs an invalid one', () => {
  withDir((dir) => {
    write('{"enabled":')(dir)
    assert.equal(readConversationCaptureSetting(dir).source, 'invalid-file')
    const saved = saveConversationCaptureSetting(dir, false, new Date('2026-10-25T12:00:00.000Z'))
    assert.deepEqual(saved, { enabled: false, updatedAt: '2026-10-25T12:00:00.000Z', source: 'file', path: join(dir, CONVERSATION_CAPTURE_SETTING_FILE) })
    assert.deepEqual(readdirSync(dir), [CONVERSATION_CAPTURE_SETTING_FILE], 'no temporary file is left behind')
    assert.equal(statSync(join(dir, CONVERSATION_CAPTURE_SETTING_FILE)).mode & 0o777, 0o600)
    assert.deepEqual(readConversationCaptureSetting(dir), saved)
    assert.deepEqual(readCaptureSetting({ env: { CODORQ_DIR: dir } }), { enabled: false, invalid: false })
    saveConversationCaptureSetting(dir, true)
    assert.equal(readConversationCaptureSetting(dir).enabled, true)
    assert.deepEqual(readCaptureSetting({ env: { CODORQ_DIR: dir } }), { enabled: true, invalid: false })
  })
})
