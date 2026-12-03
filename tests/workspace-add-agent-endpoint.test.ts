import test from 'node:test'
import assert from 'node:assert/strict'
import { handleAddAgentApi, type AddAgentDependencies } from '../src/web/routes/workspace-add-agent.js'
import { AgentWindowAllocationUnknown, allocateAgentWindow, buildWorkspaceSessionName, prepareAgentWindow, submitAgentCommand, TmuxCommandFailed, TmuxNotInstalled, type TmuxRunResult } from '../src/terminal/tmux-orchestrator.js'

// Task 88fe9e0e: the operator adds one agent to an existing workspace. The workspace is read, never
// written; exactly one agent is registered and launched in its own new tmux window; a failed launch
// withdraws the registration so a retry does not leave a duplicate.

// The route derives the tmux session from the workspace id with the real generator, so the id is
// namespaced: the derived session can never name a real workspace's session (tests/test-pane-id-namespacing).
const WORKSPACE = { id: 'tns-add-agent', title: 'Runtime', namespace: 'work', primaryPath: '/repo', status: 'active', metadata: {} }
const SESSION = buildWorkspaceSessionName(WORKSPACE.id)

function familyPolicy(overrides: Record<string, unknown> = {}) {
  const entries: Record<string, unknown> = {}
  for (const family of ['codex', 'claude', 'antigravity', 'opencode']) {
    entries[family] = { family, effective: true, effectiveMode: 'enabled', configuredGlobal: true, configuredWorkspace: 'inherit', source: 'global', ...(overrides[family] as object) }
  }
  return entries
}

function makeService(opts: { workspace?: any; activeAgents?: any[]; policy?: any; bindingFails?: boolean; registeredLabel?: string } = {}) {
  const calls: Record<string, any[]> = { register: [], unregister: [], binding: [], deleteBinding: [], runtime: [], update: [] }
  const active = [...(opts.activeAgents ?? [])]
  const bindings: any[] = []
  let next = 0
  const service = {
    getWorkspaceByIdAsync: async (id: string) => (id === (opts.workspace ?? WORKSPACE).id ? (opts.workspace ?? WORKSPACE) : null),
    getEffectiveAgentFamilyPolicyAsync: async () => opts.policy ?? familyPolicy(),
    listActiveAgentInstancesAsync: async () => active.slice(),
    // Production record shape: the operator callsign is displayName/operatorLabel, while
    // metadata.displayName holds the internal logical id (agents-service.ts).
    registerAgentInstance: async (input: any) => {
      calls.register.push(input)
      const id = `agent-new-${++next}`
      const label = opts.registeredLabel ?? input.metadata.displayName
      const agent = { ...input, id, status: 'active', displayName: label, operatorLabel: label, logicalName: `${input.family}-ws-1-${next}`,
        metadata: { ...input.metadata, displayName: `${input.family}-ws-1-${next}` } }
      active.push(agent)
      return agent
    },
    unregisterAgentInstanceAsync: async (agentId: string, reason: string) => {
      calls.unregister.push({ agentId, reason })
      const index = active.findIndex(agent => agent.id === agentId)
      if (index >= 0) active.splice(index, 1)
      return index >= 0
    },
    startRuntimeSessionAsync: async (input: any) => { calls.runtime.push(input); return input },
    updateAgentInstanceAsync: async (input: any) => { calls.update.push(input); return input },
    createTerminalBinding: async (input: any) => {
      calls.binding.push(input)
      if (opts.bindingFails) throw new Error('binding conflict')
      const binding = { id: `binding-${calls.binding.length}`, status: 'live', ...input }
      bindings.push(binding)
      return binding
    },
    deleteTerminalBinding: async (id: string) => {
      calls.deleteBinding.push(id)
      const index = bindings.findIndex(binding => binding.id === id)
      if (index >= 0) bindings.splice(index, 1)
    }
  }
  return { service: service as any, calls, active, bindings }
}

type Window = { createdSession: boolean; windowIndex: number; paneIndex: number; paneId: string }

