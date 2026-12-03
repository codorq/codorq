import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CLAUDE_DIRECT_CHANNEL_READ_WAKE,
  CLAUDE_MINIMAL_CHECK_IN_WAKE,
  CLAUDE_SHORT_CHANNEL_READ_WAKE,
  claudePromptFitsSingleLine,
  extractClaudePaneWidth,
  selectBoundedClaudeChannelWake
} from '../src/core/claude-wake-prompt.js'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { describeWakeRefusal } from '../src/core/wake-refusal.js'
import { readPersistedChannelMessages, startChannelServer } from '../src/channel/socket.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { partialServiceOptions } from './support/service-options.js'

const CLAUDE_WIDTH_86 = 86
const CLAUDE_RULE_86 = '─'.repeat(CLAUDE_WIDTH_86)

function claudeScreen(
  composerBody: string[],
  header = '⏺ Settled previous response.',
  footer = '  ? for shortcuts',
  width = CLAUDE_WIDTH_86
): string {
  const rule = '─'.repeat(width)
  return [
    header,
    '',
    rule,
    ...composerBody,
    rule,
    '   [Opus 5] 📁 acme-ledger',
    footer,
    ''
  ].join('\n')
}

async function setupClaudeFixture(opts: {
  paneWidth?: number | null
  captureHandler: (args: ReadonlyArray<string>, pastedText: string, inserted: boolean, submitted: boolean) => string
  startChannel?: boolean
  useCustomHistory?: boolean
  family?: 'claude' | 'codex'
  withProductionOnPost?: boolean
}) {
  const db = await createTestMemoryDb()
  const root = mkdtempSync(join(tmpdir(), 'cdq-cw-'))
  const socketRoot = mkdtempSync('/tmp/cdq-cw-')
  const historyDir = join(root, 'channel-events')
  const serverHistoryDir = opts.useCustomHistory ? join(root, 'custom-history') : historyDir
  const socketPath = join(socketRoot, 'c.sock')
  let hostService: MemoryService | undefined
  const channelServer = opts.startChannel === false
    ? null
    : await startChannelServer({
        socketPath,
        historySize: 100,
        persistenceDir: serverHistoryDir,
        ...(opts.withProductionOnPost ? {
          onPost: (message) => {
            void hostService?.handleChannelAttentionWakeAsync(message)
          }
        } : {})
      })

  const paneId = '%900075'
  const family = opts.family ?? 'claude'
  const provider = providerProcessFixture([
    { id: paneId, session: 'tns-claude-directed-wake', window: 1, index: 0, family }
  ])

  const calls: string[][] = []
  let pastedText = ''
  let inserted = false
  let submitted = false

  const runner: TmuxRunner = (args) => provider.merge(args, (() => {
    calls.push([...args])
    if (args[0] === 'display-message' && args.includes('#{pane_width}')) {
      if (opts.paneWidth === null) return { status: 0, stdout: '', stderr: '' }
      return { status: 0, stdout: `${opts.paneWidth ?? CLAUDE_WIDTH_86}\n`, stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) {
      return { status: 0, stdout: '0\n', stderr: '' }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: `${family}\n`, stderr: '' }
    }
    if (args[0] === 'set-buffer') {
      pastedText = args[args.length - 1] || ''
    }
    if (args[0] === 'paste-buffer') {
      inserted = true
    }
    if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
      submitted = true
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: opts.captureHandler(args, pastedText, inserted, submitted), stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  })())

  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    dataDir: root,
    channelSocketPath: opts.startChannel === false ? join(socketRoot, 'missing.sock') : socketPath,
    wakeInputRecheckDelayMs: 0,
    tmuxDeliverySleeper: () => {},
    tmuxRunner: runner,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader
  }))
  hostService = service

  const wsId = 'acme-ledger'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Acme Ledger', paths: [root] })
  const lead = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['lead'],
    displayName: 'cl-acme-zeta',
    sessionId: 'sess-lead'
  })
  await service.setWorkspaceLeadAsync({
    workspaceId: wsId,
    agentId: lead.id,
    actorAgentId: lead.id,
    trigger: 'manual',
    leadState: 'locked'
  })
  const reviewer = await service.registerAgentInstance({
    workspaceId: wsId,
    family,
    roles: ['reviewer'],
    displayName: 'cl-acme-alpha',
    sessionId: 'sess-reviewer'
  })
  await service.startRuntimeSessionAsync({
    workspaceId: wsId,
    agentId: reviewer.id,
    sessionId: 'sess-reviewer',
    tmuxSessionName: 'tns-claude-directed-wake',
    primaryWindowIndex: 1,
    primaryPaneId: paneId
  })
  await service.createTerminalBinding({
    workspaceId: wsId,
    agentId: reviewer.id,
    sessionId: 'sess-reviewer',
    tmuxSessionName: 'tns-claude-directed-wake',
    tmuxWindowIndex: 1,
    tmuxPaneIndex: 0,
    tmuxPaneId: paneId
  })

  return {
    db,
    root,
    historyDir,
    serverHistoryDir,
    paneId,
    wsId,
    lead,
    reviewer,
    service,
    calls,
    resetAttempt: () => {
      calls.length = 0
      pastedText = ''
      inserted = false
      submitted = false
    },
    getPastedText: () => pastedText,
    cleanup: async () => {
      if (channelServer) await channelServer.close()
      await db.close()
      rmSync(root, { recursive: true, force: true })
      rmSync(socketRoot, { recursive: true, force: true })
    }
  }
}

