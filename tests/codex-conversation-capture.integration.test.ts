import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listConversationMessagesAsync } from '../src/core/conversation-store.js'
import { conversationAttachmentsForMessage, readConversationAttachment } from '../src/core/conversation-attachments.js'
import { SECRET, THREAD, WS, line, sandbox } from './support/codex-capture-sandbox.js'

// Task fa1eebf3 (audit d4e8cbf2 defect D1). The installed Codex notify is the only Codex hook and
// it never ran conversation capture, so no Codex message was ever stored and the Operator <-> Lead
// view stayed on the previous Claude lead. These run the real notify with only the thread id, as
// the Codex notifier invokes it: no pane, no CODORQ_* identity.

test('post-turn capture does not wait for unrelated global startup maintenance', async () => {
  const s = await sandbox({ blockedStartup: true })
  try {
    assert.equal(s.captureHook({ 'thread-id': THREAD, rollout_path: join(s.root, `codex/sessions/2026/10/06/rollout-2026-10-06-${THREAD}.jsonl`), cwd: s.root }).status, 0)
    const outcomes = s.receipts().filter(row => row.trigger === 'conversation_capture' && row.status !== 'started')
    assert.equal(outcomes.at(-1)?.reason, 'capture_stored', JSON.stringify(outcomes))
    assert.equal(existsSync(join(s.root, 'startup-entered')), false, 'capture never enters process-global startup maintenance')
    assert.equal(s.rows().length, 2, 'verified post-turn prose is fresh despite blocked global startup')
  } finally { await s.cleanup() }
})

test('an interrupted partial store is replayed without loss or duplicate turns', async () => {
  const s = await sandbox({ interruptAfterStore: true })
  try {
    const payload = { 'thread-id': THREAD, rollout_path: join(s.root, `codex/sessions/2026/10/06/rollout-2026-10-06-${THREAD}.jsonl`), cwd: s.root }
    assert.equal(s.captureHook(payload).status, 0)
    assert.equal(s.rows().length, 1, 'a child can commit a row without returning its counters')
    assert.equal(existsSync(join(s.root, 'data/conversation-capture')), false, 'cursor is not advanced past a partial store')
    const failed = s.receipts().filter(row => row.trigger === 'conversation_capture' && row.status !== 'started').at(-1)
    assert.equal(failed.reason, 'capture_child_failed')
    assert.equal(failed.progressKnown, false)
    assert.equal(failed.lastPhase, 'store')
    assert.equal(s.captureHook(payload).status, 0)
    assert.equal(s.rows().length, 2, 'retry deduplicates the committed row and stores the missing reply')
    assert.equal(s.captureHook(payload).status, 0)
    assert.equal(s.rows().length, 2, 'completed cursor and dedupe remain idempotent')
  } finally { await s.cleanup() }
})

test('installed Codex notify captures the lead turn once, prose only, redacted, visible in the operator-lead view', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.notify().status, 0)
    const stored = s.rows()
    assert.deepEqual(stored.map((row) => [row.agent_id, row.role]), [[s.agent.id, 'operator'], [s.agent.id, 'agent']],
      'only the operator prose and the lead answer are stored')
    const joined = stored.map((row) => row.content).join('\n')
    for (const excluded of ['environment_context', 'codorq-wake', 'mcp__codorq__task_update', 'tool result body', 'hidden thought']) {
      assert.ok(!joined.includes(excluded), `${excluded} must never be stored`)
    }
    assert.ok(!joined.includes(SECRET), 'the secret is redacted before storage')
    assert.ok(stored.every((row) => row.redaction_state === 'redacted'))

    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 2, 'a replayed notify does not duplicate turns')

    const page = await listConversationMessagesAsync({ getAdapter: () => s.db.getAdapter() }, { workspaceId: WS, audience: 'operator-lead' })
    assert.deepEqual(page.messages.map((m) => m.content), [stored[0].content, 'Capture fix is under way.'])
    assert.ok(page.messages.every((m) => m.leadAttribution === 'lead'))
    assert.ok(page.captureHealth.lastSuccessfulCaptureAt, 'the lead lineage now has a capture time')
  } finally {
    await s.cleanup()
  }
})