function makeDeps(overrides: Partial<AddAgentDependencies> = {}) {
  const windows: any[] = []
  const prepared: any[] = []
  const submitted: Array<{ paneId: string; command: string }> = []
  const killed: string[] = []
  const wezterm: any[] = []
  const events: any[] = []
  const deps: Partial<AddAgentDependencies> = {
    ensureTmuxInstalled: () => {},
    allocateAgentWindow: (input): Window => { windows.push(input); return { createdSession: false, windowIndex: 3, paneIndex: 1, paneId: '%42' } },
    prepareAgentWindow: (window, input) => { prepared.push({ window, input }) },
    submitAgentCommand: (paneId, command) => { submitted.push({ paneId, command }); return { submitted: true } },
    killPaneById: (paneId) => { killed.push(paneId) },
    openWezTermForTmuxSession: (input) => { wezterm.push(input); return { ok: true, paneId: '7', tmuxSessionName: input.tmuxSessionName, tabTitle: 'Runtime' } },
    publishLaunchEvent: (evt) => events.push(evt),
    ...overrides
  }
  return { deps, windows, prepared, submitted, killed, wezterm, events }
}

function run(service: any, deps: Partial<AddAgentDependencies>, body: unknown): Promise<{ status: number; data: any }> {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  const req: any = { on: (event: string, cb: any) => (event === 'data' ? cb(Buffer.from(raw)) : event === 'end' ? cb() : undefined) }
  return new Promise(resolve => {
    const res: any = {
      statusCode: 0,
      setHeader: () => {},
      end: (text: string) => resolve({ status: res.statusCode, data: JSON.parse(text) })
    }
    void handleAddAgentApi({ req, res, service, deps })
  })
}

const BODY = { workspaceId: WORKSPACE.id, family: 'codex', role: 'reviewer', displayName: 'cx-new', model: 'gpt-5.5' }
const OTHER = { id: 'agent-existing', family: 'claude', roles: ['dev'], displayName: 'cl-existing', operatorLabel: 'cl-existing', logicalName: 'claude-ws-1-7', metadata: { displayName: 'claude-ws-1-7' } }

test('adds exactly one agent in a new window of the existing workspace and leaves the rest untouched', async () => {
  const { service, calls, active } = makeService({ activeAgents: [OTHER] })
  const { deps, windows, submitted, killed, wezterm, events } = makeDeps()
  const { status, data } = await run(service, deps, BODY)
  assert.equal(status, 200, JSON.stringify(data))
  assert.equal(calls.register.length, 1)
  assert.deepEqual(calls.register[0].roles, ['reviewer'])
  assert.equal(calls.register[0].workspaceId, WORKSPACE.id)
  assert.equal(calls.register[0].metadata.displayName, 'cx-new')
  assert.equal(calls.runtime.length, 1, 'codex binds its runtime session before the command carries it')
  assert.equal(windows.length, 1, 'exactly one terminal window')
  assert.deepEqual(windows[0], { sessionName: SESSION, cwd: '/repo' }, 'the workspace path is the stored one, not client input')
  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].paneId, '%42', 'the command goes only into the new pane')
  assert.match(submitted[0].command, /codex --no-daemon/)
  assert.match(submitted[0].command, /CODORQ_AGENT_ID=agent-new-1/)
  assert.match(submitted[0].command, new RegExp(`CODORQ_WORKSPACE_ID=${WORKSPACE.id}`))
  assert.equal(killed.length, 0)
  assert.equal(calls.binding.length, 1)
  assert.equal(calls.binding[0].tmuxPaneId, '%42')
  assert.equal(calls.binding[0].tmuxWindowIndex, 3)
  assert.equal(calls.binding[0].tmuxPaneIndex, 1, 'pane coordinates come from tmux, so pane-base-index 1 still resolves the pane')
  assert.equal(calls.binding[0].agentId, 'agent-new-1')
  assert.equal(calls.update.length, 0, 'no existing agent is updated')
  assert.equal(calls.unregister.length, 0)
  assert.deepEqual(active.map(agent => agent.id), ['agent-existing', 'agent-new-1'])
  assert.equal(wezterm.length, 0, 'an existing session already has its terminal window')
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].payload.rosterSummary, [{ agentId: 'agent-new-1', family: 'codex', role: 'reviewer', displayName: 'cx-new' }])
  assert.equal(data.paneId, '%42')
  assert.equal(data.agentId, 'agent-new-1')
})