test('pure helpers: single-line Claude budget handles 86 cols, narrow widths, newlines, and rule extraction', () => {
  assert.equal(claudePromptFitsSingleLine('codorq-wake: directed runtime prompt (not operator-typed) — c', 86), true)
  assert.equal(claudePromptFitsSingleLine('codorq-wake: check-in', 86), true)
  assert.equal(claudePromptFitsSingleLine('a'.repeat(81), 86), false)
  assert.equal(claudePromptFitsSingleLine('line one\nline two', undefined), false)
  assert.equal(claudePromptFitsSingleLine('short text', undefined), null)

  assert.equal(selectBoundedClaudeChannelWake(86), CLAUDE_DIRECT_CHANNEL_READ_WAKE)
  assert.equal(selectBoundedClaudeChannelWake(50), CLAUDE_SHORT_CHANNEL_READ_WAKE)
  assert.equal(selectBoundedClaudeChannelWake(35), CLAUDE_MINIMAL_CHECK_IN_WAKE)
  assert.equal(selectBoundedClaudeChannelWake(20), null)
  assert.equal(selectBoundedClaudeChannelWake(), null)

  assert.equal(extractClaudePaneWidth('', claudeScreen(['❯ ']).split('\n')), 86)
  assert.equal(extractClaudePaneWidth('72\n'), 72)
})

test('long directed Claude request at 86 cols persists complete instruction to direct channel and delivers short wake', async () => {
  const f = await setupClaudeFixture({
    captureHandler: (_args, pastedText, inserted, submitted) => {
      if (submitted) return claudeScreen(['❯ '], `❯ ${pastedText}\n● Working (1s · esc to interrupt)`, '  ⏵⏵ auto mode on (esc to interrupt)')
      if (inserted) return claudeScreen([`❯ ${pastedText}`])
      return claudeScreen(['❯ '])
    }
  })
  try {
    const longInstruction =
      'Review PR #2354 in full: verify money-flow invariants, idempotency keys, rollback behavior, and post structured findings.'
    const result = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: longInstruction,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.sent, [f.reviewer.id])
    assert.equal(f.getPastedText(), CLAUDE_DIRECT_CHANNEL_READ_WAKE)
    assert.ok(!f.getPastedText().includes('PR #2354'), 'full instructions must not be copied into the composer')
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && c.includes('C-m')).length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && c.includes('Enter')).length, 0)

    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const page = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic })
    assert.equal(page.messages.length, 1)
    assert.equal(page.messages[0].message, longInstruction)
    assert.equal(page.messages[0].metadata?.kind, 'directed_wake_instruction')
  } finally {
    await f.cleanup()
  }
})

test('short already-single-line Claude wake stays on current behavior without channel redirect', async () => {
  const f = await setupClaudeFixture({
    captureHandler: (_args, pastedText, inserted, submitted) => {
      if (submitted) return claudeScreen(['❯ '], `❯ ${pastedText}\n● Working (1s · esc to interrupt)`, '  ⏵⏵ auto mode on (esc to interrupt)')
      if (inserted) return claudeScreen([`❯ ${pastedText}`])
      return claudeScreen(['❯ '])
    }
  })
  try {
    const result = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: 'c',
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.sent, [f.reviewer.id])
    assert.equal(f.getPastedText(), 'codorq-wake: directed runtime prompt (not operator-typed) — c')

    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const page = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic })
    assert.equal(page.messages.length, 0, 'ordinary short wake keeps current behavior')
  } finally {
    await f.cleanup()
  }
})

