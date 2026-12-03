import test from 'node:test'
import assert from 'node:assert/strict'
import { handleWorkspaceLaunchApi, type WorkspaceLaunchDependencies } from '../src/web/routes/workspace-launch.js'
import { TmuxNotInstalled } from '../src/terminal/tmux-orchestrator.js'

interface MockBag {
  bindings: any[]
  serviceCalls: Record<string, number>
  publishedEvents: Array<{ workspaceId: string; payload: Record<string, unknown> }>
  agentUpdates: any[]
}

function makeBag(): MockBag {
  return { bindings: [], serviceCalls: {}, publishedEvents: [], agentUpdates: [] }
}

function makeService(opts: {
  bag: MockBag
  existingBindings?: Record<string, any>
  createBindingImpl?: (binding: any) => Promise<any>
  activeAgents?: any[]
}) {
  const { bag, existingBindings = {}, createBindingImpl, activeAgents = [] } = opts
  return {
    updateAgentInstanceAsync: async (input: any) => {
      bag.agentUpdates.push(input)
      return { id: input.agentId, metadata: input.metadata }
    },
    upsertWorkspaceAsync: async (ws: any) => {
      bag.serviceCalls.upsertWorkspaceAsync = (bag.serviceCalls.upsertWorkspaceAsync || 0) + 1
      return { ...ws, id: ws.id || 'ws-1' }
    },
    registerAgentInstance: async (agent: any) => {
      bag.serviceCalls.registerAgentInstance = (bag.serviceCalls.registerAgentInstance || 0) + 1
      return { ...agent, id: `agent-${bag.serviceCalls.registerAgentInstance}` }
    },
    listAgentInstances: async () => [],
    startRuntimeSessionAsync: async (input: any) => {
      bag.serviceCalls.startRuntimeSessionAsync = (bag.serviceCalls.startRuntimeSessionAsync || 0) + 1
      return input
    },
    listActiveAgentInstancesAsync: async () => activeAgents,
    createTerminalBinding: async (binding: any) => {
      bag.serviceCalls.createTerminalBinding = (bag.serviceCalls.createTerminalBinding || 0) + 1
      if (createBindingImpl) return createBindingImpl(binding)
      const b = { ...binding, id: `b-${bag.serviceCalls.createTerminalBinding}`, status: 'live' }
      bag.bindings.push(b)
      return b
    },
    deleteTerminalBinding: async (id: string) => {
      bag.serviceCalls.deleteTerminalBinding = (bag.serviceCalls.deleteTerminalBinding || 0) + 1
      const i = bag.bindings.findIndex(b => b.id === id)
      if (i >= 0) bag.bindings.splice(i, 1)
    },
    listTerminalBindings: async () => bag.bindings.slice(),
    getTerminalBinding: async (agentId: string, workspaceId: string) => {
      return bag.bindings.find(b => b.agentId === agentId && b.workspaceId === workspaceId) || null
    }
  } as any
}

function makeDeps(overrides: Partial<WorkspaceLaunchDependencies>, bag: MockBag): WorkspaceLaunchDependencies {
  return {
    ensureTmuxInstalled: () => {},
    createTmuxSessionForWorkspace: () => ({ sessionName: 'tmux-1', plan: { panes: [] } }) as any,
    openWezTermForTmuxSession: async () => ({ ok: true, paneId: 'wezterm-1' }) as any,
    computeLayout: () => ({ panes: [], splits: [] }) as any,
    publishLaunchEvent: (evt: MockBag['publishedEvents'][number]) => bag.publishedEvents.push(evt),
    ...overrides
  } as any
}

function runHandler(deps: WorkspaceLaunchDependencies, service: any, body: any): Promise<{ statusCode: number; data: any }> {
  const bodyData = JSON.stringify(body)
  const req: any = { on: (e: string, c: any) => e === 'data' ? c(Buffer.from(bodyData)) : c() }
  return new Promise<{ statusCode: number; data: any }>((resolve) => {
    const res: any = {
      statusCode: 0,
      setHeader: () => {},
      end: (data: string) => {
        let parsed
        try {
          parsed = JSON.parse(data)
        } catch (e) {
          parsed = data
        }
        if (res.statusCode >= 400) {
          console.error('runHandler HTTP Error:', res.statusCode, parsed)
        }
        resolve({ statusCode: res.statusCode, data: parsed })
      }
    }
    void handleWorkspaceLaunchApi({ req, res, service, deps })
  })
}

