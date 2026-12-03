import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeSessionStartInput,
  resolveSyncPaneDisplayName,
  syncAgentPaneTitle as syncAgentPaneTitleImpl,
  syncRuntimeSessionPaneTitle as syncRuntimeSessionPaneTitleImpl,
  syncTaskUpdatePaneTitles as syncTaskUpdatePaneTitlesImpl,
  syncWorkspacePaneTitles as syncWorkspacePaneTitlesImpl
} from '../src/mcp/server.js'

// Title formatting fixtures explicitly model successful stable-pane authorization.
// Physical/global refusal and same-owner cases use the real helper in pane-title-ownership.test.ts.
function verifiedTitleService(service: any) {
  service.resolveOwnedPaneTitleTargetAsync ??= async (input: any) => {
    if (service.resolveAgentForPaneEvidenceAsync) {
      const owner = await service.resolveAgentForPaneEvidenceAsync({ tmuxPane: input.tmuxPaneId })
      if (!owner.ok || owner.agentId !== input.agentId) return null
    }
    return input.tmuxPaneId || (input.tmuxSessionName ? '%900999' : null)
  }
  return service
}
const syncAgentPaneTitle = (a: any, s: any, t: any) => syncAgentPaneTitleImpl(a, verifiedTitleService(s), t)
const syncRuntimeSessionPaneTitle = (a: any, s: any, t: any) => syncRuntimeSessionPaneTitleImpl(a, verifiedTitleService(s), t)
const syncTaskUpdatePaneTitles = (a: any, b: any, s: any, t: any) => syncTaskUpdatePaneTitlesImpl(a, b, verifiedTitleService(s), t)
const syncWorkspacePaneTitles = (a: any, s: any, t: any) => syncWorkspacePaneTitlesImpl(a, verifiedTitleService(s), t)

test('normalizeSessionStartInput promotes legacy metadata tmux pane to primary pane id', () => {
  const rejections: Array<{ sessionName: string; reason: string }> = []
  const input = normalizeSessionStartInput({
    agentId: 'codex-codorq-runtime-147',
    workspaceId: 'codorq-runtime',
    metadata: {
      tmuxPane: '%900004',
      tmuxSession: 'default'
    }
  }, (sessionName, reason) => rejections.push({ sessionName, reason }))

  assert.equal(input.primaryPaneId, '%900004')
  // 'default' is the no-real-tmux-session sentinel, not a name-scope judgement — the one
  // rejected value, and the rejection is reported with a reason rather than silent.
  assert.equal(input.tmuxSessionName, undefined)
  assert.deepEqual(rejections, [{ sessionName: 'default', reason: 'generic_terminal_session_sentinel' }])
})

test('normalizeSessionStartInput keeps explicit session fields over metadata fallbacks', () => {
  const input = normalizeSessionStartInput({
    agentId: 'codex-codorq-runtime-147',
    workspaceId: 'codorq-runtime',
    tmuxSessionName: 'tns-codorq',
    primaryPaneId: '%900007',
    primaryWindowIndex: 1,
    metadata: {
      tmuxPane: '%900004',
      tmuxSession: 'tns-codorq-host2-storefront-web-v2',
      tmuxWindowIndex: 9
    }
  })

  assert.equal(input.primaryPaneId, '%900007')
  assert.equal(input.primaryWindowIndex, 1)
  assert.equal(input.tmuxSessionName, 'tns-codorq')
})

// Task c3bb4df5: this test used to assert that a reported session name survives only when it
// matches a workspace-derived allowlist (plus a hardcoded codorq-runtime -> 'codorq' special
// case), which silently stripped the session name for every workspace not named after its
// session. That premise was wrong — pane/workspace association is decided by stored bindings,
// never by the session's name — so the reported name now survives for ANY workspace, proven here
// with a workspace id that matches no name pattern of session 'codorq' at all.
test('normalizeSessionStartInput keeps the reported tmux session name for a workspace not named after it', () => {
  const rejections: string[] = []
  const input = normalizeSessionStartInput({
    agentId: 'claude-shop-bo-3',
    workspaceId: 'shop-bo',
    metadata: {
      tmuxPane: '%900004',
      tmuxSession: 'tns-codorq',
      tmuxWindowIndex: 1
    }
  }, (sessionName) => rejections.push(sessionName))

  assert.equal(input.primaryPaneId, '%900004')
  assert.equal(input.primaryWindowIndex, 1)
  assert.equal(input.tmuxSessionName, 'tns-codorq')
  assert.deepEqual(rejections, [])
})

