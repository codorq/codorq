import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyConversationRetention,
  extractConversationFromCodexRollout,
  summarizeCodexRollout,
  extractConversationFromTranscript,
  isRuntimeInjectedPrompt,
  DEFAULT_CONVERSATION_RETENTION
} from '../src/core/conversation-log.js'

// The fixtures below are the real entry shapes taken from a live Claude Code transcript, including
// the detail that decides the whole design: an injected runtime wake carries
// origin.kind "human" and promptSource "typed", exactly like an operator turn.
const line = (entry: Record<string, unknown>) => JSON.stringify(entry)

const operatorTurn = line({
  type: 'user',
  uuid: 'u-1',
  timestamp: '2026-09-03T10:13:00.248Z',
  sessionId: 'sess-a',
  origin: { kind: 'human' },
  promptSource: 'typed',
  isSidechain: false,
  message: { role: 'user', content: 'c - kot dev, reviewer' }
})

const automatedWake = line({
  type: 'user',
  uuid: 'u-2',
  timestamp: '2026-09-03T10:14:00.000Z',
  sessionId: 'sess-a',
  origin: { kind: 'human' },
  promptSource: 'typed',
  message: { role: 'user', content: 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work' }
})

const toolResultTurn = line({
  type: 'user',
  uuid: 'u-3',
  timestamp: '2026-09-03T10:15:00.000Z',
  sessionId: 'sess-a',
  message: { role: 'user', content: [{ type: 'tool_result', content: 'Launching skill: codorq' }] }
})

const injectedSkillBody = line({
  type: 'user',
  uuid: 'u-4',
  timestamp: '2026-09-03T10:15:30.000Z',
  sessionId: 'sess-a',
  message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /skills/codorq' }] }
})

const assistantTurn = line({
  type: 'assistant',
  uuid: 'a-1',
  timestamp: '2026-09-03T10:16:00.000Z',
  sessionId: 'sess-a',
  message: {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'private reasoning that must never surface', signature: 'sig' },
      { type: 'text', text: 'Reviewed the branch; two blocking findings.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }
    ]
  }
})

const toolOnlyAssistantTurn = line({
  type: 'assistant',
  uuid: 'a-2',
  timestamp: '2026-09-03T10:17:00.000Z',
  sessionId: 'sess-a',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: {} }] }
})

test('only operator prose and visible assistant prose survive extraction', () => {
  const transcript = [
    line({ type: 'mode', mode: 'normal' }),
    operatorTurn,
    automatedWake,
    toolResultTurn,
    injectedSkillBody,
    assistantTurn,
    toolOnlyAssistantTurn
  ].join('\n')

  const messages = extractConversationFromTranscript(transcript)
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [
    ['operator', 'c - kot dev, reviewer'],
    ['agent', 'Reviewed the branch; two blocking findings.']
  ])
  assert.equal(messages[0].sourceId, 'u-1')
  assert.equal(messages[0].sessionId, 'sess-a')
  assert.equal(messages[1].occurredAt, '2026-09-03T10:16:00.000Z')
})

test('hidden reasoning, tool payloads and injected bodies never reach a message', () => {
  const transcript = [assistantTurn, toolResultTurn, injectedSkillBody].join('\n')
  const rendered = extractConversationFromTranscript(transcript).map((m) => m.content).join('\n')
  assert.doesNotMatch(rendered, /private reasoning/)
  assert.doesNotMatch(rendered, /Launching skill/)
  assert.doesNotMatch(rendered, /Base directory for this skill/)
  assert.doesNotMatch(rendered, /toolu_/)
  assert.doesNotMatch(rendered, /npm test/)
})

test('runtime-injected prompts are recognised by their marker, not by provenance', () => {
  // Every one of these arrives as origin.kind "human", promptSource "typed".
  assert.equal(isRuntimeInjectedPrompt('codorq-wake: automated runtime check-in'), true)
  assert.equal(isRuntimeInjectedPrompt('codorq-compact: context at 82% — persist continuation state'), true)
  assert.equal(isRuntimeInjectedPrompt('codorq-clear: context at 57% and you are between tasks'), true)
  assert.equal(isRuntimeInjectedPrompt('wake:auto'), true)
  assert.equal(isRuntimeInjectedPrompt('  codorq-wake: leading whitespace still counts'), true)
  assert.equal(isRuntimeInjectedPrompt('c - kot dev, reviewer'), false)
  assert.equal(isRuntimeInjectedPrompt('why did codorq-wake: fire twice?'), false, 'a mention mid-sentence is operator prose')
})