test('a new tmux session also opens its WezTerm window, and a missing WezTerm is reported as tmux-only', async () => {
  const { service } = makeService()
  const { deps, wezterm } = makeDeps({ allocateAgentWindow: () => ({ createdSession: true, windowIndex: 0, paneIndex: 0, paneId: '%5' }) })
  const opened = await run(service, deps, BODY)
  assert.equal(opened.status, 200)
  assert.equal(wezterm.length, 1)
  assert.equal(opened.data.degraded, null)

  const fallback = makeDeps({
    allocateAgentWindow: () => ({ createdSession: true, windowIndex: 0, paneIndex: 0, paneId: '%6' }),
    openWezTermForTmuxSession: () => ({ ok: false, reason: 'wezterm_not_installed', message: 'wezterm binary not found.' })
  })
  const degraded = await run(makeService().service, fallback.deps, { ...BODY, displayName: 'cx-other' })
  assert.equal(degraded.status, 200)
  assert.equal(degraded.data.degraded, 'tmux-only')
  assert.match(degraded.data.warnings[0], new RegExp(`tmux attach -t ${SESSION}`))
})

test('workspace details cannot be supplied and invalid input registers nothing', async () => {
  for (const body of [
    { ...BODY, primaryPath: '/elsewhere' },
    { ...BODY, workspace: { id: WORKSPACE.id, title: 'Renamed' } },
    { ...BODY, family: 'gemini' },
    { ...BODY, role: 'owner' },
    { ...BODY, displayName: '   ' }
  ]) {
    const { service, calls } = makeService()
    const { deps, windows } = makeDeps()
    const { status, data } = await run(service, deps, body)
    assert.equal(status, 400, JSON.stringify(body))
    assert.equal(data.kind, 'validation')
    assert.equal(calls.register.length, 0)
    assert.equal(windows.length, 0)
  }
  const { status } = await run(makeService().service, makeDeps().deps, 'not json')
  assert.equal(status, 400)
})

test('unknown, paused or unavailable workspaces and disabled or paused families are refused before registration', async () => {
  const cases: Array<{ label: string; opts: Parameters<typeof makeService>[0]; body?: unknown; status: number; kind: string }> = [
    { label: 'unknown workspace', opts: {}, body: { ...BODY, workspaceId: 'nope' }, status: 404, kind: 'workspace_not_found' },
    { label: 'paused workspace', opts: { workspace: { ...WORKSPACE, status: 'paused' } }, status: 409, kind: 'workspace_unavailable' },
    { label: 'draining workspace', opts: { workspace: { ...WORKSPACE, status: 'draining' } }, status: 409, kind: 'workspace_unavailable' },
    { label: 'archived workspace', opts: { workspace: { ...WORKSPACE, status: 'archived' } }, status: 409, kind: 'workspace_unavailable' },
    { label: 'disabled family', opts: { policy: familyPolicy({ codex: { effective: false, effectiveMode: 'disabled', source: 'workspace', reason: 'quota' } }) }, status: 409, kind: 'family_disabled' },
    { label: 'paused family', opts: { workspace: { ...WORKSPACE, metadata: { familyPauses: { codex: { paused: true, reason: 'rate limit' } } } } }, status: 409, kind: 'family_paused' },
    { label: 'callsign in use, different case', opts: { activeAgents: [{ ...OTHER, displayName: 'CX-New', operatorLabel: 'CX-New' }] }, status: 409, kind: 'display_name_in_use' },
    { label: 'logical id in use', opts: { activeAgents: [OTHER] }, body: { ...BODY, displayName: 'Claude-WS-1-7' }, status: 409, kind: 'display_name_in_use' }
  ]
  for (const entry of cases) {
    const { service, calls } = makeService(entry.opts)
    const { deps, windows } = makeDeps()
    const { status, data } = await run(service, deps, entry.body ?? BODY)
    assert.equal(status, entry.status, entry.label)
    assert.equal(data.kind, entry.kind, entry.label)
    assert.equal(calls.register.length, 0, `${entry.label}: nothing registered`)
    assert.equal(windows.length, 0, `${entry.label}: nothing launched`)
  }
})

test('missing tmux is reported before any registration', async () => {
  const { service, calls } = makeService()
  const { deps } = makeDeps({ ensureTmuxInstalled: () => { throw new TmuxNotInstalled() } })
  const { status, data } = await run(service, deps, BODY)
  assert.equal(status, 503)
  assert.equal(data.kind, 'tmux-not-installed')
  assert.equal(calls.register.length, 0)
})

