// The lead-facing refusal surface of workspace_agent_prompt: which gate refused a push,
// whether it can clear on its own, and what the lead should do instead.
//
// Deliberately a separate file from wake-injection-guard.test.ts, which already runs 30.4s
// against the 30s per-file budget and fails at file level when anything is added to it.
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

async function newService(opts: { tmuxRunner?: TmuxRunner } = {}) {
  const calls: string[][] = []
  const capturePane = createPaneCaptureStub({ claudeTargets: (target: string) => (provider.familyOf(target) ?? 'claude') === 'claude' })
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      const evidence = opts.tmuxRunner ? null : provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      const configured = opts.tmuxRunner ? provider.merge(args, opts.tmuxRunner(args)) : undefined
      if (configured && (configured.status !== 0 || configured.stdout)) return configured
      return capturePane(args) ?? configured ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  providers.set(service, provider)
  return { db, service, calls }
}

async function registerBoundAgent(
  service: MemoryService,
  wsId: string,
  session: string,
  tmux: { name: string; win: number; pane: number },
  roles: Array<'lead' | 'dev' | 'reviewer' | 'qa'> = ['dev']
) {
  const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles, sessionId: session })
  providers.get(service)?.declare({ id: namespacedPaneId(tmux.pane), session: tmux.name, window: tmux.win, index: tmux.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    primaryWindowIndex: tmux.win,
    primaryPaneId: namespacedPaneId(tmux.pane)
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: agent.id,
    sessionId: session,
    tmuxSessionName: tmux.name,
    tmuxWindowIndex: tmux.win,
    tmuxPaneIndex: tmux.pane
  })
  return agent
}

test('the missing-binding fallback sweep refuses with its own reason, and an explicit push overrides it', async () => {
  const workspacePath = '/tmp/ws-wig-fallback-reason'
  const { db, service } = await newService({
    tmuxRunner: (args) => {
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: `%99\tcodorq-wig-fb\t1\t2\tunbound · run c / report identity\t${workspacePath}`,
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-wig-fallback-reason'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard fallback reason', paths: [workspacePath] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-fb' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-fb' })

    // The sweep already wrote to this pane inside the ack window. Before the fix this returned the
    // ack window's own reason, so two structurally different gates were indistinguishable and the
    // one path an explicit push could not override reported itself as a plain rate limit.
    ;((service as any).pendingFallbackWakes as Map<string, number>).set('%99', Date.now())

    const autonomous = await (service as any).sendMissingBindingWorkspaceFallbackAsync({
      workspaceId: wsId,
      agent,
      prompt: 'c',
      now: Date.now()
    })
    assert.equal(autonomous.ok, false)
    assert.equal(autonomous.reason, 'missing_binding_fallback_sweep_rate_limited')
    assert.notEqual(autonomous.reason, 'duplicate_tick_rate_limited', 'the sweep must not borrow the ack window reason')

    const pushed = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: false })
    assert.deepEqual(pushed.refused, [], 'a deliberate push is not paced by the autonomous sweep dedupe')
    assert.deepEqual(pushed.sent, [agent.id])
  } finally {
    await db.close()
  }
})

test('a refused lead push reports whether it clears on its own and what to do instead', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-wig-refusal-guidance'
    service.upsertWorkspace({ id: wsId, title: 'Wake guard refusal guidance', paths: ['/tmp/ws-wig-refusal-guidance'] })
    const dev = await registerBoundAgent(service, wsId, 'sess-guidance', { name: 'tns-wig-rg', win: 0, pane: 4 })
    await service.updateAgentInstanceAsync({ workspaceId: wsId, agentId: dev.id, metadata: { paused: true } })

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [dev.id], prompt: 'c', dryRun: false })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused.length, 1)
    const refusal = result.refused[0]
    assert.equal(refusal.reason, 'agent_paused', 'the machine reason stays intact for existing callers')
    assert.equal(refusal.selfClearing, false, 'a paused agent does not unpause itself, so retrying cannot help')
    assert.match(refusal.nextStep, /[Uu]npause/)
  } finally {
    await db.close()
  }
})