test('a subagent turn is a different conversation and is not mirrored', () => {
  const sidechain = line({
    type: 'assistant',
    uuid: 'a-side',
    timestamp: '2026-09-03T10:18:00.000Z',
    isSidechain: true,
    message: { role: 'assistant', content: [{ type: 'text', text: 'subagent report' }] }
  })
  assert.deepEqual(extractConversationFromTranscript(sidechain), [])
})

test('a half-written trailing line does not lose the messages before it', () => {
  const transcript = `${operatorTurn}\n${assistantTurn}\n{"type":"assistant","message":{"content":[{"type":"te`
  assert.equal(extractConversationFromTranscript(transcript).length, 2)
})

test('re-reading a transcript yields the same ids, so ingestion can dedupe across resume', () => {
  const transcript = [operatorTurn, assistantTurn].join('\n')
  const first = extractConversationFromTranscript(transcript)
  const second = extractConversationFromTranscript(`${transcript}\n${toolOnlyAssistantTurn}`)
  assert.deepEqual(first.map((m) => m.sourceId), second.map((m) => m.sourceId))
})

test('retention enforces whichever of age and count is reached first', () => {
  const now = new Date('2026-09-03T12:00:00.000Z')
  const day = (offset: number) => new Date(now.getTime() - offset * 24 * 60 * 60 * 1000).toISOString()

  const byAge = applyConversationRetention(
    [{ occurredAt: day(1) }, { occurredAt: day(13) }, { occurredAt: day(15) }, { occurredAt: day(40) }],
    DEFAULT_CONVERSATION_RETENTION,
    now
  )
  assert.deepEqual(byAge.retained.map((m) => m.occurredAt), [day(13), day(1)], 'kept oldest-first within the window')
  assert.equal(byAge.purged.length, 2)

  const recent = Array.from({ length: 600 }, (_, index) => ({
    occurredAt: new Date(now.getTime() - index * 1000).toISOString()
  }))
  const byCount = applyConversationRetention(recent, DEFAULT_CONVERSATION_RETENTION, now)
  assert.equal(byCount.retained.length, 500)
  assert.equal(byCount.purged.length, 100)
  assert.equal(byCount.retained.at(-1)?.occurredAt, recent[0].occurredAt, 'the newest message is always kept')
})

// ---------------------------------------------------------------------------
// Codex rollouts (finding 0a47fab5: the workspace lead is Codex, so its transcript is the
// task's primary surface and was the one shape not being captured)
// ---------------------------------------------------------------------------

// Envelope shape as this repository already reads it in src/core/context-measurement.ts and its
// fixtures: a rollout line wraps a Responses-API item in a `response_item` payload. NOT yet
// validated against a live lead rollout - reading another session's transcript needs operator
// consent - so the item shapes below are the documented Responses item schema, not a capture.
const rolloutLine = (type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, payload, ...extra })

const codexRollout = [
  rolloutLine('session_meta', { id: 'rollout-lead-1' }),
  // Codex opens with harness-injected context wearing role "user".
  rolloutLine('response_item', {
    type: 'message',
    role: 'user',
    id: 'msg-env',
    content: [{ type: 'input_text', text: '<environment_context>\ncwd: /repo\n</environment_context>' }]
  }),
  rolloutLine('response_item', {
    type: 'message',
    role: 'user',
    id: 'msg-1',
    content: [{ type: 'input_text', text: 'Koliko vzorcev je v zbirki?' }]
  }, { timestamp: '2026-09-03T18:00:00.000Z' }),
  // Hidden reasoning is its own item type and carries a summary, not prose the operator saw.
  rolloutLine('response_item', {
    type: 'reasoning',
    id: 'rs-1',
    summary: [{ type: 'summary_text', text: 'The user wants a status check.' }]
  }),
  rolloutLine('response_item', {
    type: 'function_call',
    id: 'fc-1',
    name: 'shell',
    arguments: '{"command":["git","status"]}'
  }),
  rolloutLine('response_item', {
    type: 'function_call_output',
    call_id: 'fc-1',
    output: 'On branch main\nnothing to commit'
  }),
  rolloutLine('response_item', {
    type: 'message',
    role: 'assistant',
    id: 'msg-2',
    content: [{ type: 'output_text', text: 'V zbirki so trije vzorci.' }]
  }, { timestamp: '2026-09-03T18:00:07.000Z' }),
  // An automated wake is typed into the pane, so it arrives as a plain user turn.
  rolloutLine('response_item', {
    type: 'message',
    role: 'user',
    id: 'msg-3',
    content: [{ type: 'input_text', text: 'codorq-wake: automated runtime check-in' }]
  }),
  '{"type":"response_item","payload":{"type":"mess'
].join('\n')