test('the pane binding is persisted before the provider command, so every family resolves the registered id', async () => {
  for (const family of ['claude', 'codex', 'opencode', 'antigravity']) {
    const { service, calls, bindings } = makeService()
    const resolvedAtSubmit: Array<string | null> = []
    const { deps } = makeDeps({
      submitAgentCommand: (paneId) => {
        // The earliest point a provider's startup can ask who owns its pane.
        const owner = bindings.find(binding => binding.status === 'live' && binding.tmuxSessionName === SESSION &&
          binding.tmuxWindowIndex === 3 && binding.tmuxPaneIndex === 1 && binding.tmuxPaneId === paneId)
        resolvedAtSubmit.push(owner?.agentId ?? null)
        return { submitted: true }
      }
    })
    const { status } = await run(service, deps, { ...BODY, family, displayName: `${family}-new` })
    assert.equal(status, 200, family)
    assert.deepEqual(resolvedAtSubmit, ['agent-new-1'], `${family}: the command is typed once, into a pane already owned by the registered agent`)
    assert.equal(calls.register.length, 1, family)
  }
})

test('a failure before the command is submitted closes the fresh window and withdraws, so the retry leaves one agent', async () => {
  const cases: Array<{ label: string; overrides: Partial<AddAgentDependencies>; bindingFails?: boolean; boundBeforeFailure: boolean }> = [
    { label: 'title after allocation', overrides: { prepareAgentWindow: () => { throw new Error('select-pane failed') } }, boundBeforeFailure: false },
    { label: 'binding save', overrides: {}, bindingFails: true, boundBeforeFailure: false },
    { label: 'paste', overrides: { submitAgentCommand: () => ({ submitted: false, error: new Error('paste-buffer failed') }) }, boundBeforeFailure: true }
  ]
  for (const entry of cases) {
    const { service, calls, active, bindings } = makeService({ activeAgents: [OTHER], bindingFails: entry.bindingFails })
    const failing = makeDeps(entry.overrides)
    const failed = await run(service, failing.deps, BODY)
    assert.equal(failed.status, 502, entry.label)
    assert.equal(failed.data.kind, 'launch_failed', entry.label)
    assert.equal(failed.data.registrationWithdrawn, true, entry.label)
    assert.deepEqual(failing.killed, ['%42'], `${entry.label}: only the fresh window is closed`)
    assert.deepEqual(calls.unregister, [{ agentId: 'agent-new-1', reason: 'add_agent_launch_failed' }], entry.label)
    assert.equal(calls.deleteBinding.length, entry.boundBeforeFailure ? 1 : 0, entry.label)
    assert.equal(bindings.length, 0, `${entry.label}: no binding is left behind`)
    assert.deepEqual(active.map(agent => agent.id), ['agent-existing'], entry.label)

    if (entry.bindingFails) continue
    const retry = await run(service, makeDeps().deps, BODY)
    assert.equal(retry.status, 200, `${entry.label}: the same name is free again after the withdrawn attempt`)
    assert.deepEqual(active.map(agent => agent.id), ['agent-existing', 'agent-new-2'], entry.label)
  }
})

test('a window tmux refused to create withdraws without closing anything', async () => {
  const { service, calls, active } = makeService()
  const failing = makeDeps({ allocateAgentWindow: () => { throw new TmuxCommandFailed('tmux new-window failed (exit 1): no such session', ['new-window'], 1, 'no such session') } })
  const failed = await run(service, failing.deps, BODY)
  assert.equal(failed.status, 502)
  assert.equal(failed.data.kind, 'launch_failed')
  assert.match(failed.data.error, /tmux new-window failed/)
  assert.equal(failing.killed.length, 0)
  assert.equal(calls.binding.length, 0)
  assert.equal(active.length, 0)
})

test('an allocation that may have created a window is not reported as having none', async () => {
  const { service, calls, active } = makeService()
  const unsure = makeDeps({ allocateAgentWindow: () => { throw new AgentWindowAllocationUnknown('tmux created the agent window but did not report its coordinates: oops', SESSION) } })
  const { status, data } = await run(service, unsure.deps, BODY)
  assert.equal(status, 500)
  assert.equal(data.kind, 'allocation_unknown')
  assert.equal(data.registrationWithdrawn, true, 'nothing was typed, so no provider can start under the identity')
  assert.match(data.error, new RegExp(`not started.*may have left an empty window in session ${SESSION}.*tmux list-windows -t ${SESSION}.*before retrying`))
  assert.doesNotMatch(data.error, /could not be started/, 'it does not claim that no window exists')
  assert.equal(unsure.killed.length, 0, 'an unidentified window is never guessed at')
  assert.equal(unsure.submitted.length, 0)
  assert.equal(calls.binding.length, 0)
  assert.equal(active.length, 0)
})