const defaultBody = {
  workspace: { id: 'ws-1', title: 'Test Workspace', primaryPath: '/test', namespace: 'work' },
  roster: [{ family: 'claude', role: 'dev', displayName: 'Claude' }],
  launchMode: 'now' as const
}

test('POST /api/workspace-launch happy path emits workspace.launched event', async () => {
  const bag = makeBag()
  const { statusCode, data } = await runHandler(makeDeps({}, bag), makeService({ bag }), defaultBody)
  assert.equal(statusCode, 200)
  assert.equal(data.workspaceId, 'ws-1')
  assert.equal(data.bindings[0].weztermWindowId, 'wezterm-1')
  assert.equal(bag.publishedEvents.length, 1, 'workspace.launched event must fire')
  const payload = bag.publishedEvents[0].payload as any
  assert.equal(payload.sessionName, 'tmux-1')
  assert.equal(payload.degraded, null)
  assert.equal(payload.rosterSummary.length, 1)
})

test('Codex launch binds its runtime session before sending the identity-bearing command', async () => {
  const bag = makeBag()
  const deps = makeDeps({ createTmuxSessionForWorkspace: (input: any) => {
    assert.equal(bag.serviceCalls.startRuntimeSessionAsync, 1)
    const agentId = input.roster[0].agentId
    const command = input.commandsByAgentId[agentId]
    assert.match(command, /CODORQ_AGENT_ID=agent-1/)
    assert.match(command, /CODORQ_WORKSPACE_ID=ws-1/)
    assert.match(command, /CODORQ_SESSION_ID=[a-f0-9-]+/)
    assert.match(command, /shell_environment_policy\.set\.TMUX_PANE/)
    return { sessionName: 'tns-codex-launch', plan: { panes: [] } } as any
  } }, bag)
  const result = await runHandler(deps, makeService({ bag }), { ...defaultBody, roster: [{ family: 'codex', role: 'dev', displayName: 'Codex' }] })
  assert.equal(result.statusCode, 200)
})

test('POST /api/workspace-launch tmux missing returns 503 with no DB writes (AC#3)', async () => {
  const bag = makeBag()
  const deps = makeDeps({ ensureTmuxInstalled: () => { throw new TmuxNotInstalled() } }, bag)
  const { statusCode, data } = await runHandler(deps, makeService({ bag }), defaultBody)
  assert.equal(statusCode, 503)
  assert.equal(data.code, 'TMUX_NOT_INSTALLED')
  assert.equal(bag.serviceCalls.upsertWorkspaceAsync, undefined, 'workspace must not be upserted when tmux missing')
  assert.equal(bag.serviceCalls.registerAgentInstance, undefined, 'agents must not be registered when tmux missing')
  assert.equal(bag.serviceCalls.createTerminalBinding, undefined, 'bindings must not be created when tmux missing')
  assert.equal(bag.publishedEvents.length, 0, 'no audit event when tmux missing')
})

test('POST /api/workspace-launch WezTerm missing returns 200 with degraded tmux-only (AC#4)', async () => {
  const bag = makeBag()
  const deps = makeDeps({ openWezTermForTmuxSession: (async () => ({ ok: false })) as any }, bag)
  const { statusCode, data } = await runHandler(deps, makeService({ bag }), defaultBody)
  assert.equal(statusCode, 200)
  assert.equal(data.degraded, 'tmux-only')
  assert.ok(data.warnings.length >= 1)
  const binding = data.bindings[0]
  assert.ok(
    binding.weztermWindowId === undefined || binding.weztermWindowId === null,
    'binding.weztermWindowId must be null/undefined in degraded mode'
  )
  assert.equal((bag.publishedEvents[0].payload as any).degraded, 'tmux-only')
})