test('failed durable write refuses without pasting short wake into pane', async () => {
  const f = await setupClaudeFixture({
    startChannel: false,
    captureHandler: () => claudeScreen(['❯ '])
  })
  try {
    const longInstruction = 'Check money-flow PR #2354 carefully across both adapters and post findings.'
    const result = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: longInstruction,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused.length, 1)
    assert.equal(result.refused[0].reason, 'durable_channel_handoff_failed')
    assert.doesNotMatch(result.refused[0].nextStep, /Unrecognised refusal reason/)
    assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
  } finally {
    await f.cleanup()
  }
})

test('a writer-side history override cannot authorize a short wake with no recipient-readable instruction', async () => {
  const f = await setupClaudeFixture({
    useCustomHistory: true,
    captureHandler: (_args, pastedText, inserted, submitted) => {
      if (submitted) return claudeScreen(['❯ '], `❯ ${pastedText}\n● Working (1s · esc to interrupt)`)
      return claudeScreen([inserted ? `❯ ${pastedText}` : '❯ '])
    }
  })
  try {
    const prompt = 'Review the synthetic release checklist and note any missing evidence.'
    const result = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused[0]?.reason, 'durable_channel_handoff_failed')
    assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const serverRows = readPersistedChannelMessages(f.serverHistoryDir, { workspaceId: f.wsId, topic }).messages
    assert.deepEqual(serverRows.map(message => message.message), [prompt])
    assert.deepEqual(readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages, [])
  } finally {
    await f.cleanup()
  }
})

test('an unknown composer width preserves a long instruction without writing to the pane', async () => {
  const f = await setupClaudeFixture({
    paneWidth: null,
    captureHandler: (args) => args.includes('-J') ? '' : claudeScreen(['❯ '])
  })
  try {
    const prompt = 'Review the synthetic release checklist and compare notes on reliability and retry behavior.'
    const result = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused[0]?.reason, 'prompt_exceeds_composer_budget')
    assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const messages = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages
    assert.deepEqual(messages.map(message => message.message), [prompt])
  } finally {
    await f.cleanup()
  }
})

test('collapsed multirow (↑ 1 more), occupied, and edited composer never receive extra paste or Enter', async () => {
  for (const mode of ['collapsed_before', 'edited_before', 'collapsed_after'] as const) {
    const f = await setupClaudeFixture({
      captureHandler: (_args, _pastedText, inserted) => {
        if (mode === 'collapsed_before') {
          return claudeScreen(['  ↑ 1 more', '  residual wrapped line'])
        }
        if (mode === 'edited_before') {
          return claudeScreen(['❯ operator typed partial instruction'])
        }
        if (inserted) {
          return claudeScreen(['  ↑ 1 more', '  collapsed content'])
        }
        return claudeScreen(['❯ '])
      }
    })
    try {
      const longInstruction = 'Review PR #2354 carefully across both adapters and post findings.'
      const result = await f.service.sendCheckInPromptAsync({
        workspaceId: f.wsId,
        agentIds: [f.reviewer.id],
        prompt: longInstruction,
        caller: { kind: 'agent', agentId: f.lead.id }
      })

      assert.deepEqual(result.sent, [])
      assert.equal(result.refused.length, 1)
      if (mode === 'edited_before') {
        assert.equal(result.refused[0].reason, 'user_input_present')
        assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
      } else if (mode === 'collapsed_before') {
        assert.equal(result.refused[0].reason, 'target_claude_composer_unverified')
        assert.equal(f.calls.some(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), false)
      } else {
        assert.equal(result.refused[0].reason, 'prompt_insertion_unverified')
        assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1, 'no extra paste on collapsed composer')
        assert.equal(f.calls.filter(c => c[0] === 'send-keys').length, 0, 'no Enter on unverified composer')
        const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
        const page = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic })
        assert.equal(page.messages.length, 1, 'durable instruction still preserved when refused post-store')
      }
    } finally {
      await f.cleanup()
    }
  }
})

