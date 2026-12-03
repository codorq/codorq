process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

// Task b6245160. The unit suite can only prove the pct DECISION; what failed in production was the
// orchestration around it — the lead pane ran to ~7% remaining and received neither directive nor
// /compact. This suite drives the real scheduler entry point (runIdleWakeTick) against a pane in the
// state that actually burns context (mid-turn, no shell prompt, heartbeat older than the 10s
// binding-liveness window) and asserts on the text that reaches the pane.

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

const WS = 'ws-context-policy-wiring'
const PANE = { name: 'tns-codorq-ctx', win: 0, pane: 3 }

// A live Claude pane mid-turn: a running tool row, no `❯` prompt row, and the footer showing the
// usage the transcript sampler reports. This is the pane shape the busy gate used to defer.
const BUSY_PANE = [
  '✻ Thinking…',
  '  ⎿  $ npm run typecheck',
  '     running…',
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main ~1',
  '   █████████░ 93% | 186K/200K | ⏱️ 1427m 46s',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
].join('\n')

function paneHarness(initial: string, currentCommand = 'claude') {
  let paneText = initial
  const delivered: string[] = []
  const buffers = new Map<string, string>()

  const runner: TmuxRunner = (args) => {
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
    switch (args[0]) {
      case 'capture-pane':
        return ok(paneText)
      case 'display-message': {
        const format = args[args.length - 1]
        // No prompt row in a mid-turn pane: park the cursor on the last line.
        if (format.includes('cursor_y')) return ok(String(paneText.split('\n').length - 1))
        if (format.includes('pane_current_command')) return ok(currentCommand)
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
        if (text) delivered.push(text)
        return ok()
      }
      case 'send-keys': {
        const literal = args.slice(1).filter((arg) => !arg.startsWith('-') && arg !== args[args.indexOf('-t') + 1]) // the target, coordinate or pane id
        const text = literal.filter((arg) => arg !== 'Enter' && arg !== 'C-u' && arg !== 'Escape').join(' ')
        if (text.trim()) delivered.push(text)
        return ok()
      }
      default:
        return ok()
    }
  }

  return { runner, setPane: (text: string) => { paneText = text }, delivered }
}

async function newService(runner: TmuxRunner) {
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
    tmuxRunner: ((args) => provider.merge(args, runner(args))) satisfies TmuxRunner
  } as never)
  providers.set(service, provider)
  service.upsertWorkspace({ id: WS, title: 'Context policy wiring', paths: ['/tmp/ws-context-policy-wiring'] })
  return { db, service }
}

async function boundAgentAtUsage(
  service: MemoryService,
  db: Awaited<ReturnType<typeof createTestMemoryDb>>,
  sessionId: string,
  pct: number,
  heartbeatAgeMs: number
) {
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev'], sessionId })
  providers.get(service)?.declare({ id: namespacedPaneId(PANE.pane), session: PANE.name, window: PANE.win, index: PANE.pane, family: 'claude' })
  await service.startRuntimeSessionAsync({
    workspaceId: WS,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: PANE.name,
    primaryWindowIndex: PANE.win,
    primaryPaneId: `%90000${PANE.pane}`
  })
  await service.createTerminalBinding({
    workspaceId: WS,
    agentId: agent.id,
    sessionId,
    tmuxSessionName: PANE.name,
    tmuxWindowIndex: PANE.win,
    tmuxPaneIndex: PANE.pane
  })
  // The measurement arrives on the heartbeat, exactly as the post-response hook delivers it.
  await service.heartbeatRuntimeSessionAsync({
    sessionId,
    agentId: agent.id,
    contextUsage: {
      usedTokens: Math.round((pct / 100) * 200_000),
      windowTokens: 200_000,
      pct,
      source: 'claude-transcript',
      measuredAt: new Date().toISOString()
    }
  })
  // Age the heartbeat: a pane mid-turn does not heartbeat, and the tick runs every 120s, so by the
  // time the policy looks at the binding its status has already decayed out of the 10s live window.
  const aged = new Date(Date.now() - heartbeatAgeMs).toISOString()
  db.raw().prepare('UPDATE terminal_bindings SET last_heartbeat_at = ? WHERE agent_id = ?').run(aged, agent.id)
  return agent
}

const scheduledTick = (service: MemoryService) => (service as never as { runIdleWakeTick(): Promise<void> }).runIdleWakeTick()
const compactDirectives = (delivered: string[]) => delivered.filter((text) => text.includes('codorq-compact:'))

test('the live tick delivers a hard compact directive into a busy pane whose heartbeat is 45s old', async () => {
  const pane = paneHarness(BUSY_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    await boundAgentAtUsage(service, db, 'sess-ctx-hard', 93, 45_000)
    pane.delivered.length = 0

    await scheduledTick(service)

    const directives = compactDirectives(pane.delivered)
    assert.equal(directives.length, 1, 'the pane that is burning context must receive the directive')
    assert.match(directives[0], /^codorq-compact: 93% — capture_checkpoint per Codorq skill; contextLifecycleCycleId [0-9a-f-]{36}, contextLifecycleAction compact\./)
    assert.match(directives[0], /capture_checkpoint/, 'checkpoint first, then compact')
  } finally {
    await db.close()
  }
})

test('the same pane below the new soft threshold receives nothing', async () => {
  const pane = paneHarness(BUSY_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    // 55% was the OLD softPct: under the previous defaults this pane was interrupted, which is
    // what the operator complained about. It sits below the 60% product default now (613efd11).
    await boundAgentAtUsage(service, db, 'sess-ctx-quiet', 55, 45_000)
    pane.delivered.length = 0

    await scheduledTick(service)

    assert.deepEqual(compactDirectives(pane.delivered), [])
  } finally {
    await db.close()
  }
})

test('a stale binding whose pane no longer runs the agent CLI is left alone', async () => {
  const pane = paneHarness(BUSY_PANE, 'zsh')
  const { db, service } = await newService(pane.runner)
  try {
    await boundAgentAtUsage(service, db, 'sess-ctx-dead', 95, 5 * 60_000)
    providers.get(service)?.configure(namespacedPaneId(PANE.pane), { family: 'zsh' })
    pane.delivered.length = 0

    await scheduledTick(service)

    assert.deepEqual(
      compactDirectives(pane.delivered),
      [],
      'a pane that has not reported for minutes may already belong to someone else'
    )
  } finally {
    await db.close()
  }
})

test('613efd11: a workspace whose policy is disabled receives no directive at 93%, and re-enabling applies on the next tick without a restart', async () => {
  const pane = paneHarness(BUSY_PANE)
  const { db, service } = await newService(pane.runner)
  try {
    await service.updateWorkspaceContextPolicyAsync(WS, { mode: 'disabled' })
    await boundAgentAtUsage(service, db, 'sess-ctx-disabled', 93, 45_000)
    pane.delivered.length = 0

    await scheduledTick(service)
    assert.deepEqual(compactDirectives(pane.delivered), [], 'a disabled policy must stay silent even past the hard threshold')

    const reEnabled = await service.updateWorkspaceContextPolicyAsync(WS, { mode: 'advisory' })
    assert.equal(reEnabled.policy.mode, 'advisory')
    assert.equal(reEnabled.source, 'workspace')
    await scheduledTick(service)
    const directives = compactDirectives(pane.delivered)
    assert.equal(directives.length, 1, 'the saved policy is read on the next tick; no process restart is involved')
    assert.match(directives[0], /^codorq-compact: 93% — capture_checkpoint per Codorq skill; contextLifecycleCycleId [0-9a-f-]{36}, contextLifecycleAction compact\./)
  } finally {
    await db.close()
  }
})
