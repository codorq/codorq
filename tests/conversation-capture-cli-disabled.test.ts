import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The capture command checks the operator setting before loadConfig and the app context. A data
// directory that holds only the setting file afterwards proves that no database, checkpoint,
// attachment or permission work happened, and a transcript path that does not exist proves that
// nothing was read.

const repo = fileURLToPath(new URL('../', import.meta.url))

function capture(dataDir: string, home: string, extra: string[] = []) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, CODORQ_DIR: dataDir, NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite',
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false' }
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(repo, 'src/index.ts'), 'conversation-capture',
    '--workspace', 'ws-capture-off', '--agent-id', 'agent-capture-off', '--transcript', join(dataDir, 'absent-transcript.jsonl'), ...extra],
  { cwd: repo, env, encoding: 'utf8', timeout: 60000 })
}

function withData(setting: string, fn: (dataDir: string, home: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'capture-cli-off-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  mkdirSync(join(root, 'home'))
  writeFileSync(join(dataDir, 'conversation-capture.json'), setting)
  try { fn(dataDir, join(root, 'home')) } finally { rmSync(root, { recursive: true, force: true }) }
}

for (const [label, setting, reason] of [
  ['turned off', '{"enabled":false}', 'capture_disabled'],
  ['unreadable', 'not json', 'capture_setting_invalid']
] as const) {
  test(`the capture command refuses before opening anything when the setting is ${label}`, () => {
    withData(setting, (dataDir, home) => {
      const result = capture(dataDir, home)
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(JSON.parse(result.stdout), { ok: false, status: 'disabled', reason })
      assert.deepEqual(readdirSync(dataDir), ['conversation-capture.json'], 'no database, checkpoint or attachment was created')
    })
  })
}

test('--stats-only stores nothing and stays available while capture is off', () => {
  withData('{"enabled":false}', (dataDir, home) => {
    const result = capture(dataDir, home, ['--stats-only'])
    assert.equal(result.status, 0, result.stderr)
    // The claude format is refused inside stats-only, which shows the command got past the setting.
    assert.match(result.stdout, /"error": "--stats-only currently covers --format codex"/)
    assert.doesNotMatch(result.stdout, /capture_disabled/)
  })
})
