import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_LAUNCH_ROLE,
  LAUNCH_FAMILIES,
  SELECTABLE_LAUNCH_ROLES,
  canLaunch,
  duplicateDisplayNames,
  emptyRosterRow,
  emptyWorkspaceDraft,
  rosterStepErrors,
  workspaceStepErrors,
  type RosterDraft
} from '../web/src/launch/wizard-state.ts'
import { buildLaunchPayload, launchWorkspace } from '../web/src/launch/launch-api.ts'

test('DEFAULT_LAUNCH_ROLE is not lead', () => {
  assert.notEqual(DEFAULT_LAUNCH_ROLE, 'lead')
})

test('SELECTABLE_LAUNCH_ROLES includes lead so operator can opt in', () => {
  assert.ok(SELECTABLE_LAUNCH_ROLES.includes('lead'))
})

test('LAUNCH_FAMILIES covers expected execution families', () => {
  assert.deepEqual([...LAUNCH_FAMILIES], ['claude', 'codex', 'antigravity', 'opencode'])
  assert.equal(
    (LAUNCH_FAMILIES as readonly string[]).includes('gemini'),
    false,
    'launch wizard must expose antigravity instead of legacy gemini'
  )
})

test('emptyWorkspaceDraft defaults', () => {
  const ws = emptyWorkspaceDraft()
  assert.equal(ws.title, '')
  assert.equal(ws.primaryPath, '')
  assert.equal(ws.namespace, 'work')
  assert.equal(ws.worktreeStrategy, 'shared')
})

test('emptyRosterRow defaults to dev / claude / not lead', () => {
  const row = emptyRosterRow()
  assert.equal(row.family, 'claude')
  assert.equal(row.role, 'dev')
  assert.notEqual(row.role, 'lead')
  assert.equal(row.openImmediately, false)
})

test('duplicateDisplayNames detects collisions, ignores blanks', () => {
  const roster: RosterDraft[] = [
    { ...emptyRosterRow(), displayName: 'claude-1' },
    { ...emptyRosterRow(), displayName: 'claude-1' },
    { ...emptyRosterRow(), displayName: '' },
    { ...emptyRosterRow(), displayName: 'codex-1' }
  ]
  assert.deepEqual(duplicateDisplayNames(roster), ['claude-1'])
})

test('workspaceStepErrors flags missing fields', () => {
  const errs = workspaceStepErrors(emptyWorkspaceDraft())
  assert.equal(errs.length, 2) // title + primaryPath; namespace defaults to 'work'
  assert.ok(errs.some(e => e.includes('title')))
  assert.ok(errs.some(e => e.includes('Primary path')))
})

test('workspaceStepErrors empty when filled', () => {
  const errs = workspaceStepErrors({ title: 'X', primaryPath: '/tmp', namespace: 'work', worktreeStrategy: 'shared' })
  assert.deepEqual(errs, [])
})

test('rosterStepErrors flags empty list', () => {
  const errs = rosterStepErrors([])
  assert.equal(errs.length, 1)
  assert.ok(errs[0].includes('at least one agent'))
})

test('rosterStepErrors flags missing display name and duplicates', () => {
  const errs = rosterStepErrors([
    { ...emptyRosterRow(), displayName: '' },
    { ...emptyRosterRow(), displayName: 'a' },
    { ...emptyRosterRow(), displayName: 'a' }
  ])
  assert.ok(errs.some(e => e.includes('row 1')))
  assert.ok(errs.some(e => e.includes('Duplicate')))
})

test('canLaunch true when workspace and roster valid', () => {
  const ws = { title: 'Foo', primaryPath: '/tmp', namespace: 'work', worktreeStrategy: 'shared' }
  const roster: RosterDraft[] = [{ ...emptyRosterRow(), displayName: 'claude-1' }]
  assert.equal(canLaunch(ws, roster), true)
})

test('buildLaunchPayload trims strings and drops empty optional fields', () => {
  const payload = buildLaunchPayload({
    workspace: { title: '  Foo  ', primaryPath: '  /tmp  ', namespace: ' work ', worktreeStrategy: '' },
    roster: [
      { family: 'claude', model: '   ', role: 'dev', displayName: ' c1 ', startupPrompt: '   ', openImmediately: false }
    ],
    launchMode: 'now'
  }) as any
  assert.equal(payload.workspace.title, 'Foo')
  assert.equal(payload.workspace.primaryPath, '/tmp')
  assert.deepEqual(payload.workspace.paths, ['/tmp'])
  assert.equal(payload.workspace.namespace, 'work')
  assert.equal(payload.workspace.worktreeStrategy, undefined)
  assert.equal(payload.roster[0].displayName, 'c1')
  assert.equal(payload.roster[0].model, undefined)
  assert.equal(payload.roster[0].startupPrompt, undefined)
  assert.equal(payload.roster[0].openImmediately, undefined)
  assert.equal(payload.launchMode, 'now')
})

function makeInput() {
  return {
    workspace: { title: 'Foo', primaryPath: '/tmp', namespace: 'work', worktreeStrategy: 'shared' },
    roster: [{ family: 'claude' as const, model: '', role: 'dev' as const, displayName: 'c1', startupPrompt: '', openImmediately: false }],
    launchMode: 'now' as const
  }
}

function mockFetch(response: { status: number; body: any }): typeof fetch {
  return (async () => {
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { 'Content-Type': 'application/json' }
    })
  }) as unknown as typeof fetch
}

test('launchWorkspace happy path returns bindings + degraded:null', async () => {
  const res = await launchWorkspace(makeInput(), mockFetch({
    status: 200,
    body: { workspaceId: 'ws-1', bindings: [{ id: 'b1', workspaceId: 'ws-1', agentId: 'a1', tmuxSessionName: 'tns-s', tmuxWindowIndex: 0, tmuxPaneIndex: 0 }], degraded: null, warnings: [] }
  }))
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.workspaceId, 'ws-1')
    assert.equal(res.bindings.length, 1)
    assert.equal(res.degraded, null)
  }
})

test('launchWorkspace degraded tmux-only surfaces warnings', async () => {
  const res = await launchWorkspace(makeInput(), mockFetch({
    status: 200,
    body: { workspaceId: 'ws-2', bindings: [], degraded: 'tmux-only', warnings: ['wezterm not on PATH'] }
  }))
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.degraded, 'tmux-only')
    assert.deepEqual(res.warnings, ['wezterm not on PATH'])
  }
})

test('launchWorkspace maps 503 TMUX_NOT_INSTALLED to typed failure', async () => {
  const res = await launchWorkspace(makeInput(), mockFetch({
    status: 503,
    body: { code: 'TMUX_NOT_INSTALLED', error: 'tmux missing' }
  }))
  assert.equal(res.ok, false)
  if (!res.ok) {
    assert.equal(res.kind, 'tmux-not-installed')
  }
})

test('launchWorkspace maps 400 to validation failure', async () => {
  const res = await launchWorkspace(makeInput(), mockFetch({
    status: 400,
    body: { error: 'roster duplicates' }
  }))
  assert.equal(res.ok, false)
  if (!res.ok) {
    assert.equal(res.kind, 'validation')
    assert.match(res.message, /duplicates/)
  }
})

test('launchWorkspace maps network error to unknown', async () => {
  const failingFetch = (async () => { throw new Error('boom') }) as unknown as typeof fetch
  const res = await launchWorkspace(makeInput(), failingFetch)
  assert.equal(res.ok, false)
  if (!res.ok) {
    assert.equal(res.kind, 'unknown')
    assert.match(res.message, /boom/)
  }
})