test('a Codex rollout yields only the operator and assistant prose', () => {
  const messages = extractConversationFromCodexRollout(codexRollout)
  assert.deepEqual(messages.map((m) => [m.role, m.content]), [
    ['operator', 'Koliko vzorcev je v zbirki?'],
    ['agent', 'V zbirki so trije vzorci.']
  ])
})

test('a Codex rollout drops reasoning, tool calls, tool output, injected context and wakes', () => {
  const joined = extractConversationFromCodexRollout(codexRollout).map((m) => m.content).join('\n')
  for (const excluded of [
    'The user wants a status check.',
    'git',
    'nothing to commit',
    'environment_context',
    'codorq-wake'
  ]) {
    assert.ok(!joined.includes(excluded), `${excluded} must never be rendered as conversation`)
  }
})

test('Codex rollout messages carry the rollout session and stable item ids', () => {
  const messages = extractConversationFromCodexRollout(codexRollout)
  assert.deepEqual(messages.map((m) => m.sourceId), ['msg-1', 'msg-2'])
  assert.deepEqual([...new Set(messages.map((m) => m.sessionId))], ['rollout-lead-1'])
  assert.equal(messages[0].occurredAt, '2026-09-03T18:00:00.000Z')
})

test('re-reading a growing Codex rollout is idempotent for the entries already seen', () => {
  const first = extractConversationFromCodexRollout(codexRollout)
  const grown = `${codexRollout}\n${rolloutLine('response_item', {
    type: 'message',
    role: 'assistant',
    id: 'msg-4',
    content: [{ type: 'output_text', text: 'Konchano.' }]
  })}`
  const second = extractConversationFromCodexRollout(grown)
  assert.deepEqual(
    second.slice(0, first.length).map((m) => m.sourceId),
    first.map((m) => m.sourceId),
    'the ids of already-seen entries must not shift, or dedupe stores them twice'
  )
  assert.equal(second[second.length - 1].sourceId, 'msg-4')
})

test('a bare Codex item without an envelope is still read', () => {
  const bare = JSON.stringify({
    type: 'message',
    role: 'assistant',
    id: 'msg-bare',
    content: [{ type: 'output_text', text: 'older rollout shape' }]
  })
  assert.deepEqual(
    extractConversationFromCodexRollout(bare).map((m) => m.content),
    ['older rollout shape']
  )
})

test('the rollout summary reports counts and never message text (finding 0a47fab5)', () => {
  const stats = summarizeCodexRollout(codexRollout)

  // The two turns the extractor keeps, and every exclusion counted rather than silently dropped.
  assert.equal(stats.operatorMessages, 1)
  assert.equal(stats.agentMessages, 1)
  assert.equal(stats.skippedInjectedContext, 1, 'the environment_context turn')
  assert.equal(stats.skippedRuntimePrompts, 1, 'the codorq-wake turn')
  assert.equal(stats.sessionIdFound, true)
  assert.equal(stats.unparseableLines, 1, 'the truncated final line')

  // Item-type census is what localises a schema mismatch without anyone reading the transcript.
  assert.equal(stats.itemTypes.message, 4)
  assert.equal(stats.itemTypes.reasoning, 1)
  assert.equal(stats.itemTypes.function_call, 1)
  assert.equal(stats.itemTypes.function_call_output, 1)

  // Field-presence counters: these are the fields whose real names I could not verify.
  assert.equal(stats.withoutTimestamp, 0, 'both kept turns carry a timestamp in this fixture')
  assert.equal(stats.withoutItemId, 0, 'both kept turns carry an id in this fixture')

  // The point of the whole mode: no prose anywhere in the output.
  const serialized = JSON.stringify(stats)
  for (const phrase of ['Koliko vzorcev', 'trije vzorci', 'environment_context', 'codorq-wake', 'status check']) {
    assert.ok(!serialized.includes(phrase), `stats leaked content: ${phrase}`)
  }
})