test('resolveSyncPaneDisplayName prefers operator callsign when present', () => {
  const displayName = resolveSyncPaneDisplayName({
    id: 'codex-codorq-runtime-3',
    family: 'codex',
    displayName: 'fa3825f7',
    roles: ['dev'],
    metadata: { logicalDisplayName: 'codex-codorq-3', operatorCallsign: 'cx-codorq-gamma' }
  })

  assert.equal(displayName, 'cx-codorq-gamma')
})

test('resolveSyncPaneDisplayName replaces generic displayName hash with compact fallback', () => {
  const displayName = resolveSyncPaneDisplayName({
    id: 'codex-codorq-runtime-3',
    family: 'codex',
    displayName: 'fa3825f7',
    roles: ['dev']
  })

  assert.equal(displayName, 'codex-gamma')
})

test('resolveSyncPaneDisplayName converts legacy logical ordinal to named slot', () => {
  const displayName = resolveSyncPaneDisplayName({
    id: 'codex-codorq-runtime-3',
    family: 'codex',
    displayName: 'fa3825f7',
    roles: ['dev'],
    metadata: { logicalDisplayName: 'codex-codorq-3' }
  })

  assert.equal(displayName, 'codex-codorq-gamma')
})

test('resolveSyncPaneDisplayName keeps explicit non-generic displayName unchanged', () => {
  const displayName = resolveSyncPaneDisplayName({
    id: 'codex-codorq-runtime-4',
    family: 'codex',
    displayName: 'codex-observer',
    roles: ['lead']
  })

  assert.equal(displayName, 'codex-observer')
})


test('resolveSyncPaneDisplayName prefers current explicit displayName over stale metadata labels', () => {
  const displayName = resolveSyncPaneDisplayName({
    id: 'codex-codorq-runtime-99',
    family: 'codex',
    displayName: 'cx-codorq-alpha',
    roles: ['dev'],
    metadata: {
      logicalDisplayName: 'codex-codorq-qa',
      operatorLabel: 'cx-codorq-qa stale',
      operatorCallsign: 'cx-codorq-qa stale'
    }
  })

  assert.equal(displayName, 'cx-codorq-alpha')
})

test('resolveSyncPaneDisplayName rejects a leaked <callsign>.<n> label instead of adopting it as this agent\'s own (3b1f0317)', () => {
  const displayName = resolveSyncPaneDisplayName({
    id: 'claude-orb2-8',
    workspaceId: 'orb2',
    family: 'claude',
    displayName: 'cl-orb2-lead.17',
    roles: ['dev']
  })

  assert.equal(displayName, 'cl-orb2-8')
})

test('resolveSyncPaneDisplayName prefers the agent\'s own uncontested callsign over the synthetic fallback when only the explicit label is polluted (f95d7832)', () => {
  // Same incident as the test above, but the agent's metadata carries its own genuinely-earned
  // callsign. Rejecting the
  // pane-title-leaked explicit label must not throw away a real, uncontested identity the
  // function already resolved one step earlier.
  const displayName = resolveSyncPaneDisplayName({
    id: 'claude-orb2-8',
    workspaceId: 'orb2',
    family: 'claude',
    displayName: 'cl-orb2-lead.17',
    roles: ['dev'],
    metadata: { operatorCallsign: 'cl-orb2-gamma' }
  })

  assert.equal(displayName, 'cl-orb2-gamma')
})

test('resolveSyncPaneDisplayName never composes <resolved>.<hash> from another agent on collision', () => {
  const displayName = resolveSyncPaneDisplayName(
    {
      id: 'claude-orb2-8',
      workspaceId: 'orb2',
      family: 'claude',
      displayName: 'cl-orb2-lead', // trying to adopt the lead's own (still-valid-shaped) label
      roles: ['dev']
    },
    ['cl-orb2-lead'] // collision: another live agent already holds this exact label
  )

  assert.equal(displayName, 'cl-orb2-8')
  assert.ok(!displayName.includes('.'), 'fallback must never be a dot-suffixed composition of another label')
})