test('POST /api/workspace-launch rerun is idempotent for existing bindings (AC#6)', async () => {
  const bag = makeBag()
  bag.bindings.push({ id: 'b-existing', agentId: 'agent-1', workspaceId: 'ws-1' })
  const existingBindings = { 'agent-1': { id: 'b-existing', agentId: 'agent-1', workspaceId: 'ws-1' } }
  const service = makeService({ bag, existingBindings })
  const { statusCode } = await runHandler(makeDeps({}, bag), service, defaultBody)
  assert.equal(statusCode, 200)
  assert.equal(
    bag.serviceCalls.createTerminalBinding,
    undefined,
    'createTerminalBinding must be skipped when binding already exists'
  )
})

test('POST /api/workspace-launch mid-pipeline binding failure rolls back persisted bindings (AC#5)', async () => {
  const bag = makeBag()
  let call = 0
  const service = makeService({
    bag,
    createBindingImpl: async (binding) => {
      call += 1
      if (call === 2) throw new Error('simulated binding failure on second agent')
      const b = { ...binding, id: `b-${call}`, status: 'live' }
      bag.bindings.push(b)
      return b
    }
  })
  const multiAgentBody = {
    ...defaultBody,
    roster: [
      { family: 'claude', role: 'dev' as const, displayName: 'Claude' },
      { family: 'codex', role: 'dev' as const, displayName: 'Codex' },
      { family: 'antigravity', role: 'dev' as const, displayName: 'Antigravity' }
    ]
  }
  const { statusCode } = await runHandler(makeDeps({}, bag), service, multiAgentBody)
  assert.equal(statusCode, 500)
  assert.equal(
    bag.serviceCalls.deleteTerminalBinding,
    1,
    'first persisted binding must be deleted on rollback'
  )
  assert.equal(bag.publishedEvents.length, 0, 'no audit event when pipeline aborts')
})

test('POST /api/workspace-launch stamps the OpenCode terminal mode and relaunches a legacy linear agent as native', async (t) => {
  const previousSsl = process.env.CODORQ_PG_SSL
  process.env.CODORQ_PG_SSL = 'false'
  t.after(() => {
    if (previousSsl === undefined) delete process.env.CODORQ_PG_SSL
    else process.env.CODORQ_PG_SSL = previousSsl
  })
  const bag = makeBag()
  let commandsByAgentId: Record<string, string> = {}
  const deps = makeDeps({
    createTmuxSessionForWorkspace: ((input: any) => {
      commandsByAgentId = input.commandsByAgentId
      return { sessionName: 'tmux-1', plan: { panes: [] } }
    }) as any
  }, bag)
  const legacyLinear = {
    id: 'opencode-legacy',
    family: 'opencode',
    displayName: 'OpenCode Local',
    metadata: { adapterTransportStatus: 'ready', adapterOpenCodeSessionId: 'ses_old' }
  }
  const service = makeService({ bag, activeAgents: [legacyLinear] })
  const { statusCode } = await runHandler(deps, service, {
    ...defaultBody,
    roster: [
      { family: 'opencode', role: 'dev', displayName: 'OpenCode Local' },
      { family: 'opencode', role: 'dev', displayName: 'OpenCode Linear', openCodeMode: 'linear' }
    ]
  })
  assert.equal(statusCode, 200)
  assert.equal(bag.serviceCalls.registerAgentInstance, 1, 'the legacy identity is reused, the linear one is new')

  const nativeUpdate = bag.agentUpdates.find(u => u.agentId === 'opencode-legacy')
  assert.ok(nativeUpdate, 'the reused legacy linear identity must be re-stamped')
  assert.equal(nativeUpdate.metadata.openCodeTerminalMode, 'native-tui')
  assert.equal(nativeUpdate.metadata.adapterTransportStatus, null, 'stale adapter transport status must be cleared')
  assert.equal(commandsByAgentId['opencode-legacy'], 'cd /test && env CODORQ_PG_SSL=false opencode')

  const linearUpdate = bag.agentUpdates.find(u => u.agentId === 'agent-1')
  assert.ok(linearUpdate)
  assert.equal(linearUpdate.metadata.openCodeTerminalMode, 'linear')
  assert.equal('adapterTransportStatus' in linearUpdate.metadata, false, 'explicit linear keeps the adapter\'s own transport status')
  assert.match(commandsByAgentId['agent-1'], /opencode-terminal-adapter\.mjs/)
})
