import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validateRestartManifest,
  matchesPlannedRestartSlot,
  MANIFEST_LEAD_CONFLICT,
  MANIFEST_DUPLICATE_SLOT,
  MANIFEST_DUPLICATE_PANE,
  MANIFEST_MISSING_PANE_ID,
  type RestartManifest,
  type RestartManifestEntry
} from '../src/core/restart-manifest.js'

function entry(overrides: Partial<RestartManifestEntry> = {}): RestartManifestEntry {
  return {
    slotId: 'slot-dev-1',
    callsign: 'cl-codorq-gamma',
    family: 'claude',
    roles: ['dev'],
    cwd: `${macHome}/work/codorq`,
    priorAgentId: 'claude-codorq-runtime-603',
    priorSessionId: 'fec24e8e',
  tmuxSessionName: 'tns-codorq',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: 2,
  tmuxPaneId: '%2',
    isLead: false,
    ...overrides
  }
}

function manifest(entries: RestartManifestEntry[]): RestartManifest {
  return {
    workspaceId: 'codorq-runtime',
    fleetRevision: 'rev-1',
    restartGeneration: 3,
    capturedAt: '2026-09-10T00:00:00.000Z',
    entries
  }
}

test('a well-formed manifest reports no problems', () => {
  const ok = manifest([
    entry(),
    entry({ slotId: 'slot-lead', callsign: 'cx-codorq-alpha', tmuxPaneIndex: 1, isLead: true })
  ])
  assert.deepEqual(validateRestartManifest(ok), [])
})

test('two entries claiming the lead slot is rejected, because the lead returns to one slot', () => {
  const problems = validateRestartManifest(manifest([
    entry({ slotId: 'a', tmuxPaneIndex: 1, isLead: true }),
    entry({ slotId: 'b', tmuxPaneIndex: 2, isLead: true })
  ]))
  assert.equal(problems.length, 1)
  assert.match(problems[0], new RegExp(MANIFEST_LEAD_CONFLICT))
})

test('a duplicated slot is rejected', () => {
  const problems = validateRestartManifest(manifest([
    entry({ slotId: 'same', tmuxPaneIndex: 1 }),
    entry({ slotId: 'same', tmuxPaneIndex: 2 })
  ]))
  assert.ok(problems.some((p) => p.startsWith(MANIFEST_DUPLICATE_SLOT)))
})

test('two entries pointing at one pane is rejected before the runtime stops', () => {
  // After shutdown nobody is left to reject this, and the coordinator would launch two CLIs into
  // the same pane - the duplicate-pane outcome AC6 forbids and the reconciler cannot undo.
  const problems = validateRestartManifest(manifest([
    entry({ slotId: 'a' }),
    entry({ slotId: 'b' })
  ]))
  assert.ok(problems.some((p) => p.startsWith(MANIFEST_DUPLICATE_PANE)))
})

test('all violations are reported together rather than one per restart attempt', () => {
  const problems = validateRestartManifest(manifest([
    entry({ slotId: 'same', isLead: true }),
    entry({ slotId: 'same', isLead: true })
  ]))
  assert.ok(problems.length >= 3, `expected lead, slot and pane violations, got ${problems.join('; ')}`)
})

test('an entry with no pane recorded cannot collide with another on pane identity', () => {
  const problems = validateRestartManifest(manifest([
    entry({ slotId: 'a', tmuxSessionName: undefined, tmuxPaneIndex: undefined }),
    entry({ slotId: 'b', tmuxSessionName: undefined, tmuxPaneIndex: undefined })
  ]))
  assert.deepEqual(problems, [], 'absent pane evidence is not a duplicate pane')
})

test('pane coordinates without a stable pane id are rejected for recovery', () => {
  const problems = validateRestartManifest(manifest([
    entry({ tmuxPaneId: undefined })
  ]))
  assert.ok(problems.some((p) => p.startsWith(MANIFEST_MISSING_PANE_ID)))
})

test('only an exact identity match may rebind without an ordinary takeover approval', () => {
  const slot = entry()
  const exact = { slotId: 'slot-dev-1', priorAgentId: 'claude-codorq-runtime-603', priorSessionId: 'fec24e8e' }
  assert.equal(matchesPlannedRestartSlot(slot, exact), true)

  // Each field individually falsified: any mismatch is operator-gated per the approved brief.
  assert.equal(matchesPlannedRestartSlot(slot, { ...exact, slotId: 'other' }), false)
  assert.equal(matchesPlannedRestartSlot(slot, { ...exact, priorAgentId: 'claude-codorq-runtime-604' }), false)
  assert.equal(matchesPlannedRestartSlot(slot, { ...exact, priorSessionId: 'd902826f' }), false)
})

// --- persistence -------------------------------------------------------------------------

import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import {
  writeRestartManifest,
  readRestartManifest,
  consumeRestartManifest,
  consumeRestartManifestSlot,
  restartManifestPath,
  recordRestartRecoveryDecision
} from '../src/core/restart-manifest.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'x')

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'codorq-manifest-'))
}

