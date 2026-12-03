import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneStalePaneClaims, pruneDeadChannelStateClaims, stalePaneClaimNames, staleSelfClaimNames, deadClaimNames, reconcileBindingDiagnostics, BINDING_DIAGNOSTICS_FILE } from '../scripts/lib/channel-state-prune.mjs'
import { resolvePaneIdentity } from '../scripts/lib/pane-identity.mjs'

function writeState(dir: string, name: string, record: Record<string, unknown>): string {
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(record, null, 2))
  return path
}

test('stalePaneClaimNames returns only other files claiming the same pane', () => {
  const records = [
    { name: 'claude-sessA.json', tmuxPane: '%900017' },
    { name: 'claude-sessB.json', tmuxPane: '%900017' },
    { name: 'codex-sessC.json', tmuxPane: '%900018' },
    { name: 'claude-sessD.json', tmuxPane: null }
  ]
  const stale = stalePaneClaimNames(records, 'claude-sessA.json', '%900017')
  assert.deepEqual(stale, ['claude-sessB.json'], 'only the other %900017 claimant is stale')
})

test('stalePaneClaimNames returns nothing when the current pane is unknown', () => {
  const records = [{ name: 'claude-sessB.json', tmuxPane: '%900017' }]
  assert.deepEqual(stalePaneClaimNames(records, 'claude-sessA.json', null), [])
})

test('staleSelfClaimNames returns the same-agent files claiming a different pane', () => {
  const records = [
    { name: 'claude-sessNEW.json', agentId: 'claude-333', tmuxPane: '%900003' },
    { name: 'claude-sessOLD-A.json', agentId: 'claude-333', tmuxPane: '%900005' },
    { name: 'claude-sessOLD-B.json', agentId: 'claude-333', tmuxPane: '%900481' },
    { name: 'claude-sameID-samePane.json', agentId: 'claude-333', tmuxPane: '%900003' },
    { name: 'codex-other.json', agentId: 'codex-12', tmuxPane: '%900005' }
  ]
  const stale = staleSelfClaimNames(records, 'claude-sessNEW.json', 'claude-333', '%900003')
  assert.deepEqual(
    stale,
    ['claude-sessOLD-A.json', 'claude-sessOLD-B.json'],
    'only this agent\'s own claims on OTHER panes are stale; same-pane self-claims and other agents are left'
  )
})

test('staleSelfClaimNames is a no-op without a current agentId or pane', () => {
  const records = [{ name: 'claude-old.json', agentId: 'claude-333', tmuxPane: '%900005' }]
  assert.deepEqual(staleSelfClaimNames(records, 'claude-new.json', null, '%900003'), [], 'no agentId -> nothing stale')
  assert.deepEqual(staleSelfClaimNames(records, 'claude-new.json', 'claude-333', null), [], 'no pane -> nothing stale')
})

