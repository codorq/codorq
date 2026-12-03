import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FIXTURES_PARENT, reapAbandonedFixtureRoots, testFixturePath, testFixtureRoot } from './support/fixture-paths.js'

const HOUR_MS = 60 * 60 * 1000

function backdate(path: string, ageMs: number): void {
  const seconds = (Date.now() - ageMs) / 1000
  utimesSync(path, seconds, seconds)
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.equal(child.status, 0)
  return child.pid as number
}

test('the fixture root is owned by this process and stable across calls', () => {
  const root = testFixtureRoot()

  assert.equal(root, join(FIXTURES_PARENT, `pid-${process.pid}`))
  assert.equal(testFixtureRoot(), root, 'repeat calls must not mint a second root')
  assert.ok(existsSync(root))
  assert.equal(testFixturePath('events', 'a.jsonl'), join(root, 'events', 'a.jsonl'))
})

test('reaping removes only roots whose owner is gone and which are old enough', () => {
  const own = testFixtureRoot()

  // Every control is named after a pid this test actually owns, so concurrent copies of
  // the suite never contend for the same entry and no assumption is made about which
  // pids exist on the host — pid 1 would be init here but another live fixture owner
  // inside a pid namespace.
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  const staleDead = join(FIXTURES_PARENT, `pid-${deadPid()}`)
  const recentDead = join(FIXTURES_PARENT, `pid-${deadPid()}`)
  const staleLive = join(FIXTURES_PARENT, `pid-${live.pid}`)
  const unrelated = join(FIXTURES_PARENT, `not-a-fixture-root-${process.pid}`)
  const created = [staleDead, recentDead, staleLive, unrelated]

  try {
    for (const path of created) {
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, 'marker'), 'x', 'utf-8')
    }
    backdate(staleDead, 2 * HOUR_MS)
    backdate(staleLive, 2 * HOUR_MS)
    backdate(unrelated, 2 * HOUR_MS)

    reapAbandonedFixtureRoots()

    assert.equal(existsSync(staleDead), false, 'a dead owner past the staleness window is reaped')
    assert.ok(existsSync(recentDead), 'a recent root survives, so a recycled pid cannot be misread')
    assert.ok(existsSync(staleLive), "another process's root is never reaped while it is alive")
    assert.ok(existsSync(unrelated), 'entries that are not fixture roots are left alone')
    assert.ok(existsSync(own), 'the reaping process never removes its own root')
  } finally {
    live.kill()
    for (const path of created) rmSync(path, { recursive: true, force: true })
  }

  for (const path of created) {
    assert.equal(existsSync(path), false, 'the test leaves nothing behind but its own fixture root')
  }
})

test('a test process removes its own root on exit and leaves other roots intact', () => {
  const own = testFixtureRoot()
  const scriptDir = mkdtempSync(join(tmpdir(), 'fixture-exit-'))
  try {
    const script = join(scriptDir, 'child.ts')
    writeFileSync(
      script,
      `import { testFixtureRoot } from '${join(process.cwd(), 'tests/support/fixture-paths.ts')}'\n` +
        `process.stdout.write(testFixtureRoot())\n`,
      'utf-8'
    )

    const child = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf-8' })

    assert.equal(child.status, 0, child.stderr)
    const childRoot = child.stdout.trim()
    assert.notEqual(childRoot, own, 'concurrent processes must not share a fixture root')
    assert.equal(existsSync(childRoot), false, 'the child cleaned up after itself')
    assert.ok(existsSync(own), "the child's exit handler left this process's root alone")
  } finally {
    rmSync(scriptDir, { recursive: true, force: true })
  }
})
