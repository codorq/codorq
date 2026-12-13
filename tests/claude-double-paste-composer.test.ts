import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryService } from '../src/core/service.js'
import * as wakeSubmission from '../src/core/wake-submission.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { partialServiceOptions } from './support/service-options.js'

const CLAUDE_RULE = '─'.repeat(86)

function claudeScreen(composerLine: string, header = '⏺ Settled previous response.'): string {
  return [
    header,
    '',
    CLAUDE_RULE,
    `❯ ${composerLine}`,
    CLAUDE_RULE,
    '   [Opus 5] 📁 acme-ledger',
    '  ? for shortcuts',
    ''
  ].join('\n')
}

async function setupClaudePane(
  initialComposer: string,
  opts: { busyAfterPaste?: boolean; lateRenderCapturesRemaining?: number; captureFail?: boolean } = {}
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-claude-double-paste-'))
  const db = await createTestMemoryDb()
  const calls: string[][] = []
  let composer = initialComposer
  let pasted = false
  let submitted = false
  const provider = providerProcessFixture([
    { id: '%900011', session: 'tns-codorq', family: 'claude', index: 1 }
  ])
  const runner: TmuxRunner = (args) => {
    calls.push([...args])
    const evidence = provider.evidence(args)
    if (evidence) return evidence
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0\n', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) return { status: 0, stdout: '86\n', stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
    if (args[0] === 'list-panes') return { status: 0, stdout: `%900011\ttns-codorq\t1\t5\tclaude\t/tmp/ws\tclaude\t${process.pid}\t0\n`, stderr: '' }
    if (args[0] === 'capture-pane') {
      if (opts.captureFail) {
        return { status: 1, stdout: '', stderr: 'capture failed' }
      }
      if (pasted && opts.lateRenderCapturesRemaining && opts.lateRenderCapturesRemaining > 0) {
        opts.lateRenderCapturesRemaining -= 1
        return { status: 0, stdout: claudeScreen('', '⏺ Settled previous response.'), stderr: '' }
      }
      const header = submitted
        ? `⏺ Running turn…\n❯ ${initialComposer || 'codorq-wake: check-in'}`
        : (opts.busyAfterPaste && pasted ? '✳ Thinking…' : '⏺ Settled previous response.')
      return { status: 0, stdout: claudeScreen(composer, header), stderr: '' }
    }
    if (args[0] === 'paste-buffer') {
      composer = `${composer}codorq-wake: check-in`
      pasted = true
      return { status: 0, stdout: '', stderr: '' }
    }
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
      composer = ''
      submitted = true
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    dataDir,
    tmuxRunner: runner,
    tmuxDeliverySleeper: () => {},
    wakeInputRecheckDelayMs: 0,
    wakeLeadDebounceMs: 0,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader
  }))
  await service.upsertWorkspaceAsync({ id: 'ws-dp', title: 'Double paste test', paths: ['/tmp/ws-dp'] })
  const agent = await service.registerAgentInstance({
    workspaceId: 'ws-dp', family: 'claude', roles: ['dev'], sessionId: 'sess-gamma'
  })
  await service.startRuntimeSessionAsync({
    workspaceId: 'ws-dp', agentId: agent.id, sessionId: 'sess-gamma',
    tmuxSessionName: 'tns-codorq', primaryWindowIndex: 1, primaryPaneId: '%900011'
  })
  const binding = await service.createTerminalBinding({
    workspaceId: 'ws-dp', agentId: agent.id, sessionId: 'sess-gamma',
    tmuxSessionName: 'tns-codorq', tmuxWindowIndex: 1, tmuxPaneIndex: 5, tmuxPaneId: '%900011'
  })
  return {
    db, service, agent, binding, calls,
    setBusyAfterPaste: (value: boolean) => { opts.busyAfterPaste = value },
    setLateRenderCaptures: (value: number) => { opts.lateRenderCapturesRemaining = value },
    setCaptureFail: (value: boolean) => { opts.captureFail = value },
    getComposer: () => composer,
    cleanup: async () => {
      await service.close()
      await db.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}

test('owned unsubmitted Claude routine wake recovers once while a distinct incoming request stays deferred', async () => {
  const f = await setupClaudePane('', { busyAfterPaste: true })
  try {
    // 1. First wake pastes, pane turns busy before Enter (unsubmitted wake recorded as inserted).
    const first = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'workspace-event', title: 'Routine check-in', reason: 'idle_tick',
      requireExecutableWork: false
    })
    assert.equal(first.ok, false)
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.getComposer(), 'codorq-wake: check-in')

    // Age past WAKE_ACK_WINDOW_MS and settle pane so owned recovery is eligible.
    f.setBusyAfterPaste(false)
    const storedAgent = await f.service.getAgentInstanceByIdAsync(f.agent.id)
    const wakeSub = storedAgent?.metadata?.wakeSubmission as Record<string, unknown> | undefined
    assert.equal(wakeSub?.state, 'inserted', 'originating paste must record owned unsubmitted wake')
    await f.service.updateAgentInstanceAsync({
      agentId: f.agent.id,
      metadata: {
        wakeSubmission: {
          ...wakeSub,
          insertedAt: new Date(Date.now() - wakeSubmission.WAKE_ACK_WINDOW_MS - 100).toISOString()
        }
      },
      canonicalizeIdentityLabels: false
    })

    // 2. Incoming distinct directed wake (overrideUnackableWake: true) stays deferred without
    // pasting a second copy or locking as user_input_present.
    f.calls.length = 0
    const second = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'agent-prompt', title: 'Directed prompt', reason: 'agent_prompt',
      prompt: 'codorq-wake: check-in — read direct channel (channel_read)',
      overrideUnackableWake: true, requireExecutableWork: false
    })
    assert.deepEqual(second, { ok: false, reason: 'target_pending_automated_wake_prompt' })
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 0, 'never pastes a second wake onto owned unsubmitted wake')
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
    assert.equal(f.getComposer(), 'codorq-wake: check-in')

    // 3. Compatible routine check-in recovers the owned unsubmitted wake once.
    const third = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'workspace-event', title: 'Routine check-in', reason: 'idle_tick',
      requireExecutableWork: false
    })
    assert.deepEqual(third, { ok: true })
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 0, 'never pastes a second wake during recovery')
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 1, 'submits owned wake once')
    assert.equal(f.getComposer(), '')
  } finally {
    await f.cleanup()
  }
})

