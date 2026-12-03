import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAttachRequestFromSession,
  buildAttachRequestFromIds,
  buildTerminalHostDescriptor,
  defaultWindowLabelFromIds,
  detectTerminalHostKind,
  planSessionAttach,
  planSessionAttachFromIds,
  SessionAttachOptions
} from '../src/execution/session-terminal-adapter.js'
import { SessionControllerRecord } from '../src/execution/session-controller.js'
import {
  FOCUS_PANE_ID_PLACEHOLDER,
  TerminalAttachPlan,
  TerminalAttachProvider,
  TerminalAttachRequest
} from '../src/execution/terminal-provider.js'
import { fixtureHome } from './support/fixture-home.js'

const linuxHome = fixtureHome('linux', 'u')

function sessionRecord(overrides: Partial<SessionControllerRecord> = {}): SessionControllerRecord {
  const now = '2026-04-24T21:00:00.000Z'
  return {
    backend: 'tmux',
    sessionId: 'abcd1234-0000-0000-0000-000000000001',
    agentId: 'agent-1',
    workspaceId: 'ws-1',
    workspaceSlug: 'ws1',
    hostId: 'host-a',
    tmuxSessionName: 'tns-codorq-ws1-abcd1234',
    state: 'active',
    createdAt: now,
    lastVerifiedAt: now,
    ...overrides
  }
}

function options(overrides: Partial<SessionAttachOptions> = {}): SessionAttachOptions {
  return {
    host: { hostId: 'host-a', kind: 'local' },
    workspaceCwd: '/tmp/ws1',
    preferExisting: false,
    ...overrides
  }
}

test('buildAttachRequestFromSession extracts tmuxSessionName and applies defaults', () => {
  const req = buildAttachRequestFromSession(sessionRecord(), options())
  assert.equal(req.tmuxSessionName, 'tns-codorq-ws1-abcd1234')
  assert.equal(req.host.kind, 'local')
  assert.equal(req.workspaceCwd, '/tmp/ws1')
  assert.equal(req.preferExisting, false)
  assert.equal(req.windowLabel, 'codorq · tns-codorq-ws1-abcd1234', 'windowLabel defaults to tmux session name so reuse survives agent re-registration')
})

test('buildAttachRequestFromSession honors caller windowLabel override', () => {
  const req = buildAttachRequestFromSession(
    sessionRecord(),
    options({ windowLabel: 'my custom title' })
  )
  assert.equal(req.windowLabel, 'my custom title')
})

test('buildAttachRequestFromSession falls back to workspaceSlug+shortId when tmuxSessionName missing (negative guard)', () => {
  // This path is structurally unreachable because assertAttachable refuses the record first,
  // but we exercise the helper indirectly by throwing on the missing-tmuxSessionName case.
  assert.throws(
    () => buildAttachRequestFromSession(sessionRecord({ tmuxSessionName: undefined }), options()),
    /no tmuxSessionName/
  )
})

test('buildAttachRequestFromSession rejects detached but still attachable session gracefully', () => {
  // detached is valid: the operator is attaching back.
  const req = buildAttachRequestFromSession(sessionRecord({ state: 'detached' }), options())
  assert.equal(req.tmuxSessionName, 'tns-codorq-ws1-abcd1234')
})

test('buildAttachRequestFromSession rejects dead session', () => {
  assert.throws(
    () => buildAttachRequestFromSession(sessionRecord({ state: 'dead' }), options()),
    /is dead/
  )
})

test('buildAttachRequestFromSession rejects ending session', () => {
  assert.throws(
    () => buildAttachRequestFromSession(sessionRecord({ state: 'ending' }), options()),
    /is ending/
  )
})

test('buildAttachRequestFromSession rejects starting session', () => {
  assert.throws(
    () => buildAttachRequestFromSession(sessionRecord({ state: 'starting' }), options()),
    /still starting/
  )
})

test('buildAttachRequestFromSession rejects non-tmux backend session', () => {
  assert.throws(
    () => buildAttachRequestFromSession(sessionRecord({ backend: 'fake', tmuxSessionName: undefined }), options()),
    /backend=fake/
  )
})

test('buildAttachRequestFromSession forwards env from options', () => {
  const req = buildAttachRequestFromSession(
    sessionRecord(),
    options({ env: { CODORQ_SESSION_ID: 'sess-xyz' } })
  )
  assert.deepEqual(req.env, { CODORQ_SESSION_ID: 'sess-xyz' })
})

test('planSessionAttach defaults to WezTermAttachProvider', () => {
  const plan = planSessionAttach(sessionRecord(), options())
  assert.equal(plan.provider, 'wezterm')
  assert.equal(plan.spawn.command, 'wezterm')
  const titleIdx = plan.spawn.args.indexOf('--window-title')
  assert.ok(titleIdx >= 0)
  assert.equal(plan.spawn.args[titleIdx + 1], 'codorq · tns-codorq-ws1-abcd1234')
})

test('planSessionAttach with preferExisting=true emits discovery + focus + spawn', () => {
  const plan = planSessionAttach(sessionRecord(), options({ preferExisting: true }))
  assert.ok(plan.discovery)
  assert.ok(plan.matchPolicy)
  assert.ok(plan.focus)
  assert.equal(plan.matchPolicy!.expectedLabel, 'codorq · tns-codorq-ws1-abcd1234')
  assert.ok(plan.focus!.args.includes(FOCUS_PANE_ID_PLACEHOLDER))
})