test('an unconfirmed submission keeps the identity and binding, and a repeat is refused rather than launched twice', async () => {
  const { service, calls, active, bindings } = makeService()
  const unsure = makeDeps({ submitAgentCommand: () => ({ submitted: 'unknown', error: new Error('send-keys timed out') }) })
  const result = await run(service, unsure.deps, BODY)
  assert.equal(result.status, 500)
  assert.equal(result.data.kind, 'launch_unconfirmed')
  assert.match(result.data.error, new RegExp(`typed into ${SESSION} window 3 \\(%42\\).*Do not add the agent again`))
  assert.equal(result.data.agentId, 'agent-new-1')
  assert.equal(unsure.killed.length, 0, 'a possibly running provider is not killed')
  assert.equal(calls.unregister.length, 0)
  assert.equal(bindings.length, 1)

  const again = await run(service, makeDeps().deps, BODY)
  assert.equal(again.status, 409)
  assert.equal(again.data.kind, 'display_name_in_use')
  assert.equal(active.length, 1)
})

test('an empty window that cannot be closed is reported as a partial launch', async () => {
  const { service } = makeService()
  const { deps } = makeDeps({
    prepareAgentWindow: () => { throw new Error('select-pane failed') },
    killPaneById: () => { throw new Error('kill-pane failed') }
  })
  const { status, data } = await run(service, deps, BODY)
  assert.equal(status, 500)
  assert.equal(data.kind, 'partial_launch')
  assert.equal(data.registrationWithdrawn, true)
  assert.equal(data.paneId, '%42')
  assert.match(data.error, new RegExp(`not started.*empty terminal window ${SESSION} window 3 \\(%42\\) could not be closed`))
})

function fakeRunner(responses: Record<string, Partial<TmuxRunResult>>) {
  const calls: string[][] = []
  const runner = (args: ReadonlyArray<string>): TmuxRunResult => {
    calls.push([...args])
    return { status: 0, stdout: '', stderr: '', ...responses[args[0]] }
  }
  return { calls, runner }
}

test('allocateAgentWindow adds a window to an existing session without touching its panes or typing', () => {
  const { calls, runner } = fakeRunner({ 'new-window': { stdout: '4|1|%77\n' } })
  const result = allocateAgentWindow({ sessionName: 'tns-add-agent', cwd: '/repo' }, runner)
  assert.deepEqual(result, { createdSession: false, windowIndex: 4, paneIndex: 1, paneId: '%77' })
  const verbs = calls.map(args => args[0])
  for (const forbidden of ['new-session', 'split-window', 'kill-pane', 'respawn-pane', 'kill-window', 'send-keys', 'paste-buffer', 'set-buffer']) {
    assert.ok(!verbs.includes(forbidden), `must not run ${forbidden}`)
  }
  const newWindow = calls.find(args => args[0] === 'new-window')!
  assert.ok(newWindow.includes('-d'), 'the new window does not steal focus')
  assert.deepEqual(newWindow.slice(newWindow.indexOf('-c'), newWindow.indexOf('-c') + 2), ['-c', '/repo'])
  assert.equal(newWindow[newWindow.indexOf('-t') + 1], 'tns-add-agent:')
})

test('allocateAgentWindow creates the session when absent and separates refused from unknown outcomes', () => {
  const { runner } = fakeRunner({ 'has-session': { status: 1 }, 'new-session': { stdout: '0|0|%9' } })
  assert.deepEqual(allocateAgentWindow({ sessionName: 'tns-add-agent', cwd: '/repo' }, runner), { createdSession: true, windowIndex: 0, paneIndex: 0, paneId: '%9' })

  const garbled = fakeRunner({ 'new-window': { stdout: 'oops' } })
  assert.throws(() => allocateAgentWindow({ sessionName: 's', cwd: '/repo' }, garbled.runner),
    (error: unknown) => error instanceof AgentWindowAllocationUnknown && /created the agent window but did not report its coordinates/.test(error.message))
  const timedOut = fakeRunner({ 'new-window': { status: null, signal: 'SIGTERM' } })
  assert.throws(() => allocateAgentWindow({ sessionName: 's', cwd: '/repo' }, timedOut.runner),
    (error: unknown) => error instanceof AgentWindowAllocationUnknown && /did not answer/.test(error.message))
  const refused = fakeRunner({ 'new-window': { status: 1, stderr: "can't find session" } })
  assert.throws(() => allocateAgentWindow({ sessionName: 's', cwd: '/repo' }, refused.runner),
    (error: unknown) => error instanceof TmuxCommandFailed && !(error instanceof AgentWindowAllocationUnknown))
})