test('pruneStalePaneClaims removes the stale prior occupant of a reused pane only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-prune-'))
  try {
    const current = writeState(dir, 'claude-sessNEW.json', { agentId: 'claude-401', sessionId: 'sessNEW', tmuxPane: '%900017' })
    writeState(dir, 'claude-sessOLD.json', { agentId: 'claude-330', sessionId: 'sessOLD', tmuxPane: '%900017' })
    writeState(dir, 'codex-sessOTHER.json', { agentId: 'codex-12', sessionId: 'sessOTHER', tmuxPane: '%900018' })

    const pruned = pruneStalePaneClaims(dir, current, '%900017')

    assert.equal(pruned, 1, 'exactly the stale same-pane prior occupant is pruned')
    assert.ok(existsSync(current), 'current binding file is preserved')
    assert.equal(existsSync(join(dir, 'claude-sessOLD.json')), false, 'stale prior occupant of %900017 is removed')
    assert.ok(existsSync(join(dir, 'codex-sessOTHER.json')), 'a different pane (%900018) is untouched')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneStalePaneClaims removes the stale prior occupant of a reused WezTerm pane only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-prune-'))
  try {
    const current = writeState(dir, 'claude-sessNEW.json', { agentId: 'claude-401', sessionId: 'sessNEW', weztermPane: '42' })
    writeState(dir, 'claude-sessOLD.json', { agentId: 'claude-330', sessionId: 'sessOLD', weztermPane: '42' })
    writeState(dir, 'codex-sessOTHER.json', { agentId: 'codex-12', sessionId: 'sessOTHER', weztermPane: '43' })

    const pruned = pruneStalePaneClaims(dir, current, null, 'claude-401', undefined, '42')

    assert.equal(pruned, 1, 'exactly the stale same-WezTerm-pane prior occupant is pruned')
    assert.ok(existsSync(current), 'current binding file is preserved')
    assert.equal(existsSync(join(dir, 'claude-sessOLD.json')), false, 'stale prior occupant of WezTerm pane 42 is removed')
    assert.ok(existsSync(join(dir, 'codex-sessOTHER.json')), 'a different WezTerm pane is untouched')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneStalePaneClaims with currentAgentId collapses one identity duplicated across WezTerm panes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-prune-'))
  try {
    const current = writeState(dir, 'claude-sessNOW.json', { agentId: 'claude-333', sessionId: 'now', weztermPane: '42' })
    writeState(dir, 'claude-sessOldA.json', { agentId: 'claude-333', sessionId: 'oldA', weztermPane: '43' })
    writeState(dir, 'codex-live.json', { agentId: 'codex-99', sessionId: 'cx', weztermPane: '44' })

    const pruned = pruneStalePaneClaims(dir, current, null, 'claude-333', undefined, '42')

    assert.equal(pruned, 1, 'this agent\'s stale other-WezTerm-pane claim is pruned')
    assert.ok(existsSync(current), 'current pane binding is preserved')
    assert.equal(existsSync(join(dir, 'claude-sessOldA.json')), false, 'stale self-claim on WezTerm pane 43 removed')
    assert.ok(existsSync(join(dir, 'codex-live.json')), 'a different agent on a different WezTerm pane is untouched')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneStalePaneClaims with currentAgentId collapses one identity duplicated across panes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-prune-'))
  try {
    // Live hazard: claude-333 lingers on %900005/%900481/%900444 from unclean prior sessions while
    // rebinding to %900003 now. Without self-claim pruning every such pane refuses to bind.
    const current = writeState(dir, 'claude-sessNOW.json', { agentId: 'claude-333', sessionId: 'now', tmuxPane: '%900003' })
    writeState(dir, 'claude-sessOldA.json', { agentId: 'claude-333', sessionId: 'oldA', tmuxPane: '%900005' })
    writeState(dir, 'claude-sessOldB.json', { agentId: 'claude-333', sessionId: 'oldB', tmuxPane: '%900481' })
    writeState(dir, 'codex-live.json', { agentId: 'codex-99', sessionId: 'cx', tmuxPane: '%900444' })

    const pruned = pruneStalePaneClaims(dir, current, '%900003', 'claude-333')

    assert.equal(pruned, 2, 'both of this agent\'s stale other-pane claims are pruned')
    assert.ok(existsSync(current), 'current pane binding is preserved')
    assert.equal(existsSync(join(dir, 'claude-sessOldA.json')), false, 'stale self-claim on %900005 removed')
    assert.equal(existsSync(join(dir, 'claude-sessOldB.json')), false, 'stale self-claim on %900481 removed')
    assert.ok(existsSync(join(dir, 'codex-live.json')), 'a different agent on a different pane is untouched')

    const dups = reconcileBindingDiagnostics(dir, { at: '2026-06-05T00:00:00.000Z' })
    assert.deepEqual(dups, [], 'no duplicate-identity-across-panes hazard remains after the prune')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneStalePaneClaims without currentAgentId leaves same-agent other-pane files (back-compat)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-prune-'))
  try {
    const current = writeState(dir, 'claude-sessNOW.json', { agentId: 'claude-333', sessionId: 'now', tmuxPane: '%900003' })
    writeState(dir, 'claude-sessOld.json', { agentId: 'claude-333', sessionId: 'old', tmuxPane: '%900005' })

    const pruned = pruneStalePaneClaims(dir, current, '%900003')

    assert.equal(pruned, 0, 'legacy 3-arg call only prunes same-pane occupants, not cross-pane self-claims')
    assert.ok(existsSync(join(dir, 'claude-sessOld.json')), 'same-agent different-pane file is preserved without an agentId hint')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneStalePaneClaims is a no-op when the current session has no tmux pane', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-prune-'))
  try {
    const current = writeState(dir, 'claude-sessNEW.json', { agentId: 'claude-401', sessionId: 'sessNEW', tmuxPane: null })
    writeState(dir, 'claude-sessOLD.json', { agentId: 'claude-330', sessionId: 'sessOLD', tmuxPane: '%900017' })

    const pruned = pruneStalePaneClaims(dir, current, null)

    assert.equal(pruned, 0, 'no pane -> nothing pruned')
    assert.ok(existsSync(join(dir, 'claude-sessOLD.json')), 'unrelated files are untouched without a current pane')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneStalePaneClaims tolerates an unreadable channel-state file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-prune-'))
  try {
    const current = writeState(dir, 'claude-sessNEW.json', { agentId: 'claude-401', sessionId: 'sessNEW', tmuxPane: '%900017' })
    writeFileSync(join(dir, 'claude-broken.json'), '{ not json')
    writeState(dir, 'claude-sessOLD.json', { agentId: 'claude-330', sessionId: 'sessOLD', tmuxPane: '%900017' })

    const pruned = pruneStalePaneClaims(dir, current, '%900017')

    assert.equal(pruned, 1, 'stale %900017 claimant pruned; the unreadable file is skipped, not fatal')
    assert.ok(existsSync(join(dir, 'claude-broken.json')), 'unparseable file is left as-is')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reconcileBindingDiagnostics persists a durable diagnostic when one identity claims multiple panes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-diag-'))
  try {
    writeState(dir, 'claude-sessA.json', { agentId: 'claude-341', sessionId: 'sessA', tmuxPane: '%900003' })
    writeState(dir, 'claude-sessB.json', { agentId: 'claude-341', sessionId: 'sessB', tmuxPane: '%900005' })
    writeState(dir, 'codex-sessC.json', { agentId: 'codex-12', sessionId: 'sessC', tmuxPane: '%900007' })

    const dups = reconcileBindingDiagnostics(dir, { at: '2026-06-04T20:00:00.000Z' })

    assert.deepEqual(dups, [{
      agentId: 'claude-341',
      panes: ['%900003', '%900005'],
      reason: 'duplicate_identity_across_panes',
      claims: [
        { session: 'claude-sessA.json', pane: '%900003', pid: null, sessionId: 'sessA' },
        { session: 'claude-sessB.json', pane: '%900005', pid: null, sessionId: 'sessB' }
      ]
    }])
    const diagPath = join(dir, BINDING_DIAGNOSTICS_FILE)
    assert.ok(existsSync(diagPath), 'durable diagnostic artifact is written')
    const persisted = JSON.parse(readFileSync(diagPath, 'utf-8'))
    assert.equal(persisted.at, '2026-06-04T20:00:00.000Z')
    assert.equal(persisted.duplicates[0].agentId, 'claude-341')
    assert.deepEqual(persisted.duplicates[0].panes, ['%900003', '%900005'])
    assert.equal(persisted.duplicates[0].reason, 'duplicate_identity_across_panes')
    assert.deepEqual(persisted.duplicates[0].claims, [
      { session: 'claude-sessA.json', pane: '%900003', pid: null, sessionId: 'sessA' },
      { session: 'claude-sessB.json', pane: '%900005', pid: null, sessionId: 'sessB' }
    ], 'durable diagnostic carries the conflicting pane ids, pids, and session records')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reconcileBindingDiagnostics clears the artifact when the directory is consistent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-diag-'))
  try {
    writeState(dir, BINDING_DIAGNOSTICS_FILE, { at: 'stale', duplicates: [{ agentId: 'claude-341', panes: ['%900003', '%900005'] }] })
    writeState(dir, 'claude-sessA.json', { agentId: 'claude-341', sessionId: 'sessA', tmuxPane: '%900003' })
    writeState(dir, 'codex-sessC.json', { agentId: 'codex-12', sessionId: 'sessC', tmuxPane: '%900007' })

    const dups = reconcileBindingDiagnostics(dir, { at: '2026-06-04T20:01:00.000Z' })

    assert.deepEqual(dups, [], 'no duplicate identities remain')
    assert.equal(existsSync(join(dir, BINDING_DIAGNOSTICS_FILE)), false, 'stale diagnostic artifact is cleared')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deadClaimNames selects only files whose watchPid is gone, keeping live siblings and pidless rows', () => {
  const records = [
    { name: 'current.json', watchPid: 100 },
    { name: 'dead.json', watchPid: 200 },
    { name: 'live.json', watchPid: 300 },
    { name: 'pidless.json', watchPid: null }
  ]
  const alive = (pid: number) => pid === 300
  const dead = deadClaimNames(records, 'current.json', alive)
  assert.deepEqual(dead, ['dead.json'], 'only the dead-pid file is selected; live sibling and pidless rows are kept')
})

test('deadClaimNames is a no-op without an isAlive predicate', () => {
  const records = [{ name: 'dead.json', watchPid: 200 }]
  assert.deepEqual(deadClaimNames(records, 'current.json', undefined as any), [])
})

test('pruneStalePaneClaims removes dead-pid claims but never a live sibling', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-dead-'))
  try {
    const current = writeState(dir, 'claude-now.json', { agentId: 'claude-401', sessionId: 'now', tmuxPane: '%900017', watchPid: 100 })
    writeState(dir, 'claude-dead.json', { agentId: 'claude-330', sessionId: 'dead', tmuxPane: '%900018', watchPid: 200 })
    writeState(dir, 'codex-live.json', { agentId: 'codex-12', sessionId: 'live', tmuxPane: '%900019', watchPid: 300 })

    const pruned = pruneStalePaneClaims(dir, current, '%900017', 'claude-401', (pid: number) => pid !== 200)

    assert.equal(pruned, 1, 'only the dead-pid claim is pruned')
    assert.ok(existsSync(current), 'current binding file is preserved')
    assert.equal(existsSync(join(dir, 'claude-dead.json')), false, 'dead-pid sibling on another pane is removed')
    assert.ok(existsSync(join(dir, 'codex-live.json')), 'a live sibling is never deleted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneDeadChannelStateClaims removes only provably dead passive channel-state records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-dead-passive-'))
  try {
    writeState(dir, 'claude-dead.json', { agentId: 'claude-330', sessionId: 'dead', tmuxPane: '%900017', watchPid: 200 })
    writeState(dir, 'claude-live.json', { agentId: 'claude-401', sessionId: 'live', tmuxPane: '%900017', watchPid: 300 })
    writeState(dir, 'claude-pidless.json', { agentId: 'claude-402', sessionId: 'pidless', tmuxPane: '%900018' })

    const pruned = pruneDeadChannelStateClaims(dir, (pid: number) => pid === 300)

    assert.equal(pruned, 1, 'only the dead-pid passive claim is pruned')
    assert.equal(existsSync(join(dir, 'claude-dead.json')), false, 'dead passive claim removed')
    assert.ok(existsSync(join(dir, 'claude-live.json')), 'live passive claim preserved')
    assert.ok(existsSync(join(dir, 'claude-pidless.json')), 'pidless passive claim preserved')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restart rehydration: a reused pane resolves to the new live session after the dead prior session is pruned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-rehydrate-'))
  try {
    // After a runtime restart, the new session rebinds %900003 with a live watchPid while the
    // prior session's file lingers on %900003 with a now-dead watchPid.
    const current = writeState(dir, 'claude-new.json', { agentId: 'claude-410', sessionId: 'new', tmuxPane: '%900003', watchPid: 555 })
    writeState(dir, 'claude-old.json', { agentId: 'claude-409', sessionId: 'old', tmuxPane: '%900003', watchPid: 111 })

    const pruned = pruneStalePaneClaims(dir, current, '%900003', 'claude-410', (pid: number) => pid === 555)
    assert.equal(pruned, 1, 'the stale prior occupant of the reused pane is pruned')
    assert.equal(existsSync(join(dir, 'claude-old.json')), false, 'dead prior session file removed')

    // Identity inference now resolves the pane to exactly the new live session.
    const resolved = resolvePaneIdentity(
      [{ agentId: 'claude-410', workspaceId: 'codorq-runtime', tmuxPane: '%900003', watchPid: 555 }],
      { tmuxPane: '%900003', watchPid: 555 }
    )
    assert.equal(resolved.reason, null)
    assert.equal(resolved.identity?.agentId, 'claude-410')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