test('real notify captures native clipboard wrapper and inline image into owned durable storage', async () => {
  const s = await sandbox()
  try {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNn0AAAAASUVORK5CYII=', 'base64')
    // Exact native block shape verified metadata-only on the authorized current lead image turn.
    s.append(line({ type: 'response_item', timestamp: new Date().toISOString(), payload: { type: 'message', id: 'native-image', role: 'user', content: [
      { type: 'input_text', text: '<image name="native.png" path="/tmp/codex-clipboard-owned.png">' },
      { type: 'input_image', detail: 'original', image_url: `data:image/png;base64,${png.toString('base64')}` },
      { type: 'input_text', text: '</image>' },
      { type: 'input_text', text: 'Please explain the screenshot.' }
    ] } }))
    assert.equal(s.notify().status, 0)
    const deps = { getAdapter: () => s.db.getAdapter(), dataDir: join(s.root, 'data') }
    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, audience: 'operator-lead' })
    const captured = page.messages.find(message => message.sourceId === 'native-image')!
    assert.ok(captured)
    assert.ok(captured.content.endsWith('Please explain the screenshot.'))
    const [attachment] = await conversationAttachmentsForMessage(deps, { namespace: 'work', workspaceId: WS, messageId: captured.id })
    assert.equal(attachment.status, 'available')
    assert.deepEqual((await readConversationAttachment(deps, { id: attachment.id!, namespace: 'work', workspaceId: WS, messageId: captured.id }))?.bytes, png)
    s.dropCheckpoints()
    assert.equal(s.notify().status, 0)
    assert.deepEqual(await conversationAttachmentsForMessage(deps, { namespace: 'work', workspaceId: WS, messageId: captured.id }), [attachment])
  } finally { await s.cleanup() }
})

test('quota-free Claude hook captures image-only and mixed turns after lead change without losing Codex attachments', async () => {
  const s = await sandbox()
  try {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNn0AAAAASUVORK5CYII=', 'base64')
    const imageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }
    s.append(line({ type: 'response_item', timestamp: new Date().toISOString(), payload: { type: 'message', id: 'codex-before-change', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` }] } }))
    assert.equal(s.notify().status, 0)
    const deps = { getAdapter: () => s.db.getAdapter(), dataDir: join(s.root, 'data') }
    const old = (await listConversationMessagesAsync(deps, { workspaceId: WS, audience: 'operator-lead' })).messages.find(message => message.sourceId === 'codex-before-change')!
    const [oldImage] = await conversationAttachmentsForMessage(deps, { namespace: 'work', workspaceId: WS, messageId: old.id })
    const claude = await s.service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['lead'], sessionId: 'owned-claude-fixture' })
    await s.service.setWorkspaceLeadAsync({ workspaceId: WS, agentId: claude.id, actorAgentId: s.agent.id })
    const transcript = join(s.root, 'claude-fixture.jsonl')
    const user = (uuid: string, content: unknown, extra = {}) => line({ type: 'user', uuid, timestamp: new Date(Date.now() + 1000).toISOString(), sessionId: 'owned-claude-fixture', message: { role: 'user', content }, ...extra })
    writeFileSync(transcript, [
      user('claude-image-only', [imageBlock]),
      user('claude-mixed', [{ type: 'text', text: 'before' }, imageBlock, { type: 'text', text: 'between' }, imageBlock, { type: 'text', text: 'after' }]),
      user('claude-runtime', [{ type: 'text', text: 'codorq-wake: injected' }, imageBlock]),
      user('claude-tool', [{ type: 'tool_result', content: 'private tool result' }, imageBlock]),
      user('claude-sidechain', [imageBlock], { isSidechain: true }),
      user('claude-meta', [imageBlock], { isMeta: true }),
      line({ type: 'assistant', uuid: 'claude-reply', timestamp: new Date(Date.now() + 2000).toISOString(), message: { content: [{ type: 'text', text: 'Visible Claude reply.' }] } })
    ].join('\n') + '\n')
    assert.equal(s.familyCaptureHook('claude', claude.id, transcript).status, 0)
    const page = await listConversationMessagesAsync(deps, { workspaceId: WS, audience: 'operator-lead' })
    const claudeRows = page.messages.filter(message => message.agentId === claude.id)
    assert.deepEqual(claudeRows.map(message => message.sourceId), ['claude-image-only', 'claude-mixed', 'claude-reply'])
    assert.ok(claudeRows.every(message => message.leadAttribution === 'lead'))
    for (const [index, count] of [[0, 1], [1, 2]] as const) {
      const attachments = await conversationAttachmentsForMessage(deps, { namespace: 'work', workspaceId: WS, messageId: claudeRows[index].id })
      assert.equal(attachments.length, count)
      assert.ok(attachments.every(attachment => attachment.status === 'available'))
    }
    assert.ok(page.messages.some(message => message.id === old.id), 'historical Codex lead image stays in the default audience')
    assert.deepEqual(await conversationAttachmentsForMessage(deps, { namespace: 'work', workspaceId: WS, messageId: old.id }), [oldImage])
    assert.deepEqual((await readConversationAttachment(deps, { id: oldImage.id!, namespace: 'work', workspaceId: WS, messageId: old.id }))?.bytes, png)
    s.dropCheckpoints()
    assert.equal(s.familyCaptureHook('claude', claude.id, transcript).status, 0)
    assert.equal((await listConversationMessagesAsync(deps, { workspaceId: WS, agentId: claude.id })).messages.length, 3)
  } finally { await s.cleanup() }
})