test('retry deduplication keeps one readable channel copy across failed retry, dry run writes nothing, and auth refusals stay intact', async () => {
  let allowCleanIdle = false
  const f = await setupClaudeFixture({
    captureHandler: (_args, pastedText, inserted, submitted) => {
      if (!allowCleanIdle) {
        return claudeScreen(['❯   foreign draft'])
      }
      if (submitted) return claudeScreen(['❯ '], `❯ ${pastedText}\n● Working (1s · esc to interrupt)`, '  ⏵⏵ auto mode on (esc to interrupt)')
      if (inserted) return claudeScreen([`❯ ${pastedText}`])
      return claudeScreen(['❯ '])
    }
  })
  try {
    const unauthorized = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: 'Unauthorized long instruction '.repeat(4),
      caller: { kind: 'agent', agentId: 'foreign-agent' }
    })
    assert.equal(unauthorized.refused[0].reason, 'prompt_caller_unresolved')

    const dry = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: 'Dry run long instruction '.repeat(4),
      dryRun: true,
      caller: { kind: 'agent', agentId: f.lead.id }
    })
    assert.equal(dry.dryRun, true)
    assert.deepEqual(dry.simulated, [f.reviewer.id])
    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages.length, 0)

    const longInstruction = 'Review PR #2354 in full: verify money-flow invariants and post structured findings.'
    // Ensure capture fails via copy-mode/occupied post-store so retry dedup is exercised
    allowCleanIdle = true
    f.calls.length = 0

    // Force permission dialog on first attempt via temporary screen state
    let modal = true
    const runner = (f.service as any).options.tmuxRunner
    ;(f.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) => {
      if (modal && args[0] === 'capture-pane') {
        return {
          status: 0,
          stdout: 'Allow Bash command?\n1. Yes\n2. No\n',
          stderr: ''
        }
      }
      return runner(args)
    }

    const attempt1 = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: longInstruction,
      caller: { kind: 'agent', agentId: f.lead.id }
    })
    assert.deepEqual(attempt1.sent, [])
    assert.equal(attempt1.refused[0].reason, 'target_native_decision_dialog')
    assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages.length, 1)

    modal = false
    f.resetAttempt()
    const attempt2 = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: longInstruction,
      caller: { kind: 'agent', agentId: f.lead.id }
    })
    assert.deepEqual(attempt2.sent, [f.reviewer.id])
    assert.equal(f.getPastedText(), CLAUDE_DIRECT_CHANNEL_READ_WAKE)
    const afterRetry = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic })
    assert.equal(afterRetry.messages.length, 1, 'retry with identical instruction must deduplicate channel writes')
    assert.equal(afterRetry.messages[0].message, longInstruction)
  } finally {
    await f.cleanup()
  }
})

test('pending compact precedence is recognized and blocks directed prompt without writing channel or pasting', async () => {
  const f = await setupClaudeFixture({
    captureHandler: () => claudeScreen(['❯ '])
  })
  try {
    await lifecycle.createCycle({ adapter: f.db.getAdapter() }, {
      workspaceId: f.wsId,
      agentId: f.reviewer.id,
      sessionId: 'sess-reviewer',
      bindingId: 'binding-1',
      tmuxPaneId: f.paneId,
      family: 'claude',
      action: 'compact',
      mode: 'automatic',
      threshold: 90,
      pct: 92
    })

    const longInstruction = 'Review PR #2354 in full: verify money-flow invariants and post findings.'
    const result = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: longInstruction,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused.length, 1)
    assert.equal(result.refused[0].reason, 'pending_context_directive_takes_precedence')
    assert.doesNotMatch(result.refused[0].nextStep, /Unrecognised refusal reason/)
    assert.equal(describeWakeRefusal('pending_context_directive_takes_precedence (cycle cyc-1 pending delivery)').nextStep, result.refused[0].nextStep)

    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages.length, 0)
    assert.equal(f.calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
  } finally {
    await f.cleanup()
  }
})