test('syncAgentPaneTitle prefers validated stable pane over mutable binding coordinates for active task title', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [
        {
          id: '0f50b4bf-5050-4f91-90b6-92ef13055a73',
          title: 'Tmux title sync: include current task title or idle state',
          status: 'in_progress'
        }
      ],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({ primaryPaneId: '%900017' }),
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxPaneIndex: 0
    })
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-99',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-runtime-99', status: 'active',
    roles: ['dev'],
    model: 'gpt-5.3-codex-spark',
    sessionId: 'runtime-session-99'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'by-id')
  assert.equal(calls[0].args[0], '%900017')
  assert.match(String(calls[0].args[1]), /Tmux title sync/)
})


test('syncAgentPaneTitle targets the bound tmux window pane and persists refreshed title', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const persisted: Array<{ agentId: string; workspaceId: string; title: string }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2,
      paneTitle: 'cl-codorq-alpha dev/rev/qa · idle'
    }),
    updateTerminalBindingPaneTitle: async (agentId: string, workspaceId: string, title: string) => {
      persisted.push({ agentId, workspaceId, title })
    }
  } as any

  await syncAgentPaneTitle({
    id: 'claude-codorq-runtime-325',
    workspaceId: 'codorq-runtime',
    family: 'claude',
    displayName: 'cl-codorq-280', status: 'active',
    roles: ['dev', 'reviewer', 'qa'],
    sessionId: 'runtime-session-325'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'by-id')
  assert.equal(calls[0].args[0], '%900999')
  assert.match(String(calls[0].args[1]), /^cl-codorq-280 /)
  assert.doesNotMatch(String(calls[0].args[1]), /cl-codorq-alpha/)
  assert.deepEqual(persisted, [{
    agentId: 'claude-codorq-runtime-325',
    workspaceId: 'codorq-runtime',
    title: String(calls[0].args[1])
  }])
})

test('successor rebind replaces stale prior-family pane title and foreign WezTerm window title', async () => {
  const paneCalls: Array<{ target: string; title: string }> = []
  const wezTermCalls: Array<{ paneId: string; title: string }> = []
  const persisted: string[] = []
  const service = {
    listActiveAgentInstancesAsync: async () => [],
    getAgentInstanceByIdAsync: async () => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [{
        id: '08c36660-9dbe-4f48-a08e-3089e6706fb1',
        title: 'Keep idle Codex wakeability stable',
        status: 'in_progress'
      }],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({ sessionId: 'successor-session', primaryPaneId: '%900481' }),
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-shared',
      tmuxWindowIndex: 2,
      tmuxPaneIndex: 4,
      weztermWindowId: '47',
      paneTitle: 'ag-codorq-alpha DRQ · idle'
    }),
    getWorkspaceByIdAsync: async () => ({ id: 'codorq-runtime', title: 'Codorq Runtime' }),
    updateTerminalBindingPaneTitle: async (_agentId: string, _workspaceId: string, title: string) => persisted.push(title)
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-327',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-beta',
    status: 'active',
    roles: ['dev'],
    sessionId: 'successor-session'
  }, service, {
    setPaneTitleById: (target: string, title: string) => paneCalls.push({ target, title }),
    verifyWezTermPaneForTmux: (paneId: string, tmuxPane: string) => paneId === '47' && tmuxPane === '%900481',
    setWezTermTitles: (paneId: string, title: string) => wezTermCalls.push({ paneId, title })
  } as any)

  assert.equal(paneCalls.length, 1)
  assert.equal(paneCalls[0]?.target, '%900481')
  assert.match(paneCalls[0]?.title || '', /^cx-codorq-beta /)
  assert.match(paneCalls[0]?.title || '', /Keep idle Codex wakeability stable/)
  assert.doesNotMatch(paneCalls[0]?.title || '', /ag-codorq-alpha/)
  assert.deepEqual(persisted, [paneCalls[0]?.title])
  assert.deepEqual(wezTermCalls, [{ paneId: '47', title: 'Codorq Runtime' }])
})