test('a manifest written before shutdown is readable after it', () => {
  const dir = tempDir()
  try {
    const original = manifest([entry(), entry({ slotId: 'slot-lead', tmuxPaneIndex: 1, isLead: true })])
    writeRestartManifest(original, dir)
    assert.deepEqual(readRestartManifest('codorq-runtime', dir), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('no manifest means no planned restart, which is an answer rather than an error', () => {
  const dir = tempDir()
  try {
    assert.equal(readRestartManifest('never-drained', dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an invalid manifest is refused at write time, while the drain can still report it', () => {
  const dir = tempDir()
  try {
    const twoLeads = manifest([
      entry({ slotId: 'a', tmuxPaneIndex: 1, isLead: true }),
      entry({ slotId: 'b', tmuxPaneIndex: 2, isLead: true })
    ])
    assert.throws(() => writeRestartManifest(twoLeads, dir), /Refusing to write an invalid restart manifest/)
    assert.equal(readRestartManifest('codorq-runtime', dir), null, 'nothing may be left behind')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt manifest throws rather than reading as no manifest', () => {
  // The dangerous silent failure: returning null here would downgrade a planned restart to an
  // unplanned one, sending every pane through operator approval with no explanation.
  const dir = tempDir()
  try {
    const path = restartManifestPath('codorq-runtime', dir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '{ "workspaceId": "codorq-runtime", "entries": [', 'utf-8')
    assert.throws(() => readRestartManifest('codorq-runtime', dir), /unreadable|operator-gated/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a non-ENOENT manifest read error fails closed instead of being treated as no restart', () => {
  const dir = tempDir()
  try {
    const path = restartManifestPath('codorq-runtime', dir)
    mkdirSync(path, { recursive: true })
    assert.throws(
      () => readRestartManifest('codorq-runtime', dir),
      /could not be read|operator-gated/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writing leaves no staging file behind, so a later read cannot find a half-written one', () => {
  const dir = tempDir()
  try {
    writeRestartManifest(manifest([entry()]), dir)
    const files = readdirSync(join(dir, 'restart-manifests'))
    assert.deepEqual(files, ['codorq-runtime.json'], `unexpected leftovers: ${files.join(', ')}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('consuming the manifest is what spends the lease, so a retry cannot rebind again', () => {
  const dir = tempDir()
  try {
    writeRestartManifest(manifest([entry()]), dir)
    assert.notEqual(readRestartManifest('codorq-runtime', dir), null, 'reading must not spend it')
    assert.notEqual(readRestartManifest('codorq-runtime', dir), null, 'still available on a second read')

    consumeRestartManifest('codorq-runtime', dir)
    assert.equal(readRestartManifest('codorq-runtime', dir), null, 'a consumed lease is gone')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('consuming one slot lease preserves the other slots and is idempotent', () => {
  const dir = tempDir()
  try {
    writeRestartManifest(manifest([entry(), entry({ slotId: 'slot-lead', isLead: true, tmuxPaneIndex: 1 })]), dir)
    assert.equal(consumeRestartManifestSlot('codorq-runtime', 'slot-dev-1', dir), true)
    assert.deepEqual(readRestartManifest('codorq-runtime', dir)?.entries.map((item) => item.slotId), ['slot-lead'])
    assert.equal(consumeRestartManifestSlot('codorq-runtime', 'slot-dev-1', dir), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovery decisions persist across retries and are removed when a slot lease is consumed', () => {
  const dir = tempDir()
  try {
    writeRestartManifest(manifest([entry(), entry({ slotId: 'slot-lead', isLead: true, tmuxPaneIndex: 1 })]), dir)
    const updated = recordRestartRecoveryDecision('codorq-runtime', 'slot-dev-1', 'skip', 'operator-ui', 'host unavailable', dir)
    assert.equal(updated.recoveryDecisions?.['slot-dev-1']?.decision, 'skip')
    assert.equal(readRestartManifest('codorq-runtime', dir)?.recoveryDecisions?.['slot-dev-1']?.decision, 'skip')
    const retried = recordRestartRecoveryDecision('codorq-runtime', 'slot-dev-1', 'retry', 'operator-ui', undefined, dir)
    assert.equal(retried.recoveryDecisions?.['slot-dev-1'], undefined, 'retry clears the exception decision')
    recordRestartRecoveryDecision('codorq-runtime', 'slot-dev-1', 'skip', 'operator-ui', 'host unavailable', dir)
    assert.throws(
      () => recordRestartRecoveryDecision('codorq-runtime', 'missing-slot', 'retry', 'operator-ui', undefined, dir),
      /unknown slot/
    )
    assert.equal(consumeRestartManifestSlot('codorq-runtime', 'slot-dev-1', dir), true)
    assert.equal(readRestartManifest('codorq-runtime', dir)?.recoveryDecisions?.['slot-dev-1'], undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('consuming a manifest that was never written is not an error', () => {
  const dir = tempDir()
  try {
    assert.doesNotThrow(() => consumeRestartManifest('never-drained', dir))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