test('production onPost callback leaves one terminal delivery owner across success and refusal', async () => {
  let modal = false
  const f = await setupClaudeFixture({
    withProductionOnPost: true,
    captureHandler: (_args, pastedText, inserted, submitted) => {
      if (modal) return 'Allow Bash command?\n1. Yes\n2. No\n'
      if (submitted) return claudeScreen(['❯ '], `❯ ${pastedText}\n● Working (1s · esc to interrupt)`, '  ⏵⏵ auto mode on (esc to interrupt)')
      if (inserted) return claudeScreen([`❯ ${pastedText}`])
      return claudeScreen(['❯ '])
    }
  })
  try {
    // Separate MCP-session service from host service driving onPost (mirrors src/index.ts withMcpSession).
    const mcpService = f.service.withMcpSession('mcp-sess-lead')

    // Case 1: Refusal post-store must not get a secondary host wake via onPost.
    modal = true
    const refused = await mcpService.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: 'Synthetic review A: check idempotency and error handling across adapters.',
      caller: { kind: 'agent', agentId: f.lead.id }
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(refused.sent, [])
    assert.equal(refused.refused[0].reason, 'target_native_decision_dialog')
    assert.equal(f.calls.some(c => ['paste-buffer', 'send-keys'].includes(c[0])), false, 'no secondary host wake on refusal')

    // Case 2: Successful delivery from separate MCP caller yields exactly one paste and one C-m.
    modal = false
    f.resetAttempt()
    const ok = await mcpService.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: 'Synthetic review A: check idempotency and error handling across adapters.',
      caller: { kind: 'agent', agentId: f.lead.id }
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(ok.sent, [f.reviewer.id])
    assert.deepEqual(ok.refused, [])
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1, 'single terminal owner performs one paste only')
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && c.includes('C-m')).length, 1, 'single terminal owner sends one C-m only')
  } finally {
    await f.cleanup()
  }
})

test('recipient workspace_my_work exposes each instruction once and deduplicates A/B/A pending retries', async () => {
  const f = await setupClaudeFixture({
    captureHandler: () => 'Allow Bash command?\n1. Yes\n2. No\n'
  })
  try {
    const instrA = 'Synthetic review A: inspect settlement rounding and audit log coverage across both adapters.'
    const instrB = 'Synthetic review B: verify rollback compensation when adapter commit fails mid-flight.'

    await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: instrA,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const firstWork = await f.service.workspaceMyWork(f.wsId, f.reviewer.id, 20, { detail: 'full' })
    assert.equal(firstWork.ok, true)
    assert.ok('inbox' in firstWork && 'channelAttention' in firstWork)
    const inboxA = (firstWork.inbox?.items || []).filter(item => item.message === instrA)
    const attentionA = (firstWork.channelAttention || []).filter(item => item.message === instrA)
    assert.equal(inboxA.length, 1, 'recipient inbox exposes addressed instruction exactly once')
    assert.equal(attentionA.length, 1, 'recipient channelAttention exposes addressed instruction exactly once')

    // Identical redelivery (A -> A) stays deduplicated.
    await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: instrA,
      caller: { kind: 'agent', agentId: f.lead.id }
    })
    assert.equal(readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages.length, 1)

    // Interleaved instruction B persists once, then repeating A (A/B/A) stays deduplicated.
    await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: instrB,
      caller: { kind: 'agent', agentId: f.lead.id }
    })
    await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: instrA,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    const messages = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages
    assert.equal(messages.length, 2, 'A/B/A must not repost A while pending in same session')
    assert.deepEqual(messages.map(m => m.message), [instrB, instrA])

    const finalWork = await f.service.workspaceMyWork(f.wsId, f.reviewer.id, 20, { detail: 'full' })
    assert.equal(finalWork.ok, true)
    assert.ok('inbox' in finalWork)
    const deliveredTexts = (finalWork.inbox?.items || []).filter(item => item.message === instrA || item.message === instrB).map(i => i.message)
    assert.deepEqual(deliveredTexts, [instrA, instrB], 'recipient inbox contains one copy each of A and B')
  } finally {
    await f.cleanup()
  }
})

