import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('full and focused test scripts cap file workers and retain bounded Node test execution', () => {
  const full = String(packageJson.scripts?.test || '')
  const focused = String(packageJson.scripts?.['test:focused'] || '')

  for (const command of [full, focused]) {
    assert.match(command, /--test-concurrency=2(?:\s|$)/)
    assert.match(command, /--test-timeout=60000/)
    assert.doesNotMatch(command, /--test-force-exit/)
    assert.match(command, /ensure-node-version\.mjs/)
    assert.match(command, /ensure-sqlite-abi\.mjs/)
  }

  assert.match(full, /tests\/\*\*\/\*\.test\.ts/)
  assert.doesNotMatch(focused, /tests\/\*\*\/\*\.test\.ts/)
})

function runFixture(files: Record<string, string>, timeoutMs: number) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-runner-results-'))
  try {
    const paths = Object.entries(files).map(([name, source]) => {
      const path = join(root, name)
      writeFileSync(path, source)
      return path
    })
    // Exercise the configured runner flags, not a separately maintained safe command.
    const flags = String(packageJson.scripts['test:focused']).split(/\s+/).filter((arg) => arg.startsWith('--test'))
      .map((arg) => arg.startsWith('--test-timeout=') ? `--test-timeout=${timeoutMs}` : arg)
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    return spawnSync(process.execPath, [...flags, '--test-reporter=tap', ...paths], {
      env, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('runner drains every result from a high-volume child before reporting success', () => {
  const result = runFixture({
    'a.test.mjs': `import test from 'node:test'; test('earlier file', async () => { await new Promise(r => setTimeout(r, 200)) })`,
    'b.test.mjs': `import test from 'node:test'; for (let i = 0; i < 256; i++) test('result-' + i + '-' + 'x'.repeat(64), () => {})`
  }, 10000)
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(Number(result.stdout.match(/^# tests (\d+)$/m)?.[1]), 257, 'successful exit must include every scheduled test result')
  assert.equal((result.stdout.match(/^ok \d+ - result-/gm) || []).length, 256)
})

test('runner reports an assertion failure instead of a successful truncated tail', () => {
  const result = runFixture({
    'failure.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict'; test('failure', () => assert.fail('intentional runner fixture'))`
  }, 2000)
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /intentional runner fixture/)
  assert.match(result.stdout, /^# fail 1$/m)
})

for (const [name, body] of [
  ['unfinished test', `test('pending', async () => { setInterval(() => {}, 1000); await new Promise(() => {}) })`],
  ['leaked handle after a passed test', `test('passed but leaked', () => { setInterval(() => {}, 1000) })`],
  ['blocked event loop', `test('blocked', () => { while (true) {} })`]
]) {
  test(`runner watchdog fails explicitly for ${name}`, () => {
    const result = runFixture({ 'hang.test.mjs': `import test from 'node:test'; ${body}` }, 500)
    assert.equal(result.error, undefined, 'Node watchdog must finish before the outer fixture safety deadline')
    assert.equal(result.status, 1)
    assert.match(result.stdout, /testTimeoutFailure/)
  })
}