test('syncAgentPaneTitle uses compact multi-role hint and session model fallback', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({
      sessionId: 'runtime-session-325',
      primaryPaneId: '%900481',
      model: 'claude-opus-4-8',
      effortLevel: 'high'
    }),
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2
    })
  } as any

  await syncAgentPaneTitle({
    id: 'claude-codorq-runtime-325',
    workspaceId: 'codorq-runtime',
    family: 'claude',
    displayName: 'cl-codorq-alpha',
    status: 'active',
    roles: ['dev', 'reviewer', 'qa'],
    sessionId: 'runtime-session-325'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'by-id')
  assert.equal(calls[0].args[0], '%900481')
  assert.match(String(calls[0].args[1]), /^cl-codorq-alpha DRQ o48-high · idle$/)
})

test('syncAgentPaneTitle falls back to primaryPaneId when no terminal binding exists', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({ primaryPaneId: '%900017', tmuxSessionName: 'tns-codorq' }),
    getTerminalBinding: async () => null
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-99',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-99',
    status: 'active',
    roles: ['dev'],
    sessionId: 'runtime-session-99'
  }, service, {
    applySessionDisplayOptions: (...args: unknown[]) => { calls.push({ kind: 'display', args }) },
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], { kind: 'display', args: ['tns-codorq'] })
  assert.equal(calls[1].kind, 'by-id')
  assert.equal(calls[1].args[0], '%900017')
  // Pane title leads with the operator callsign.
  assert.match(String(calls[1].args[1]), /^cx-codorq-99 /)
})

test('syncAgentPaneTitle uses primaryPaneId when session has generic default terminal name', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({
      sessionId: 'runtime-session-147',
      workspaceId: 'codorq-runtime',
      primaryPaneId: '%900004',
      tmuxSessionName: 'default',
      model: 'gpt-5.5'
    }),
    getTerminalBinding: async () => null
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-147',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-481',
    status: 'active',
    roles: ['qa'],
    sessionId: 'runtime-session-147'
  }, service, {
    applySessionDisplayOptions: (...args: unknown[]) => { calls.push({ kind: 'display', args }) },
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'by-id')
  assert.equal(calls[0].args[0], '%900004')
  assert.match(String(calls[0].args[1]), /^cx-codorq-481 qa gpt-5.5 · idle$/)
})

test('syncAgentPaneTitle repairs tmux pane-border display options before writing bound title', async () => {
  const events: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 7,
      paneTitle: ''
    })
  } as any

  await syncAgentPaneTitle({
    id: 'claude-codorq-runtime-331',
    workspaceId: 'codorq-runtime',
    family: 'claude',
    displayName: 'cl-codorq-329',
    status: 'active',
    roles: ['reviewer'],
    model: 'claude-opus-4-8',
    sessionId: 'runtime-session-331'
  }, service, {
    applySessionDisplayOptions: (...args: unknown[]) => { events.push({ kind: 'display', args }) },
    setPaneTitleById: (...args: unknown[]) => { events.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { events.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(events.length, 2)
  assert.deepEqual(events[0], { kind: 'display', args: ['tns-codorq'] })
  assert.equal(events[1].kind, 'by-id')
  assert.equal(events[1].args[0], '%900999')
  assert.match(String(events[1].args[1]), /^cl-codorq-329 reviewer o48 /)
})

test('syncAgentPaneTitle does not fall back to mutable coordinates after a validated stable write fails', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({ primaryPaneId: '%missing' }),
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxPaneIndex: 1
    })
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-37',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-runtime-37', status: 'active',
    roles: ['qa'],
    sessionId: 'runtime-session-37'
  }, service, {
    setPaneTitleById: () => { throw new Error('stale pane') },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 0)
})


test('syncAgentPaneTitle skips writing when direct binding status is stale (pane re-bound to another agent)', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const persisted: Array<unknown> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 3,
      status: 'stale'
    }),
    updateTerminalBindingPaneTitle: async (...args: unknown[]) => { persisted.push(args) }
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-39',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-alpha',
    status: 'active',
    roles: ['reviewer'],
    sessionId: 'runtime-session-39'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 0, 'no tmux writes when binding is stale (pane belongs to another agent now)')
  assert.equal(persisted.length, 0, 'binding pane_title must not be persisted when binding is stale')
})