test('retry deduplicates a pending instruction behind a full page of newer notices', async () => {
  const f = await setupClaudeFixture({
    captureHandler: () => 'Allow Bash command?\n1. Yes\n2. No\n'
  })
  try {
    const prompt = 'Review the synthetic release checklist for the pending change and keep the findings in the task.'
    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const request = {
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt,
      caller: { kind: 'agent' as const, agentId: f.lead.id }
    }

    const initial = await f.service.sendCheckInPromptAsync(request)
    assert.deepEqual(initial.sent, [])
    assert.deepEqual(initial.refused.map(item => item.reason), ['target_native_decision_dialog'])
    const [persisted] = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages
    assert.equal(persisted.message, prompt)

    // Equal timestamps exercise the cursor's append-order tie break as well as the page boundary.
    const { timestamp } = persisted
    const notices = Array.from({ length: 100 }, (_, index) => JSON.stringify({
      type: 'message',
      topic,
      timestamp,
      sender: 'Tester',
      message: `Synthetic status ${index}`
    }))
    appendFileSync(join(f.historyDir, `${timestamp.slice(0, 10)}.jsonl`), notices.join('\n') + '\n')
    const firstPage = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic, limit: 100 })
    assert.equal(firstPage.hasMore, true)
    assert.ok(firstPage.messages.every(message => message.message !== prompt))

    const retry = await f.service.sendCheckInPromptAsync(request)
    assert.deepEqual(retry.sent, [])
    assert.deepEqual(retry.refused.map(item => item.reason), ['target_native_decision_dialog'])
    assert.equal(f.calls.filter(call => call[0] === 'paste-buffer' || call[0] === 'send-keys').length, 0)
    const messages = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic, limit: 200 }).messages
    assert.equal(messages.filter(message => message.message === prompt).length, 1)
  } finally {
    await f.cleanup()
  }
})

test('an expired unrelated instruction does not hide a newer pending retry', async () => {
  const f = await setupClaudeFixture({
    captureHandler: () => 'Allow Bash command?\n1. Yes\n2. No\n'
  })
  try {
    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const timestamp = new Date(Date.now() - 10 * 60_000).toISOString()
    const expired = 'Older synthetic review instruction.'
    appendFileSync(join(f.historyDir, `${timestamp.slice(0, 10)}.jsonl`), JSON.stringify({
      type: 'message',
      topic,
      timestamp,
      sender: 'Tester',
      message: expired,
      metadata: { kind: 'directed_wake_instruction', agentId: f.reviewer.id, sessionId: 'sess-reviewer' }
    }) + '\n')
    const prompt = 'Review the synthetic release checklist for the pending change and keep the findings in the task.'
    const request = {
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt,
      caller: { kind: 'agent' as const, agentId: f.lead.id }
    }

    const initial = await f.service.sendCheckInPromptAsync(request)
    const retry = await f.service.sendCheckInPromptAsync(request)
    assert.deepEqual(initial.sent, [])
    assert.deepEqual(retry.sent, [])
    assert.deepEqual(initial.refused.map(item => item.reason), ['target_native_decision_dialog'])
    assert.deepEqual(retry.refused.map(item => item.reason), ['target_native_decision_dialog'])
    const messages = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages
    assert.deepEqual(messages.map(message => message.message), [prompt, expired])
  } finally {
    await f.cleanup()
  }
})

test('57-column ORB2 multi-task directed prompt persists complete instructions, fits narrow wake, and sends single C-m', async () => {
  const f = await setupClaudeFixture({
    paneWidth: 57,
    captureHandler: (_args, pastedText, inserted, submitted) => {
      if (submitted) {
        return claudeScreen(['❯ '], `❯ ${pastedText}\n● Working (1s · esc to interrupt)`, '  ⏵⏵ auto mode on (esc to interrupt)', 57)
      }
      return claudeScreen([inserted ? `❯ ${pastedText}` : '❯ '], '⏺ Ready.', '  ? for shortcuts', 57)
    }
  })
  try {
    const multiTaskInstruction =
      'Review and validate synthetic assigned tasks 6e5029f3, f8bc9d85, and 01ee15b9: check criteria, run tests, and post findings.'
    const result = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: multiTaskInstruction,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.sent, [f.reviewer.id])
    assert.equal(f.getPastedText(), CLAUDE_SHORT_CHANNEL_READ_WAKE)
    assert.equal(claudePromptFitsSingleLine(f.getPastedText(), 57), true)
    assert.ok(!f.getPastedText().includes('6e5029f3'), 'multi-task instructions must stay in direct channel')
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && c.includes('C-m')).length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && c.includes('Enter')).length, 0)

    const topic = `workspace/${f.wsId}/agent/${f.reviewer.id}`
    const persisted = readPersistedChannelMessages(f.historyDir, { workspaceId: f.wsId, topic }).messages
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].message, multiTaskInstruction)
    const inbox = await f.service.workspaceMyWork(f.wsId, f.reviewer.id, 20, { detail: 'full' })
    assert.equal(inbox.ok, true)
    assert.ok('inbox' in inbox)
    assert.equal((inbox.inbox?.items || []).filter(i => i.message === multiTaskInstruction).length, 1)
  } finally {
    await f.cleanup()
  }
})

