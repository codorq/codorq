import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { chmodSync, linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writePostTurnDecision } from '../scripts/lib/post-turn-decision-receipt.mjs'

test('receipt keeps only allowlisted bounded values and never raw diagnostics', () => {
  const root = mkdtempSync(join(tmpdir(), 'post-turn-'))
  try {
    assert.equal(writePostTurnDecision(root, { resolution: 'error', warmSource: 'explicit', registration: 'attempted_failure', sessionId: 'secret\n', pane: '%6', error: 'secret-token' }), true)
    const text = readFileSync(join(root, 'post-turn-decisions', 'decision-0.receipt'), 'utf8')
    assert.equal(text.includes('secret'), false)
    const value = JSON.parse(text)
    assert.equal(value.resolution, 'error')
    assert.equal(value.sessionId, null)
    assert.equal(value.creation, 'unknown')
    assert.equal(value.sessionMatch, 'unknown')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('default 0755 parent allows a private receipt directory; writable parent and symlink do not', () => {
  const root = mkdtempSync(join(tmpdir(), 'post-turn-'))
  const target = mkdtempSync(join(tmpdir(), 'post-turn-target-'))
  try {
    chmodSync(root, 0o755)
    assert.equal(writePostTurnDecision(root, {}), true)
    rmSync(join(root, 'post-turn-decisions'), { recursive: true, force: true })
    chmodSync(root, 0o777)
    assert.equal(writePostTurnDecision(root, {}), false)
    chmodSync(root, 0o700)
    symlinkSync(target, join(root, 'post-turn-decisions'))
    assert.equal(writePostTurnDecision(root, {}), false)
    assert.deepEqual(readdirSync(target), [])
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(target, { recursive: true, force: true }) }
})

test('occupied slots including hardlinks are never overwritten; full store is bounded', () => {
  const root = mkdtempSync(join(tmpdir(), 'post-turn-'))
  try {
    const dir = join(root, 'post-turn-decisions')
    mkdirSync(dir, { mode: 0o700 })
    const original = join(root, 'original')
    writeFileSync(original, 'keep')
    linkSync(original, join(dir, 'decision-0.receipt'))
    for (let i = 1; i < 32; i++) writeFileSync(join(dir, `decision-${i}.receipt`), 'occupied')
    assert.equal(writePostTurnDecision(root, {}), false)
    assert.equal(readFileSync(original, 'utf8'), 'keep')
    assert.equal(readdirSync(dir).length, 32)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a symlinked occupied slot is skipped, never followed', () => {
  const root = mkdtempSync(join(tmpdir(), 'post-turn-'))
  try {
    const dir = join(root, 'post-turn-decisions')
    mkdirSync(dir, { mode: 0o700 })
    const target = join(root, 'target')
    writeFileSync(target, 'keep')
    symlinkSync(target, join(dir, 'decision-0.receipt'))
    assert.equal(writePostTurnDecision(root, { resolution: 'no_result' }), true)
    assert.equal(readFileSync(target, 'utf8'), 'keep')
    assert.equal(JSON.parse(readFileSync(join(dir, 'decision-1.receipt'), 'utf8')).resolution, 'no_result')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('successive writers consume distinct exclusive slots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'post-turn-'))
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() => writePostTurnDecision(root, { resolution: 'error' }))))
    assert.equal(results.filter(Boolean).length, 8)
    assert.equal(readdirSync(join(root, 'post-turn-decisions')).length, 8)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