test('the summary localises a missing timestamp field rather than hiding it', () => {
  // Stands in for the real risk: the extractor keeps the turn but orders it by capture time, and
  // the count is what tells the transcript owner that without showing them anything.
  const noTimestamps = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'rollout-x' } }),
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'hello' }] }
    })
  ].join('\n')

  const stats = summarizeCodexRollout(noTimestamps)
  assert.equal(stats.agentMessages, 1)
  assert.equal(stats.withoutTimestamp, 1, 'every kept turn lacked a timestamp - the signal to report')
  assert.equal(stats.withoutItemId, 0)
})

// Sanitized current Codex rollout envelope/block shapes, with all prose and paths replaced.
// event_msg mirrors are present too: only response_item is conversation provenance.
test('current rollout shape keeps both roles in order across seeded incremental resume and replay', async () => {
  const { createCodexRolloutReader } = await import('../src/core/conversation-log.js')
  const { createTestMemoryDb } = await import('./support/memory-db.js')
  const { recordConversationMessagesAsync, listConversationMessagesAsync } = await import('../src/core/conversation-store.js')
  const shapes = [
    { type: 'session_meta', payload: { id: 'sanitized-current-session' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'operator mirror' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Operator asks to inspect the screenshot. <image name="sanitized.png" path="/sanitized/image.png"></image>' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'system metadata' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'commentary', content: [{ type: 'output_text', text: 'Visible agent progress.' }] } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'runtime traffic' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Operator clarification.' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', channel: 'final', content: [{ type: 'output_text', text: 'Visible agent result.' }] } }
  ].map((entry, index) => JSON.stringify({ timestamp: `2026-10-11T06:00:${String(index).padStart(2, '0')}Z`, ...entry }))
  const positions: number[] = []
  let bytes = 0
  for (const item of shapes) { positions.push(bytes); bytes += Buffer.byteLength(item) + 1 }
  const reader = createCodexRolloutReader()
  const first = shapes.slice(0, 6).flatMap((item, index) => reader.push(item, positions[index]) || [])
  const resumed = createCodexRolloutReader('sanitized-current-session')
  const rest = shapes.slice(6).flatMap((item, index) => resumed.push(item, positions[index + 6]) || [])
  const all = [...first, ...rest]
  assert.deepEqual(all.map((message) => message.role), ['operator', 'agent', 'operator', 'agent'])
  assert.equal(new Set(all.map((message) => message.sourceId)).size, 4)
  assert.ok(all.every((message) => message.sessionId === 'sanitized-current-session'))
  const replay = createCodexRolloutReader()
  const replayed = shapes.flatMap((item, index) => replay.push(item, positions[index]) || [])
  assert.deepEqual(replayed, all, 'fallback source ids and timestamps stay stable on resume/replay')
  const db = await createTestMemoryDb()
  try {
    const deps = { getAdapter: () => db.getAdapter() }
    const input = { workspaceId: 'sanitized-current-ws', agentId: 'sanitized-lead', displayName: 'Sanitized lead', messages: all }
    const now = new Date().toISOString()
    db.getAdapter().requireSqlite().prepare("INSERT INTO workspaces (id, title, namespace, status, created_at, updated_at) VALUES (?, ?, 'work', 'active', ?, ?)").run(input.workspaceId, input.workspaceId, now, now)
    await recordConversationMessagesAsync(deps, input)
    await recordConversationMessagesAsync(deps, { ...input, messages: replayed })
    const page = await listConversationMessagesAsync(deps, { workspaceId: input.workspaceId, limit: 20 })
    assert.equal(page.messages.length, 4, 'capture replay does not duplicate either role')
    assert.deepEqual(page.messages.map((message) => message.role), ['operator', 'agent', 'operator', 'agent'])
    assert.deepEqual(page.messages.map((message) => message.occurredAt), all.map((message) => message.occurredAt))
  } finally { await db.close() }
})