test('syncAgentPaneTitle refuses stale direct binding when current pane evidence belongs to newer occupant', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const persisted: Array<unknown> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => ({
      sessionId: 'runtime-session-166',
      workspaceId: 'codorq-runtime',
      primaryPaneId: '%900684',
      tmuxSessionName: 'tns-codorq'
    }),
    getTerminalBinding: async () => ({
      sessionId: 'runtime-session-166',
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 8,
      status: 'live'
    }),
    listTerminalBindings: async () => ([]),
    resolveAgentForPaneEvidenceAsync: async () => ({
      ok: true,
      workspaceId: 'codorq-runtime',
      agentId: 'codex-codorq-runtime-171',
      sessionId: 'runtime-session-171',
      family: 'codex',
      displayName: 'cx-codorq-545',
      evidence: ['runtime_session.primaryPaneId']
    }),
    updateTerminalBindingPaneTitle: async (...args: unknown[]) => { persisted.push(args) }
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-166',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-beta',
    status: 'active',
    roles: ['dev'],
    sessionId: 'runtime-session-166'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 0, 'stale 166 must not stamp pane title owned by current 171')
  assert.equal(persisted.length, 0, 'stale title must not be persisted onto the old binding')
})

test('syncAgentPaneTitle uses session-matched binding when direct agent binding is stale or missing', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({ sessionId: 'runtime-session-99' }),
    getTerminalBinding: async () => ({
      sessionId: 'old-runtime-session-99',
      tmuxSessionName: 'tns-codorq',
      tmuxPaneIndex: 2,
      status: 'stale'
    }),
    listTerminalBindings: async () => ([
      {
        sessionId: 'runtime-session-99',
        tmuxSessionName: 'tns-codorq',
        tmuxPaneIndex: 4,
        status: 'live'
      }
    ])
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-99',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-alpha',
    roles: ['dev'],
    sessionId: 'runtime-session-99'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[0], '%900999')
  assert.match(String(calls[0].args[1]), /cx-codorq-alpha/)
})

test('syncAgentPaneTitle avoids stale live binding from another session when no rebound exists', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({
      sessionId: 'runtime-session-99',
      tmuxSessionName: 'tns-codorq',
      primaryPaneId: '%900017'
    }),
    getTerminalBinding: async () => ({
      sessionId: 'old-runtime-session-99',
      tmuxSessionName: 'tns-codorq',
      tmuxPaneIndex: 2,
      status: 'live'
    }),
    listTerminalBindings: async () => ([])
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-99',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-alpha',
    roles: ['dev'],
    sessionId: 'runtime-session-99'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'by-id')
  assert.equal(calls[0].args[0], '%900017')
  assert.match(String(calls[0].args[1]), /cx-codorq-alpha/)
})

test('syncAgentPaneTitle skips title writes when runtime session cannot be re-bound', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => ({
      sessionId: 'runtime-session-77',
      tmuxSessionName: 'tns-codorq'
    }),
    getTerminalBinding: async () => ({
      sessionId: 'old-runtime-session-77',
      tmuxSessionName: 'tns-codorq',
      tmuxPaneIndex: 9,
      status: 'live'
    }),
    listTerminalBindings: async () => ([])
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-77',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-77',
    roles: ['qa'],
    sessionId: 'runtime-session-77'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 0)
})

// Task c3bb4df5: this test used to assert the allowlist itself — an agent whose live binding sat
// in a tmux session not named after its workspace was skipped with a workspace_session_mismatch
// diagnostic. That premise silently disabled title sync for every workspace sharing a session
// (three client workspaces all share session 'codorq' today). Ownership is the stored
// binding: the agent's own live binding is written wherever it is, and genuine takeover is
// covered by the newer-occupant test above ('refuses stale direct binding when current pane
// evidence belongs to newer occupant').
test('syncAgentPaneTitle writes the title for a live binding in a tmux session not named after the workspace', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const persisted: Array<unknown[]> = []
  const service = {
    listActiveAgentInstancesAsync: async () => [],
    getAgentInstanceByIdAsync: async (_id: string) => null,
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => ({
      sessionId: 'runtime-session-99',
      workspaceId: 'codorq-runtime',
      tmuxSessionName: 'tns-codorq-host2-storefront-web-v2',
      primaryPaneId: '%901322'
    }),
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq-host2-storefront-web-v2',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 5,
      status: 'live'
    }),
    updateTerminalBindingPaneTitle: async (...args: unknown[]) => { persisted.push(args) }
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-99',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-codorq-alpha',
    roles: ['dev'],
    sessionId: 'runtime-session-99'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1, 'the agent\'s own live binding gets its title written regardless of the session\'s name')
  assert.equal(calls[0]?.kind, 'by-id')
  assert.equal(calls[0]?.args?.[0], '%901322')
  assert.equal(persisted.length, 1, 'the written title is persisted, not a mismatch diagnostic')
  assert.deepEqual(persisted[0]?.slice(0, 2), ['codex-codorq-runtime-99', 'codorq-runtime'])
  assert.doesNotMatch(String(persisted[0]?.[2]), /workspace_session_mismatch/)
})

