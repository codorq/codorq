import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listConversationMessagesAsync } from '../src/core/conversation-store.js'
import { antigravityTranscriptConversationId, createAntigravityStepReader, extractConversationFromAntigravityTranscript } from '../src/core/conversation-log.js'
import { LEAD_AUTOMATED_WAKE_PROMPT } from '../src/core/lead-continuity.js'
import { SECRET, WS, line, sandbox } from './support/codex-capture-sandbox.js'

// Task fddbdf1d. The native Antigravity hook forwarded the camelCase transcriptPath its client sends,
// while the capture hook read only transcript_path, so every Antigravity capture refused with
// transcript_missing. The installed client's transcript is also not Claude-shaped: one native step
// per line. These step shapes follow field names and types recorded from an owned agy 1.5.24 session.

const CONV = '0f3c9a51-7d2e-4b6a-9c41-2e8f6a1b5d07'
const base = Date.now() + 60_000
const at = (second: number) => new Date(base + second * 1000).toISOString()

const userInput = (index: number, text: string, extra: Record<string, unknown> = {}) => line({
  step_index: index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', created_at: at(index),
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time and workspace metadata\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nmodel settings change\n</USER_SETTINGS_CHANGE>`,
  ...extra
})
const system = (index: number) => line({ step_index: index, type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', created_at: at(index), content: 'system sdk notice' })
const toolCall = (index: number) => line({
  step_index: index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: at(index), model: 'fixture-model',
  thinking: 'hidden thought', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls', toolSummary: 'list' } }]
})
const toolOutput = (index: number) => line({ step_index: index, type: 'GENERIC', source: 'MODEL', status: 'DONE', created_at: at(index), content: 'tool output body' })
const reply = (index: number, text: string) => line({ step_index: index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: at(index), model: 'fixture-model', content: text })

test('the step reader keeps the typed request and planner prose, nothing else', () => {
  const rows = extractConversationFromAntigravityTranscript([
    userInput(0, `Please ship the capture fix. token=${SECRET}`), system(1), toolCall(2), toolOutput(3), reply(4, 'Capture fix is under way.'),
    userInput(5, 'implicit input', { source: 'USER_IMPLICIT' }),
    line({ step_index: 6, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: at(6), content: 'no request block' }),
    '{"step_index": 7, "type": "PLANNER_RESP'
  ].join('\n'), CONV)
  assert.deepEqual(rows.map(row => [row.sourceId, row.role, row.content, row.sessionId]), [
    [`${CONV}:0`, 'operator', `Please ship the capture fix. token=${SECRET}`, CONV],
    [`${CONV}:4`, 'agent', 'Capture fix is under way.', CONV]
  ])
  assert.equal(rows[0].occurredAt, at(0))
})

test('only the exact automatic lead wake in the same conversation hides a standalone no-change reply', () => {
  const read = (lines: string[], wake?: { pendingGenericWake: boolean; pendingGenericWakeSessionId: string }) => {
    const reader = createAntigravityStepReader(CONV, wake)
    const rows = lines.map((value, position) => reader.push(value, position)).filter(Boolean)
    return { contents: rows.map(row => row!.content), pending: reader.pendingGenericWake }
  }
  assert.deepEqual(read([userInput(0, LEAD_AUTOMATED_WAKE_PROMPT), system(1), toolCall(2), toolOutput(3), reply(4, 'Nothing new.')]).contents, [],
    'zero output: the wake and its no-change reply leave nothing, across system and tool steps')
  assert.deepEqual(read([userInput(0, LEAD_AUTOMATED_WAKE_PROMPT), reply(1, 'Routed the review to an idle reviewer.')]).contents,
    ['Routed the review to an idle reviewer.'], 'a substantive wake reply stays visible')
  assert.deepEqual(read([userInput(0, 'codorq-wake: check-in'), reply(1, 'Nothing new.')]).contents, ['Nothing new.'],
    'an ordinary check-in is not the automatic lead wake')
  assert.deepEqual(read([userInput(0, 'Anything new?'), reply(1, 'Nothing new.')]).contents, ['Anything new?', 'Nothing new.'])
  assert.deepEqual(read([userInput(0, LEAD_AUTOMATED_WAKE_PROMPT), reply(1, 'Nothing new.'), reply(2, 'Nothing new.')]).contents, ['Nothing new.'],
    'only the first reply after the wake is tied to it')

  const carried = read([userInput(0, LEAD_AUTOMATED_WAKE_PROMPT), system(1)])
  assert.equal(carried.pending, true, 'a wake whose reply is not yet written is carried to the checkpoint')
  assert.deepEqual(read([reply(2, 'Nothing new.')], { pendingGenericWake: true, pendingGenericWakeSessionId: CONV }).contents, [],
    'the resumed pass in the same conversation applies the carried wake')
  assert.deepEqual(read([reply(2, 'Nothing new.')], { pendingGenericWake: true, pendingGenericWakeSessionId: 'another-conversation' }).contents, ['Nothing new.'],
    'a carried wake from a different conversation never hides this one')
})

test('a transcript belongs only to the conversation named by its fixed native location', () => {
  const path = (conversation: string, file = 'transcript.jsonl') => `/srv/fixture/antigravity-cli/brain/${conversation}/.system_generated/logs/${file}`
  assert.equal(antigravityTranscriptConversationId(path(CONV)), CONV)
  assert.equal(antigravityTranscriptConversationId(path(CONV, 'transcript_full.jsonl')), undefined, 'the untruncated copy is not the source')
  assert.equal(antigravityTranscriptConversationId(`brain/${CONV}/.system_generated/logs/transcript.jsonl`), undefined, 'relative')
  assert.equal(antigravityTranscriptConversationId(`/x/brain/other/../${CONV}/.system_generated/logs/transcript.jsonl`), undefined, 'not normalized')
  assert.equal(antigravityTranscriptConversationId(`/x/brain/${CONV}/logs/transcript.jsonl`), undefined, 'other layout')
  assert.equal(antigravityTranscriptConversationId(path('bad id')), undefined)
})

test('native Antigravity hook payload is captured into the lead Conversation, replayed without duplicates, and refused when unbound', async () => {
  const s = await sandbox()
  try {
    const agy = await s.service.registerAgentInstance({ workspaceId: WS, family: 'antigravity', roles: ['lead'], sessionId: CONV })
    await s.service.setWorkspaceLeadAsync({ workspaceId: WS, agentId: agy.id, actorAgentId: s.agent.id })
    // Presence records the process-owned conversation identity; the native hook strips CODORQ_AGENT_ID.
    mkdirSync(join(s.root, 'state'), { recursive: true })
    writeFileSync(join(s.root, 'state', `antigravity-${CONV}.json`), JSON.stringify({ agentId: agy.id, workspaceId: WS }))
    const transcriptFor = (conversation: string) => {
      const dir = join(s.root, 'gemini/antigravity-cli/brain', conversation, '.system_generated/logs')
      mkdirSync(dir, { recursive: true })
      return join(dir, 'transcript.jsonl')
    }
    const transcript = transcriptFor(CONV)
    writeFileSync(transcript, [
      userInput(0, LEAD_AUTOMATED_WAKE_PROMPT), system(1), reply(2, 'Nothing new.'),
      userInput(3, `Please ship the capture fix. token=${SECRET}`), system(4), toolCall(5), toolOutput(6), reply(7, 'Capture fix is under way.')
    ].join('\n') + '\n')
    // The payload the native hook forwards after owner, project and workspace verification.
    const payload = (extra: Record<string, unknown> = {}) => ({ conversationId: CONV, sessionId: CONV, projectPath: s.root, cwd: s.root, invocationNum: 3, workspaceId: WS, transcriptPath: transcript, ...extra })
    const run = (body: Record<string, unknown>) => {
      assert.equal(s.nativeCaptureHook('antigravity', body, { CODORQ_SESSION_ID: CONV }).status, 0)
      return s.receipts().filter(row => row.trigger === 'conversation_capture' && row.status !== 'started').at(-1)
    }
    const deps = { getAdapter: () => s.db.getAdapter(), dataDir: join(s.root, 'data') }
    const agyRows = async () => (await listConversationMessagesAsync(deps, { workspaceId: WS, audience: 'operator-lead' })).messages.filter(message => message.agentId === agy.id)

    assert.equal(run(payload()).reason, 'capture_stored')
    const stored = s.rows().filter(row => row.agent_id === agy.id)
    assert.deepEqual(stored.map(row => [row.role, row.session_id]), [['operator', CONV], ['agent', CONV]])
    const joined = stored.map(row => row.content).join('\n')
    for (const excluded of ['codorq-wake', 'Nothing new', 'USER_REQUEST', 'workspace metadata', 'model settings change', 'system sdk notice', 'hidden thought', 'run_command', 'tool output body', SECRET]) {
      assert.ok(!joined.includes(excluded), `${excluded} must never be stored`)
    }
    assert.ok(joined.startsWith('Please ship the capture fix.'))
    const visible = await agyRows()
    assert.deepEqual(visible.map(message => [message.role, message.content]).at(-1), ['agent', 'Capture fix is under way.'])
    assert.ok(visible.length === 2 && visible.every(message => message.leadAttribution === 'lead'), 'the operator turn and lead reply are in the lead Conversation')

    assert.equal(run(payload()).reason, 'capture_stored')
    s.dropCheckpoints()
    assert.equal(run(payload()).reason, 'capture_stored')
    assert.equal((await agyRows()).length, 2, 'replay and a lost checkpoint deduplicate by conversation step')

    appendFileSync(transcript, [userInput(8, LEAD_AUTOMATED_WAKE_PROMPT), system(9)].join('\n') + '\n')
    assert.equal(run(payload()).reason, 'capture_stored')
    appendFileSync(transcript, reply(10, 'Nothing new.') + '\n')
    assert.equal(run(payload()).reason, 'capture_stored')
    assert.equal((await agyRows()).length, 2, 'a wake carried across the checkpoint still hides its no-change reply')
    appendFileSync(transcript, [userInput(11, 'Status?'), reply(12, 'Two reviews are queued.')].join('\n') + '\n')
    assert.equal(run(payload()).reason, 'capture_stored')
    assert.deepEqual((await agyRows()).map(message => message.content).slice(-2), ['Status?', 'Two reviews are queued.'])

    const before = s.rows().length
    const other = transcriptFor('7b1d2c3e-0000-4000-8000-000000000001')
    writeFileSync(other, userInput(0, 'foreign conversation') + '\n' + reply(1, 'foreign reply') + '\n')
    assert.equal(run(payload({ transcriptPath: other })).reason, 'capture_source_session_mismatch', 'another conversation\'s transcript is refused')
    assert.equal(run(payload({ transcriptPath: transcript.replace(/transcript\.jsonl$/, 'transcript_full.jsonl') })).reason, 'capture_source_session_mismatch')
    assert.equal(run(payload({ transcriptPath: 'relative/transcript.jsonl' })).reason, 'capture_source_session_mismatch')
    const { transcriptPath: _omit, ...withoutPath } = payload()
    assert.equal(run(withoutPath).reason, 'transcript_missing')
    assert.equal(run({ ...withoutPath, transcript_path: transcript }).reason, 'transcript_missing', 'the native contract key is camelCase')
    assert.equal(run(payload({ conversationId: undefined })).reason, 'conversation_missing')
    assert.equal(s.rows().length, before, 'refusals store nothing')

    const receipts = JSON.stringify(s.receipts())
    for (const leaked of [s.root, CONV, 'Please ship', 'foreign']) assert.ok(!receipts.includes(leaked), 'receipts carry no path, conversation id or prose')
  } finally { await s.cleanup() }
})