test('unowned single or concatenated Claude routine wakes never paste, never send Enter, and never lock as user_input_present', async () => {
  for (const [text, expectedReason] of [
    ['codorq-wake: check-in', 'target_pending_automated_wake_prompt'],
    ['codorq-wake: check-incodorq-wake: check-in', 'target_concatenated_runtime_wakes']
  ] as const) {
    const f = await setupClaudePane(text)
    try {
      const res = await (f.service as any).sendWakeToBindingAsync({
        workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
        taskId: 'agent-prompt', title: 'Lead prompt', reason: 'agent_prompt',
        overrideUnackableWake: true, requireExecutableWork: false
      })
      assert.deepEqual(res, { ok: false, reason: expectedReason })
      assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 0)
      assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
      assert.equal(f.getComposer(), text)
    } finally {
      await f.cleanup()
    }
  }
})

test('genuine operator text and mixed wake+operator text stay untouched as user_input_present', async () => {
  for (const text of ['fix bug', 'codorq-wake: check-in please also fix X']) {
    const f = await setupClaudePane(text)
    try {
      const res = await (f.service as any).sendWakeToBindingAsync({
        workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
        taskId: 'agent-prompt', title: 'Directed wake', reason: 'agent_prompt',
        overrideUnackableWake: true, requireExecutableWork: false
      })
      assert.deepEqual(res, { ok: false, reason: 'user_input_present' })
      assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 0)
      assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
      assert.equal(f.getComposer(), text)
    } finally {
      await f.cleanup()
    }
  }
})