test('syncRuntimeSessionPaneTitle updates only the session agent and never sweeps workspace peers', async () => {
  const resolvedAgentIds: string[] = []
  const calls: string[] = []
  const service = {
    listActiveAgentInstancesAsync: async () => [
      { id: 'agent-target', workspaceId: 'codorq-runtime', family: 'codex', displayName: 'cx-target', status: 'active', roles: ['dev'] },
      { id: 'agent-peer-1', workspaceId: 'codorq-runtime', family: 'claude', displayName: 'cl-peer-1', status: 'active', roles: ['dev'] },
      { id: 'agent-peer-2', workspaceId: 'codorq-runtime', family: 'claude', displayName: 'cl-peer-2', status: 'active', roles: ['dev'] }
    ],
    getAgentInstanceByIdAsync: async (id: string) => {
      resolvedAgentIds.push(id)
      if (id === 'agent-target') {
        return { id, workspaceId: 'codorq-runtime', family: 'codex', displayName: 'cx-target', status: 'active', roles: ['dev'], sessionId: 'session-target' }
      }
      throw new Error(`unexpected peer title sync for ${id}`)
    },
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => ({ sessionId: 'session-target', workspaceId: 'codorq-runtime', agentId: 'agent-target' }),
    getTerminalBinding: async (id: string) => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: id === 'agent-target' ? 1 : 9, status: 'live' })
  } as any

  await syncRuntimeSessionPaneTitle({
    sessionId: 'session-target',
    workspaceId: 'codorq-runtime',
    agentId: 'agent-target'
  } as any, service, {
    setPaneTitleById: (...args: any[]) => { calls.push(`${args[0]}:${args[1]}`) }
  } as any)

  assert.deepEqual(resolvedAgentIds.filter(id => id !== 'agent-target'), [])
  assert.equal(calls.length, 1)
  assert.match(calls[0], /^%900999:cx-target /)
  assert.doesNotMatch(calls[0], /peer/)
})


test('syncAgentPaneTitle shows assigned review work instead of idle', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [
        {
          id: 'review-task',
          title: 'Review payload envelope changes',
          status: 'ready_for_review'
        }
      ],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxPaneIndex: 2
    })
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-39',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-runtime-39', status: 'active',
    roles: ['reviewer'],
    sessionId: 'runtime-session-39'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.match(String(calls[0].args[1]), /Review payload envelope chang/)
  assert.doesNotMatch(String(calls[0].args[1]), /· idle/)
})

test('syncAgentPaneTitle shows in_progress task label after task_update trigger', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [
        {
          id: 'task-abc',
          title: 'Terminal title sync: refresh pane title on agent task/activity state changes',
          status: 'in_progress'
        }
      ],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 0 })
  } as any

  await syncAgentPaneTitle({
    id: 'claude-codorq-runtime-325',
    workspaceId: 'codorq-runtime',
    family: 'claude',
    displayName: 'cl-codorq-alpha', status: 'active',
    roles: ['dev'],
    sessionId: 'session-325'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.match(String(calls[0].args[1]), /Terminal title sync/)
  assert.doesNotMatch(String(calls[0].args[1]), /idle/)
})

test('syncAgentPaneTitle shows review_in_progress task label', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [{ id: 'task-rev', title: 'Runtime continuity fix', status: 'review_in_progress' }],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 1 })
  } as any

  await syncAgentPaneTitle({
    id: 'cl-review-agent',
    workspaceId: 'codorq-runtime',
    family: 'claude',
    displayName: 'cl-codorq-beta', status: 'active',
    roles: ['reviewer'],
    sessionId: 'session-rev'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.match(String(calls[0].args[1]), /Runtime continuity fix/)
  assert.doesNotMatch(String(calls[0].args[1]), /idle/)
})