test('prepareAgentWindow styles only a session it created and titles only the new pane', () => {
  const created = fakeRunner({})
  prepareAgentWindow({ createdSession: true, windowIndex: 0, paneIndex: 0, paneId: '%9' }, { sessionName: 's', displayName: 'cl-new', role: 'qa' }, created.runner)
  assert.ok(created.calls.some(args => args[0] === 'set-option' && args.includes('pane-border-status')))
  const existing = fakeRunner({})
  prepareAgentWindow({ createdSession: false, windowIndex: 4, paneIndex: 1, paneId: '%77' }, { sessionName: 's', displayName: 'cl-new', role: 'qa' }, existing.runner)
  assert.deepEqual(existing.calls.map(args => args[0]), ['select-pane'])
  assert.equal(existing.calls[0][existing.calls[0].indexOf('-t') + 1], '%77')
})

test('submitAgentCommand distinguishes an unsent command from an unconfirmed Enter', () => {
  const ok = fakeRunner({})
  assert.deepEqual(submitAgentCommand('%77', 'claude', ok.runner), { submitted: true })
  assert.deepEqual(ok.calls.filter(args => args[0] !== 'set-buffer' && args[0] !== 'delete-buffer').map(args => [args[0], args[args.indexOf('-t') + 1]]),
    [['paste-buffer', '%77'], ['send-keys', '%77']])

  const pasteFails = fakeRunner({ 'paste-buffer': { status: 1, stderr: 'no pane' } })
  const unsent = submitAgentCommand('%77', 'claude', pasteFails.runner)
  assert.equal(unsent.submitted, false)
  assert.ok(!pasteFails.calls.some(args => args[0] === 'send-keys'), 'Enter is never sent after a failed paste')

  const enterFails = fakeRunner({ 'send-keys': { status: 1, stderr: 'timeout' } })
  assert.equal(submitAgentCommand('%77', 'claude', enterFails.runner).submitted, 'unknown')
})

test('the name check reads the operator-facing callsign, not metadata.displayName', async () => {
  // Shape of a live agent: visible callsign 'cx-codorq-alpha', internal logical id in metadata.
  const alpha = { id: 'codex-codorq-runtime-394', family: 'codex', roles: ['reviewer'], displayName: 'cx-codorq-alpha', operatorLabel: 'cx-codorq-alpha',
    logicalName: 'codex-codorq-runtime-394', metadata: { displayName: 'codex-codorq-runtime-394' } }
  const { service, calls } = makeService({ activeAgents: [alpha] })
  const { deps, windows } = makeDeps()
  const { status, data } = await run(service, deps, { ...BODY, displayName: 'CX-Codorq-Alpha' })
  assert.equal(status, 409)
  assert.equal(data.kind, 'display_name_in_use')
  assert.equal(data.agentId, 'codex-codorq-runtime-394')
  assert.equal(calls.register.length, 0)
  assert.equal(windows.length, 0)
})

test('the pane title, event and result use the callsign registration recorded', async () => {
  const { service } = makeService({ registeredLabel: 'cx-new-2' })
  const { deps, prepared, events } = makeDeps()
  const { status, data } = await run(service, deps, BODY)
  assert.equal(status, 200)
  assert.equal(data.displayName, 'cx-new-2')
  assert.equal(prepared[0].input.displayName, 'cx-new-2')
  assert.equal(events[0].payload.rosterSummary[0].displayName, 'cx-new-2')
})

test('allocateAgentWindow rejects tab normalization and ambiguous coordinates after creation', () => {
  for (const stdout of ['4_1_%77', '4|1|%77|extra', '4|1|%77\n0|0|%88', '9007199254740993|1|%77']) {
    const { runner } = fakeRunner({ 'new-window': { stdout } })
    assert.throws(() => allocateAgentWindow({ sessionName: 's', cwd: '/repo' }, runner), AgentWindowAllocationUnknown)
  }
})
