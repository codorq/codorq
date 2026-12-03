import test from 'node:test'
import assert from 'node:assert/strict'
import {
  resolvePaneIdentity,
  findDuplicateIdentityClaims,
  findDuplicateDisplayLabelClaims,
  PANE_IDENTITY_REASONS
} from '../scripts/lib/pane-identity.mjs'

const rec = (
  agentId: string,
  tmuxPane: string | null,
  watchPid: number | null,
  mtime = 0,
  labels: Record<string, string> = {}
) => ({ agentId, workspaceId: 'codorq-runtime', family: 'claude', tmuxPane, watchPid, mtime, ...labels })

test('resolvePaneIdentity binds a single clean claimant of the pane', () => {
  const { identity, reason } = resolvePaneIdentity(
    [rec('claude-401', '%900005', 2222)],
    { tmuxPane: '%900005', watchPid: 9999, requireWatchPidMatch: true }
  )
  assert.equal(identity?.agentId, 'claude-401')
  assert.equal(reason, null)
})

test('resolvePaneIdentity reports missing_channel_state for no candidates', () => {
  const { identity, reason } = resolvePaneIdentity([], { tmuxPane: '%900005', watchPid: 1, requireWatchPidMatch: true })
  assert.equal(identity, null)
  assert.equal(reason, PANE_IDENTITY_REASONS.MISSING)
})

test('resolvePaneIdentity treats two distinct identities on the SAME pane as ambiguous_same_pane', () => {
  const { identity, reason } = resolvePaneIdentity(
    [rec('claude-330', '%900017', 1111), rec('claude-401', '%900017', 2222)],
    { tmuxPane: '%900017', watchPid: 9999, requireWatchPidMatch: true }
  )
  assert.equal(identity, null, 'no identity projected when two ids claim one pane and pid does not disambiguate')
  assert.equal(reason, PANE_IDENTITY_REASONS.AMBIGUOUS_SAME_PANE)
})

test('resolvePaneIdentity uses the current pid to disambiguate same-pane claimants', () => {
  const { identity, reason } = resolvePaneIdentity(
    [rec('claude-330', '%900017', 1111), rec('claude-401', '%900017', 2222)],
    { tmuxPane: '%900017', watchPid: 2222, requireWatchPidMatch: true }
  )
  assert.equal(identity?.agentId, 'claude-401', 'the current-pid claimant wins')
  assert.equal(reason, null)
})

test('resolvePaneIdentity refuses to project the SAME identity onto multiple distinct panes (99668235)', () => {
  // Same agentId recorded for %900003 and %900005; querying %900005 with no pid match must NOT
  // project cl-341 onto this pane (that is the duplicate-title-across-panes bug).
  const { identity, reason } = resolvePaneIdentity(
    [rec('claude-341', '%900003', 1111), rec('claude-341', '%900005', 1111)],
    { tmuxPane: '%900005', watchPid: 9999, requireWatchPidMatch: true }
  )
  assert.equal(identity, null, 'a duplicated identity is not projected onto a second pane')
  assert.equal(reason, PANE_IDENTITY_REASONS.DUPLICATE_ACROSS_PANES)
})

test('resolvePaneIdentity still binds duplicated-id pane when current pid confirms it', () => {
  const { identity } = resolvePaneIdentity(
    [rec('claude-341', '%900003', 1111), rec('claude-341', '%900005', 2222)],
    { tmuxPane: '%900005', watchPid: 2222, requireWatchPidMatch: true }
  )
  assert.equal(identity?.agentId, 'claude-341', 'current-pid match on this pane is definitive even with a stale dup elsewhere')
})

test('resolvePaneIdentity keeps distinct ids on distinct panes resolving to their own (no false ambiguity)', () => {
  const candidates = [rec('claude-401', '%900003', 1111), rec('claude-402', '%900005', 2222), rec('claude-403', '%900007', 3333)]
  assert.equal(resolvePaneIdentity(candidates, { tmuxPane: '%900005', watchPid: 9999, requireWatchPidMatch: true }).identity?.agentId, 'claude-402')
  assert.equal(resolvePaneIdentity(candidates, { tmuxPane: '%900003', watchPid: 9999, requireWatchPidMatch: true }).identity?.agentId, 'claude-401')
})

test('findDuplicateIdentityClaims flags an identity claiming more than one distinct pane', () => {
  const dup = findDuplicateIdentityClaims([
    { agentId: 'claude-341', tmuxPane: '%900003' },
    { agentId: 'claude-341', tmuxPane: '%900005' },
    { agentId: 'claude-402', tmuxPane: '%900007' }
  ])
  assert.deepEqual(dup, [{ agentId: 'claude-341', panes: ['%900003', '%900005'] }])
})

test('findDuplicateIdentityClaims ignores a single identity on one pane', () => {
  assert.deepEqual(
    findDuplicateIdentityClaims([{ agentId: 'claude-401', tmuxPane: '%900003' }, { agentId: 'claude-402', tmuxPane: '%900005' }]),
    []
  )
})

test('resolvePaneIdentity refuses duplicate self-reported display labels across panes', () => {
  const candidates = [
    rec('claude-401', '%900003', 1111, 0, { displayName: 'cl-shared', operatorCallsign: 'cl-shared' }),
    rec('claude-402', '%900005', 2222, 0, { displayName: 'cl-shared', operatorCallsign: 'cl-shared' })
  ]

  const { identity, reason } = resolvePaneIdentity(candidates, {
    tmuxPane: '%900005',
    watchPid: 2222,
    requireWatchPidMatch: true
  })

  assert.equal(identity, null, 'duplicate operator-facing self-report labels must not be resolved by pid/title freshness')
  assert.equal(reason, PANE_IDENTITY_REASONS.DUPLICATE_DISPLAY_LABEL)
  assert.deepEqual(findDuplicateDisplayLabelClaims(candidates), [{
    label: 'cl-shared',
    agentIds: ['claude-401', 'claude-402'],
    panes: ['%900003', '%900005']
  }])
})