test('syncAgentPaneTitle shows idle when no in_progress or assigned work exists', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 2 })
  } as any

  await syncAgentPaneTitle({
    id: 'cl-idle-agent',
    workspaceId: 'codorq-runtime',
    family: 'claude',
    displayName: 'cl-codorq-gamma', status: 'active',
    roles: ['dev'],
    sessionId: 'session-idle'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.match(String(calls[0].args[1]), /idle/)
})

test('syncAgentPaneTitle shows assigned QA work instead of idle', async () => {
  const calls: Array<{ kind: string; args: unknown[] }> = []
  const service = { listActiveAgentInstancesAsync: async () => [], getAgentInstanceByIdAsync: async (id: string) => null,
    workspaceMyWork: async () => ({
      ok: true,
      myInProgress: [],
      assignedToMe: [
        {
          id: 'qa-task',
          title: 'QA operator cockpit audit',
          status: 'ready_for_qa'
        }
      ],
      channelAttention: []
    }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({
      tmuxSessionName: 'tns-codorq',
      tmuxPaneIndex: 3
    })
  } as any

  await syncAgentPaneTitle({
    id: 'codex-codorq-runtime-37',
    workspaceId: 'codorq-runtime',
    family: 'codex',
    displayName: 'cx-runtime-37', status: 'active',
    roles: ['qa'],
    sessionId: 'runtime-session-37'
  }, service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ kind: 'by-id', args }) },
    setPaneTitle: (...args: unknown[]) => { calls.push({ kind: 'binding', args }) }
  } as any)

  assert.equal(calls.length, 1)
  assert.match(String(calls[0].args[1]), /QA operator cockpit audit/)
  assert.doesNotMatch(String(calls[0].args[1]), /· idle/)
})

test('syncTaskUpdatePaneTitles syncs both actor and assignee when they differ', async () => {
  const resolvedAgentIds: string[] = []
  const calls: Array<{ agentId: string }> = []

  const service = { listActiveAgentInstancesAsync: async () => [],
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 0 }),
    getAgentInstanceByIdAsync: async (id: string) => {
      resolvedAgentIds.push(id)
      return {
        id,
        workspaceId: 'codorq-runtime',
        family: 'claude',
        displayName: `agent-${id}`,
        roles: ['dev'],
        sessionId: `session-${id}`,
        status: 'active'
      }
    }
  } as any

  await syncTaskUpdatePaneTitles('lead-actor-id', 'worker-assignee-id', service, {
    setPaneTitleById: (...args: unknown[]) => { calls.push({ agentId: String(args[1]).split(' ')[0] }) }
  } as any)

  assert.deepEqual([...new Set(resolvedAgentIds)].sort(), ['lead-actor-id', 'worker-assignee-id'])
  assert.equal(calls.length, 2)
})

test('syncWorkspacePaneTitles disambiguates colliding names', async () => {
  const calls: string[] = []
  const service = {
    listActiveAgentInstancesAsync: async () => [
      { id: 'agent-1', workspaceId: 'codorq-runtime', family: 'codex', displayName: 'cx-alpha', status: 'active', roles: ['dev'] },
      { id: 'agent-2', workspaceId: 'codorq-runtime', family: 'claude', displayName: 'cx-alpha', status: 'active', roles: ['dev'] }
    ],
    getAgentInstanceByIdAsync: async (id: string) => {
       if (id === 'agent-1') return { id: 'agent-1', workspaceId: 'codorq-runtime', family: 'codex', displayName: 'cx-alpha', status: 'active', roles: ['dev'] }
       return { id: 'agent-2', workspaceId: 'codorq-runtime', family: 'claude', displayName: 'cx-alpha', status: 'active', roles: ['dev'] }
    },
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async (id: string) => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: id === 'agent-1' ? 1 : 2 })
  } as any

  await syncWorkspacePaneTitles('codorq-runtime', service, {
    setPaneTitleById: (...args: any[]) => { calls.push(args[1]) }
  } as any)

  assert.equal(calls.length, 2)
  // Precise, not a permissive alternation: the deterministic <family>-<workspace>-<shortid>
  // fallback must never compose <label>.<suffix> from the colliding label itself (3b1f0317).
  assert.match(calls[0], /^cx-codorq-1 /, `expected agent-1's deterministic fallback, got "${calls[0]}"`)
  assert.match(calls[1], /^cl-codorq-2 /, `expected agent-2's deterministic fallback, got "${calls[1]}"`)
})