test('35x32 narrow pane delivers minimal single-line wake with deferred recipient readback and refuses collapsed ↑ 8 more', async () => {
  // Positive 35x32 case: capture-derived width (35 cols x 32 rows layout) delivers minimal check-in wake and deferred read.
  const f = await setupClaudeFixture({
    paneWidth: null,
    captureHandler: (args, pastedText, inserted, submitted) => {
      if (submitted) {
        return claudeScreen(['❯ '], `❯ ${pastedText}\n● Working (1s · esc to interrupt)`, '  ⏵⏵ auto mode on (esc to interrupt)', 35)
      }
      if (args.includes('-J') && !inserted) {
        return claudeScreen(['❯ '], '⏺ Previous turn settled cleanly.', '  ? for shortcuts', 35)
      }
      return claudeScreen([inserted ? `❯ ${pastedText}` : '❯ '], '⏺ Previous turn settled cleanly.', '  ? for shortcuts', 35)
    }
  })
  try {
    assert.equal(extractClaudePaneWidth('', claudeScreen(['❯ '], '⏺ Ready.', '  ? for shortcuts', 35).split('\n')), 35)
    const directedPrompt =
      'codorq-wake: check-in — Take assigned CI preflight task 30a9cd40 on exact candidate and verify guard closure.'
    const okResult = await f.service.sendCheckInPromptAsync({
      workspaceId: f.wsId,
      agentIds: [f.reviewer.id],
      prompt: directedPrompt,
      caller: { kind: 'agent', agentId: f.lead.id }
    })

    assert.deepEqual(okResult.refused, [])
    assert.deepEqual(okResult.sent, [f.reviewer.id])
    assert.equal(f.getPastedText(), CLAUDE_MINIMAL_CHECK_IN_WAKE)
    assert.equal(claudePromptFitsSingleLine(f.getPastedText(), 35), true)
    assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'send-keys' && c.includes('C-m')).length, 1)

    // Deferred recipient check-in via workspace_my_work and direct channel reads complete instruction once.
    const work = await f.service.workspaceMyWork(f.wsId, f.reviewer.id, 20, { detail: 'full' })
    assert.equal(work.ok, true)
    assert.ok('inbox' in work && 'channelAttention' in work)
    assert.deepEqual((work.inbox?.items || []).filter(i => i.message === directedPrompt).map(i => i.message), [directedPrompt])
    assert.deepEqual((work.channelAttention || []).filter(i => i.message === directedPrompt).map(i => i.message), [directedPrompt])
  } finally {
    await f.cleanup()
  }

  // Negative 35x32 case: collapsed post-paste `↑ 8 more` with only tail fragment refuses prompt_insertion_unverified with zero Enter.
  const collapsedAfter = await setupClaudeFixture({
    paneWidth: 35,
    captureHandler: (_args, _pastedText, inserted) => {
      if (inserted) {
        return [
          '───────────────────────────────────',
          '  ↑ 8 more',
          '  tail fragment of collapsed wake',
          '───────────────────────────────────',
          '   [Opus 5] 📁 acme-ledger',
          '  ? for shortcuts',
          ''
        ].join('\n')
      }
      return claudeScreen(['❯ '], '⏺ Ready.', '  ? for shortcuts', 35)
    }
  })
  try {
    const prompt = 'Synthetic 35x32 collapsed overflow refusal verification instruction.'
    const refused = await collapsedAfter.service.sendCheckInPromptAsync({
      workspaceId: collapsedAfter.wsId,
      agentIds: [collapsedAfter.reviewer.id],
      prompt,
      caller: { kind: 'agent', agentId: collapsedAfter.lead.id }
    })
    assert.deepEqual(refused.sent, [])
    assert.equal(refused.refused[0]?.reason, 'prompt_insertion_unverified')
    assert.equal(collapsedAfter.calls.filter(c => c[0] === 'paste-buffer').length, 1)
    assert.equal(collapsedAfter.calls.filter(c => c[0] === 'send-keys').length, 0)
  } finally {
    await collapsedAfter.cleanup()
  }
})