test('late-render prompt_insertion_unverified leaves unsubmitted wake in composer; second wake never pastes onto it or locks as user_input_present', async () => {
  // Post-paste `paste` + `paste_verify` captures see empty composer (late render), so wake 1
  // fails with prompt_insertion_unverified (0 Enter) while wake 1 text lands in composer.
  const f = await setupClaudePane('', { lateRenderCapturesRemaining: 2 })
  try {
    const first = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'b29a9c60', title: 'Watchdog resume', reason: 'session_watchdog_stall_resume',
      requireExecutableWork: false
    })
    assert.deepEqual(first, { ok: false, reason: 'prompt_insertion_unverified' })
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
    assert.equal(f.getComposer(), 'codorq-wake: check-in')

    // Once rendered in the composer, a subsequent wake (even with overrideUnackableWake)
    // must never paste a second copy and must not lock as user_input_present.
    const second = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'agent-prompt', title: 'Lead prompt', reason: 'agent_prompt',
      overrideUnackableWake: true, requireExecutableWork: false
    })
    assert.deepEqual(second, { ok: false, reason: 'target_pending_automated_wake_prompt' })
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1, 'never pastes a second wake onto late-rendered unsubmitted wake')
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
    assert.equal(f.getComposer(), 'codorq-wake: check-in')
  } finally {
    await f.cleanup()
  }
})

test('concurrent wake deliveries using distinct effective lock keys (%900011 vs tns-codorq:1.5) serialize on the same pane', async () => {
  const f = await setupClaudePane('')
  try {
    // On df1bc1aa, p1 (with binding.tmuxPaneId = '%900011') locks '%900011', while p2 (without binding,
    // target = 'tns-codorq:1.5') locks 'tns-codorq:1.5'. With synchronous capture/paste in this fixture,
    // p2 runs after p1's paste and refuses with target_pending_automated_wake_prompt on df1bc1aa
    // instead of serializing at activeWakeDeliveries with wake_delivery_in_progress.
    const p1 = (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 't-1', title: 'Wake 1', reason: 'idle_tick', requireExecutableWork: false
    })
    const p2 = (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, target: 'tns-codorq:1.5',
      taskId: 't-2', title: 'Wake 2', reason: 'assigned_not_claimed', requireExecutableWork: false
    })
    const [r1, r2] = await Promise.all([p1, p2])
    const results = [r1, r2]
    assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results))
    assert.equal(results.filter(r => !r.ok && r.reason === 'wake_delivery_in_progress').length, 1, JSON.stringify(results))
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
  } finally {
    await f.cleanup()
  }
})

test('same-task watchdog-to-watchdog retry after prompt_insertion_unverified never double-pastes on stale or unreadable pre-paste frames', async () => {
  const f = await setupClaudePane('', { lateRenderCapturesRemaining: 2 })
  try {
    const first = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'b29a9c60', title: 'Watchdog resume', reason: 'session_watchdog_stall_resume',
      requireExecutableWork: false
    })
    assert.deepEqual(first, { ok: false, reason: 'prompt_insertion_unverified' })
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
    assert.equal(f.getComposer(), 'codorq-wake: check-in')

    // Second watchdog attempt on the same task with a still-stale empty pre-paste frame:
    // uncertainClaudeWakeByPane + composer checks must prevent a second paste.
    f.setLateRenderCaptures(10)
    const secondStale = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'b29a9c60', title: 'Watchdog resume', reason: 'session_watchdog_stall_resume',
      requireExecutableWork: false
    })
    assert.equal(secondStale.ok, false)
    assert.ok(
      ['claude_wake_insertion_pending', 'target_claude_composer_unverified', 'target_pending_automated_wake_prompt'].includes(secondStale.reason),
      `unexpected reason on stale frame: ${JSON.stringify(secondStale)}`
    )
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
    assert.equal(f.getComposer(), 'codorq-wake: check-in')

    // Third watchdog attempt on the same task with an unreadable pre-paste frame:
    f.setLateRenderCaptures(0)
    f.setCaptureFail(true)
    const thirdUnreadable = await (f.service as any).sendWakeToBindingAsync({
      workspaceId: 'ws-dp', agent: f.agent, binding: f.binding, target: 'tns-codorq:1.5',
      taskId: 'b29a9c60', title: 'Watchdog resume', reason: 'session_watchdog_stall_resume',
      requireExecutableWork: false
    })
    assert.equal(thirdUnreadable.ok, false)
    assert.ok(
      ['claude_wake_insertion_pending', 'target_claude_composer_unverified', 'target_pending_automated_wake_prompt'].includes(thirdUnreadable.reason),
      `unexpected reason on unreadable frame: ${JSON.stringify(thirdUnreadable)}`
    )
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 0)
    assert.equal(f.getComposer(), 'codorq-wake: check-in')
  } finally {
    await f.cleanup()
  }
})