test('syncWorkspacePaneTitles skips historical inactive agents', async () => {
  const calls: string[] = []
  const service = {
    listActiveAgentInstancesAsync: async () => [
      { id: 'agent-active', workspaceId: 'codorq-runtime', family: 'codex', displayName: 'cx-active', status: 'active', roles: ['dev'] },
      { id: 'agent-old', workspaceId: 'codorq-runtime', family: 'claude', displayName: 'cl-old', status: 'expired', roles: ['dev'] }
    ],
    getAgentInstanceByIdAsync: async (id: string) => {
      if (id === 'agent-active') return { id: 'agent-active', workspaceId: 'codorq-runtime', family: 'codex', displayName: 'cx-active', status: 'active', roles: ['dev'] }
      return { id: 'agent-old', workspaceId: 'codorq-runtime', family: 'claude', displayName: 'cl-old', status: 'expired', roles: ['dev'] }
    },
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async (id: string) => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: id === 'agent-active' ? 1 : 2 })
  } as any

  await syncWorkspacePaneTitles('codorq-runtime', service, {
    setPaneTitleById: (...args: any[]) => { calls.push(args[1]) }
  } as any)

  assert.equal(calls.length, 1)
  assert.match(calls[0], /^cx-active /)
})

test('syncAgentPaneTitle refreshes stale status segments', async () => {
  const calls: string[] = []
  const service = {
    listActiveAgentInstancesAsync: async () => [],
    // Service returns LIVE agent
    getAgentInstanceByIdAsync: async () => ({
      id: 'agent-1',
      workspaceId: 'codorq-runtime',
      family: 'codex',
      displayName: 'cx-alpha',
      status: 'active',
      roles: ['dev']
    }),
    workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
    getRuntimeSessionByIdAsync: async () => null,
    getTerminalBinding: async () => ({ tmuxSessionName: 'tns-codorq', tmuxPaneIndex: 1 })
  } as any

  // Pass an EXPIRED agent object to syncAgentPaneTitle
  await syncAgentPaneTitle({
    id: 'agent-1',
    workspaceId: 'codorq-runtime',
    status: 'expired'
  } as any, service, {
    setPaneTitleById: (...args: any[]) => { calls.push(args[1]) }
  } as any)

  assert.equal(calls.length, 1)
  // It should NOT show expired because it re-fetched from service
  assert.doesNotMatch(calls[0], /expired/)
  assert.match(calls[0], /idle/)
})

for (const result of ['foreign', 'unavailable', 'throws']) {
  test(`syncAgentPaneTitle retains owned tmux title but skips unverified outer pane: ${result}`, async () => {
    const paneCalls: string[] = []
    const outerCalls: string[] = []
    const service = {
      listActiveAgentInstancesAsync: async () => [],
      getAgentInstanceByIdAsync: async () => null,
      workspaceMyWork: async () => ({ ok: true, myInProgress: [], assignedToMe: [], channelAttention: [] }),
      getRuntimeSessionByIdAsync: async () => ({ primaryPaneId: '%900481' }),
      getTerminalBinding: async () => ({ status: 'live', tmuxPaneId: '%900481', weztermWindowId: '99' }),
      getWorkspaceByIdAsync: async () => { throw new Error('unverified outer pane must not load title') }
    } as any
    await syncAgentPaneTitle({ id: 'owner', workspaceId: 'owned', sessionId: 'session', roles: ['dev'] }, service, {
      setPaneTitleById: (pane: string) => paneCalls.push(pane),
      verifyWezTermPaneForTmux: (pane: string, tmuxPane: string) => {
        assert.equal(pane, '99')
        assert.equal(tmuxPane, '%900481')
        if (result === 'throws') throw new Error('lookup unavailable')
        return false
      },
      setWezTermTitles: (pane: string) => outerCalls.push(pane)
    })
    assert.deepEqual(paneCalls, ['%900481'])
    assert.deepEqual(outerCalls, [])
  })
}
