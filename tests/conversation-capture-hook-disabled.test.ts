import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The real hook runs against a fake capture CLI that only records that it was started, so the
// operator setting is checked without a store, a transcript reader or a native client.
function fixture(setting?: string) {
  const root = mkdtempSync(join(tmpdir(), 'capture-disabled-'))
  const repo = fileURLToPath(new URL('../', import.meta.url))
  for (const dir of ['scripts', 'dist', 'logs', 'state', 'home', 'data']) mkdirSync(join(root, dir))
  copyFileSync(join(repo, 'scripts/conversation-capture-hook.mjs'), join(root, 'scripts/conversation-capture-hook.mjs'))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  if (setting !== undefined) writeFileSync(join(root, 'data/conversation-capture.json'), setting)
  writeFileSync(join(root, 'dist/index.js'), `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(root, 'calls.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.stdout.write(JSON.stringify({ ok: true, scanned: 1, inserted: 1, bytesRead: 10, hasMore: false }))
`)
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: join(root, 'home'), CODORQ_DIR: join(root, 'data'),
    CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'), CODORQ_CHANNEL_STATE_DIR: join(root, 'state') }
  const run = (input = JSON.stringify({ session_id: 'native-session-1', transcript_path: join(root, 'transcript.jsonl'), cwd: root })) =>
    spawnSync(process.execPath, [join(root, 'scripts/conversation-capture-hook.mjs'), '--agent', 'claude'], { env, input, encoding: 'utf8', timeout: 30000 })
  const receipts = () => readdirSync(join(root, 'logs')).flatMap(name =>
    readFileSync(join(root, 'logs', name), 'utf8').trim().split('\n').map(line => JSON.parse(line))) as Array<Record<string, unknown>>
  const calls = () => existsSync(join(root, 'calls.jsonl')) ? readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').length : 0
  return { root, run, receipts, calls, close: () => rmSync(root, { recursive: true, force: true }) }
}

for (const [label, setting, reason] of [
  ['turned off', '{"enabled":false}', 'capture_disabled'],
  ['unreadable', '{"enabled":', 'capture_setting_invalid']
] as const) {
  test(`a capture setting that is ${label} stops the hook before any identity or child work`, () => {
    const s = fixture(setting)
    try {
      const result = s.run()
      assert.equal(result.status, 0)
      assert.equal(s.calls(), 0, 'no capture child starts')
      const receipts = s.receipts()
      assert.equal(receipts.length, 1, 'one receipt and no started receipt')
      assert.deepEqual(Object.keys(receipts[0]).sort(), ['at', 'family', 'reason', 'status', 'trigger'])
      assert.equal(receipts[0].status, 'disabled')
      assert.equal(receipts[0].reason, reason)
      const logged = JSON.stringify(receipts)
      for (const privateValue of ['native-session-1', s.root, 'transcript.jsonl']) assert.ok(!logged.includes(privateValue), 'no session, path or scope in the receipt')
    } finally { s.close() }
  })
}

for (const [label, setting] of [['missing', undefined], ['turned on', '{"enabled":true}']] as const) {
  test(`a capture setting that is ${label} runs the normal capture`, () => {
    const s = fixture(setting)
    try {
      assert.equal(s.run().status, 0)
      assert.equal(s.calls(), 1)
      assert.deepEqual(s.receipts().map(r => [r.status, r.reason]), [['started', 'capture_started'], ['captured', 'capture_stored']])
    } finally { s.close() }
  })
}

test('the hook reads all of its input before stopping, so the host never sees a broken pipe', () => {
  const s = fixture('{"enabled":false}')
  try {
    const result = s.run(JSON.stringify({ session_id: 'native-session-1', padding: 'x'.repeat(2 * 1024 * 1024) }))
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0)
    assert.equal(s.calls(), 0)
    assert.equal(s.receipts()[0].reason, 'capture_disabled')
  } finally { s.close() }
})
