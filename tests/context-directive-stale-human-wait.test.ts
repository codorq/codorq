process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'

/**
 * Task 2abc2bd5. A lead at 85% kept its context checkpoint directive deferred as
 * agent_waiting_for_human for an hour because its metadata still mirrored an overnight wait on a
 * withdrawn approval, although it had been working since. A stale mirror must not suppress a
 * context lifecycle directive; a current human wait, and every ordinary wake, stay suppressed.
 */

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

const WS = 'ws-context-stale-wait'
const PANE = { name: 'tns-codorq-stalewait', win: 0, pane: 4 }

const QUIET_PANE = [
  '  ⎿  done',
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main',
  '   █████████░ 94% | 188K/200K',
  '❯ '
].join('\n')

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

function paneHarness() {
  let paneText = QUIET_PANE
  const delivered: string[] = []
  const buffers = new Map<string, string>()
  const runner: TmuxRunner = (args) => {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
    switch (args[0]) {
      case 'capture-pane':
        return ok(paneText)
      case 'display-message': {
        const format = args[args.length - 1]
        if (format.includes('cursor_y')) return ok(String(paneText.split('\n').length - 1))
        if (format.includes('pane_current_command')) return ok('claude')
        // The bound pane id (primaryPaneId below): a checkpoint instruction checks it before writing.
        if (format.includes('pane_id')) return ok(`%90000${PANE.pane}`)
        return ok('')
      }
      case 'list-panes':
        return ok(`%${PANE.pane}\t${PANE.name}\t${PANE.win}\t${PANE.pane}\tpane-title\t/tmp\tclaude`)
      case 'set-buffer':
        buffers.set(args[2], args[args.length - 1])
        return ok()
      case 'paste-buffer': {
        const text = buffers.get(args[args.indexOf('-b') + 1])
        if (text) {
          delivered.push(text)
          paneText = `${paneText}\n${text}`
        }
        return ok()
      }
      case 'send-keys':
        if (args.includes('Enter') || args.includes('C-m')) paneText = `${paneText}\n❯ `
        return ok()
      default:
        return ok()
    }
  }
  return { runner, delivered }
}

async function setup() {
  const pane = paneHarness()
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeInputRecheckDelayMs: 0,
    backgroundTimersDisabled: true,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: ((args) => provider.merge(args, pane.runner(args))) satisfies TmuxRunner
  } as never)
  providers.set(service, provider)
  service.upsertWorkspace({ id: WS, title: 'Context stale wait', paths: ['/tmp/ws-context-stale-wait'] })

  const sessionId = 'sess-stale-wait'
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev'], sessionId } as never)
  provider.declare({ id: namespacedPaneId(PANE.pane), session: PANE.name, window: PANE.win, index: PANE.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: WS, agentId: agent.id, sessionId,
    tmuxSessionName: PANE.name, primaryWindowIndex: PANE.win, primaryPaneId: `%90000${PANE.pane}`
  })
  await service.createTerminalBinding({
    workspaceId: WS, agentId: agent.id, sessionId,
    tmuxSessionName: PANE.name, tmuxWindowIndex: PANE.win, tmuxPaneIndex: PANE.pane
  })
  await service.heartbeatRuntimeSessionAsync({
    sessionId,
    agentId: agent.id,
    contextUsage: { usedTokens: 188_000, windowTokens: 200_000, pct: 94, source: 'claude-transcript', measuredAt: new Date().toISOString() }
  })
  db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?').run(new Date(Date.now() - 45_000).toISOString(), agent.id)
  pane.delivered.length = 0
  return { db, service, agent, sessionId, delivered: pane.delivered }
}

type Fixture = Awaited<ReturnType<typeof setup>>

const tick = (service: MemoryService) => (service as never as { runIdleWakeTick(): Promise<void> }).runIdleWakeTick()
const directives = (delivered: string[]) => delivered.filter((t) => t.includes('codorq-compact:') || t.includes('codorq-clear:'))
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()

async function requestApproval(fx: Fixture) {
  return fx.service.createApprovalRequestAsync({
    workspaceId: WS, agentId: fx.agent.id, sessionId: fx.sessionId,
    requestType: 'push', description: 'Push the fix branch', metadata: {}
  })
}

async function mirrorWait(fx: Fixture, metadata: Record<string, unknown>) {
  await fx.service.updateAgentInstanceAsync({ agentId: fx.agent.id, metadata: { activityState: 'waiting_for_human', ...metadata } })
}

async function ordinaryWake(fx: Fixture) {
  const binding = await fx.service.getTerminalBinding(fx.agent.id, WS)
  const agent = await fx.service.getAgentInstanceByIdAsync(fx.agent.id)
  return (fx.service as never as {
    sendWakeToBindingAsync(input: Record<string, unknown>): Promise<{ ok: boolean; reason?: string }>
  }).sendWakeToBindingAsync({
    workspaceId: WS, agent, binding, target: `${PANE.name}:${PANE.win}.${PANE.pane}`,
    prompt: 'c', taskId: 'ordinary-task', title: 'ordinary wake', reason: 'ordinary_wake'
  })
}

test('a waiting_for_human mirror left on a resolved approval does not suppress the context directive after real work', async () => {
  const fx = await setup()
  try {
    const approval = await requestApproval(fx)
    await fx.service.resolveApprovalRequestAsync({ id: approval.id, status: 'denied', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
    // The incident state: the mirror outlived its approval and the agent kept working afterwards.
    await mirrorWait(fx, { waitingForHumanApprovalId: approval.id, activityUpdatedAt: iso(-4 * 3600_000), lastWorkActivityAt: iso(-60_000) })

    await tick(fx.service)

    assert.equal(directives(fx.delivered).length, 1, 'the stale mirror no longer defers the checkpoint directive')
  } finally {
    await fx.db.close()
  }
})

test('a stale mirror without a linked approval is released by work after the wait began', async () => {
  const fx = await setup()
  try {
    await mirrorWait(fx, { activityUpdatedAt: iso(-4 * 3600_000), lastWorkActivityAt: iso(-60_000) })

    await tick(fx.service)

    assert.equal(directives(fx.delivered).length, 1)
  } finally {
    await fx.db.close()
  }
})

test('a genuinely pending approval still suppresses the context directive', async () => {
  const fx = await setup()
  try {
    const approval = await requestApproval(fx)
    // Work after the request does not lift a wait whose approval is still pending.
    await mirrorWait(fx, { waitingForHumanApprovalId: approval.id, activityUpdatedAt: approval.createdAt, lastWorkActivityAt: iso(-60_000) })

    await tick(fx.service)

    assert.equal(directives(fx.delivered).length, 0, 'a current human wait stays protected')
  } finally {
    await fx.db.close()
  }
})

test('a manual wait with no work since it began still suppresses the context directive', async () => {
  const fx = await setup()
  try {
    await mirrorWait(fx, { activityUpdatedAt: iso(-60_000), lastWorkActivityAt: iso(-4 * 3600_000) })

    await tick(fx.service)

    assert.equal(directives(fx.delivered).length, 0)
  } finally {
    await fx.db.close()
  }
})

test('a stale mirror keeps suppressing ordinary wakes; only context lifecycle delivery reconciles it', async () => {
  const fx = await setup()
  try {
    await mirrorWait(fx, { activityUpdatedAt: iso(-4 * 3600_000), lastWorkActivityAt: iso(-60_000) })

    const result = await ordinaryWake(fx)

    assert.deepEqual(result, { ok: false, reason: 'agent_waiting_for_human' })
    assert.equal(fx.delivered.length, 0)
  } finally {
    await fx.db.close()
  }
})