test('planSessionAttach composes with a caller-supplied provider', () => {
  const calls: TerminalAttachRequest[] = []
  const stub: TerminalAttachProvider = {
    name: 'stub',
    planAttach(request: TerminalAttachRequest): TerminalAttachPlan {
      calls.push(request)
      return {
        provider: 'stub',
        spawn: { command: 'noop', args: [], description: 'stub spawn' }
      }
    }
  }
  const plan = planSessionAttach(sessionRecord(), options({ preferExisting: true }), stub)
  assert.equal(plan.provider, 'stub')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tmuxSessionName, 'tns-codorq-ws1-abcd1234')
  assert.equal(calls[0].preferExisting, true)
})

test('planSessionAttach propagates WSL host requirement through to provider', () => {
  const plan = planSessionAttach(
    sessionRecord(),
    options({
      host: { hostId: 'host-w', kind: 'wsl', wslDistro: 'Ubuntu-22.04' },
      workspaceCwd: `${linuxHome}/ws1`
    })
  )
  const sepIdx = plan.spawn.args.indexOf('--')
  const shellArgv = plan.spawn.args.slice(sepIdx + 1)
  assert.equal(shellArgv[0], 'wsl')
  assert.equal(shellArgv[2], 'Ubuntu-22.04')
})

test('planSessionAttach throws when WSL host missing wslDistro (provider-level)', () => {
  assert.throws(
    () =>
      planSessionAttach(
        sessionRecord(),
        options({ host: { hostId: 'host-w', kind: 'wsl' }, workspaceCwd: `${linuxHome}/ws1` })
      ),
    /wslDistro/
  )
})

test('defaultWindowLabelFromIds prefers tmux session name for re-registration stability', () => {
  assert.equal(
    defaultWindowLabelFromIds('ws1', 'abcd1234-aaaa-bbbb-cccc-dddddddddddd', 'tns-codorq-ws1-abcd1234'),
    'codorq · tns-codorq-ws1-abcd1234'
  )
})

test('defaultWindowLabelFromIds falls back to slug + short id when no tmux name', () => {
  assert.equal(
    defaultWindowLabelFromIds('ws1', 'abcd1234-aaaa-bbbb-cccc-dddddddddddd'),
    'codorq · ws1 · abcd1234'
  )
})

test('detectTerminalHostKind returns wsl when WSL_DISTRO_NAME is set', () => {
  const detected = detectTerminalHostKind({ WSL_DISTRO_NAME: 'Ubuntu-22.04' } as NodeJS.ProcessEnv)
  assert.equal(detected.kind, 'wsl')
  assert.equal(detected.wslDistro, 'Ubuntu-22.04')
})

test('detectTerminalHostKind returns local when WSL env unset or empty', () => {
  assert.deepEqual(detectTerminalHostKind({} as NodeJS.ProcessEnv), { kind: 'local' })
  assert.deepEqual(detectTerminalHostKind({ WSL_DISTRO_NAME: '   ' } as NodeJS.ProcessEnv), { kind: 'local' })
})

test('buildTerminalHostDescriptor honors explicit override over detection', () => {
  const desc = buildTerminalHostDescriptor({ hostId: 'host-x', kind: 'local' })
  assert.equal(desc.kind, 'local')
  assert.equal(desc.hostId, 'host-x')
  assert.equal(desc.wslDistro, undefined)
})

test('buildTerminalHostDescriptor preserves wslDistro when kind=wsl', () => {
  const desc = buildTerminalHostDescriptor({ hostId: 'host-w', kind: 'wsl', wslDistro: 'Ubuntu' })
  assert.equal(desc.kind, 'wsl')
  assert.equal(desc.wslDistro, 'Ubuntu')
})

test('buildAttachRequestFromIds derives tmuxSessionName via canonical scheme and stable label', () => {
  const req = buildAttachRequestFromIds({
    workspaceSlug: 'ws1',
    sessionId: 'abcd1234-0000-0000-0000-000000000001',
    workspaceCwd: '/tmp/ws1',
    preferExisting: true,
    host: { hostId: 'host-a', kind: 'local' }
  })
  assert.equal(req.tmuxSessionName, 'codorq-ws1-abcd1234')
  assert.equal(req.windowLabel, 'codorq · codorq-ws1-abcd1234')
  assert.equal(req.preferExisting, true)
  assert.equal(req.host.kind, 'local')
})

test('buildAttachRequestFromIds defaults host via env detection when omitted', () => {
  const previous = process.env.WSL_DISTRO_NAME
  delete process.env.WSL_DISTRO_NAME
  try {
    const req = buildAttachRequestFromIds({
      workspaceSlug: 'ws1',
      sessionId: 'abcd1234-0000-0000-0000-000000000001',
      workspaceCwd: '/tmp/ws1',
      preferExisting: false
    })
    assert.equal(req.host.kind, 'local')
    assert.ok(req.host.hostId.length > 0)
  } finally {
    if (previous === undefined) delete process.env.WSL_DISTRO_NAME
    else process.env.WSL_DISTRO_NAME = previous
  }
})

test('planSessionAttachFromIds produces a WezTerm plan attached to the canonical tmux name', () => {
  const plan = planSessionAttachFromIds({
    workspaceSlug: 'ws1',
    sessionId: 'abcd1234-0000-0000-0000-000000000001',
    workspaceCwd: '/tmp/ws1',
    preferExisting: true,
    host: { hostId: 'host-a', kind: 'local' }
  })
  assert.equal(plan.provider, 'wezterm')
  const titleIdx = plan.spawn.args.indexOf('--window-title')
  assert.equal(plan.spawn.args[titleIdx + 1], 'codorq · codorq-ws1-abcd1234')
  assert.ok(plan.matchPolicy)
  assert.equal(plan.matchPolicy!.expectedLabel, 'codorq · codorq-ws1-abcd1234')
  const sepIdx = plan.spawn.args.indexOf('--')
  const shellCmd = plan.spawn.args[sepIdx + 3]
  assert.ok(shellCmd.includes(`tmux attach -t 'codorq-ws1-abcd1234'`))
})
