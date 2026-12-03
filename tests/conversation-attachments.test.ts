import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestMemoryDb } from './support/memory-db.js'
import { extractConversationFromCodexRollout, extractConversationFromTranscript, type ConversationMessage } from '../src/core/conversation-log.js'
import { conversationContentParts, conversationDisplayContent } from '../src/core/conversation-image-references.js'
import { cleanupConversationAttachmentFiles, conversationAttachmentsForMessage, inspectConversationImage, MAX_CONVERSATION_IMAGE_BYTES, readConversationAttachment } from '../src/core/conversation-attachments.js'
import { deleteConversationAsync, listConversationMessagesAsync, pruneConversationMessagesAsync, recordConversationMessagesAsync } from '../src/core/conversation-store.js'
import { startWebServer } from '../src/web/server.js'
import { applyPendingMigrations, MIGRATIONS } from '../src/db/migrations.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNn0AAAAASUVORK5CYII=', 'base64')
const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`
const now = new Date().toISOString()
const image = (sourceId: string, overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({ sourceId, role: 'operator', occurredAt: now, content: '<image name="attachment"/>', imageReferences: [{ ordinal: 0, dataUrl }], ...overrides })
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cq388-images-test-'))
  const db = await createTestMemoryDb({ dataDir: root })
  for (const [id, namespace] of [['a', 'work'], ['b', 'work'], ['private', 'private']]) {
    db.raw().prepare('INSERT INTO workspaces (id,title,namespace,status,created_at,updated_at) VALUES (?,?,?,\'active\',?,?)').run(id, id, namespace, now, now)
  }
  const source = join(root, 'source'); mkdirSync(source)
  const deps = { getAdapter: () => db.getAdapter(), dataDir: root, namespace: 'work', attachmentSourceRoots: [{ root: source }] }
  const record = (messages: ConversationMessage[], agentId = 'lead', workspaceId = 'a') => recordConversationMessagesAsync(deps, { workspaceId, agentId, messages })
  const page = () => listConversationMessagesAsync(deps, { workspaceId: 'a', agentId: 'lead' })
  const views = (messageId: number, workspaceId = 'a', namespace = 'work') => conversationAttachmentsForMessage(deps, { namespace, workspaceId, messageId })
  const read = (id: string, messageId: number, workspaceId = 'a', namespace = 'work') => readConversationAttachment(deps, { id, namespace, workspaceId, messageId })
  return { root, db, source, deps, record, page, views, read, cleanup: async () => { await db.close(); rmSync(root, { recursive: true, force: true }) } }
}

test('typed Codex images preserve interleaved prose and image-only turns; XML prose grants no reference', () => {
  const line = (content: unknown) => JSON.stringify({ type: 'response_item', timestamp: now, payload: { type: 'message', id: 'm', role: 'user', content } })
  const [mixed] = extractConversationFromCodexRollout(line([{ type: 'input_text', text: 'before' }, { type: 'input_image', image_url: dataUrl }, { type: 'input_text', text: 'between' }, { type: 'input_image', image_url: 'https://example.invalid/image.png' }, { type: 'input_text', text: 'after' }]))
  assert.deepEqual(conversationContentParts(mixed.content).map(part => part.kind === 'text' ? part.text.trim() : part.ordinal), ['before', 0, 'between', 1, 'after'])
  assert.equal(mixed.imageReferences?.[0].dataUrl, dataUrl)
  assert.equal(mixed.imageReferences?.[1].sourcePath, undefined)
  assert.equal(extractConversationFromCodexRollout(line([{ type: 'input_image', image_url: dataUrl }])).length, 1)
  const [prose] = extractConversationFromCodexRollout(line([{ type: 'input_text', text: '<image path="/tmp/codex-clipboard-fake.png" name="file"/>' }]))
  assert.equal(prose.imageReferences, undefined)
  assert.equal(conversationDisplayContent(prose.content), '<image name="attachment"/>')
  assert.equal(extractConversationFromCodexRollout(line([{ type: 'input_text', text: 'codorq-wake: injected' }, { type: 'input_image', image_url: dataUrl }])).length, 0)
})

test('Claude structured image turns are captured but tool-result arrays stay excluded', () => {
  const line = (content: unknown) => JSON.stringify({ type: 'user', uuid: 'u', timestamp: now, message: { content } })
  const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }
  const [captured] = extractConversationFromTranscript(line([block, { type: 'text', text: 'explain this' }]))
  assert.equal(captured.imageReferences?.[0].dataUrl, dataUrl)
  assert.equal(conversationContentParts(captured.content)[0].kind, 'image')
  assert.equal(extractConversationFromTranscript(line([block])).length, 1, 'image-only Claude operator turn')
  assert.equal(extractConversationFromTranscript(line([{ type: 'tool_result', content: 'private' }, block])).length, 0)
  assert.equal(extractConversationFromTranscript(line([{ type: 'text', text: 'codorq-wake: injected' }, block])).length, 0)
  assert.equal(extractConversationFromTranscript(JSON.stringify({ type: 'user', isSidechain: true, message: { content: [block] } })).length, 0)
  assert.equal(extractConversationFromTranscript(JSON.stringify({ type: 'user', isMeta: true, message: { content: [block] } })).length, 0)
})

test('native opening/image/closing blocks produce one image ordinal and preserve following prose', () => {
  const [captured] = extractConversationFromCodexRollout(JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [
    { type: 'input_text', text: '<image name="quoted>name.png" path="/tmp/codex-clipboard-owned.png">' },
    { type: 'input_image', detail: 'original', image_url: dataUrl },
    { type: 'input_text', text: '</image>' },
    { type: 'input_text', text: 'Following prose.' }
  ] } }))
  const parts = conversationContentParts(captured.content)
  assert.equal(parts.filter(part => part.kind === 'image').length, 1)
  assert.equal(conversationDisplayContent(captured.content), '<image name="attachment"/>\n\nFollowing prose.')
  assert.equal(captured.imageReferences?.[0].dataUrl, dataUrl)
})

test('attachment migration upgrades an existing SQLite conversation store and is replay-idempotent', async () => {
  const s = await fixture()
  try {
    await s.record([{ sourceId: 'pre-upgrade', role: 'operator', content: 'retained prose', occurredAt: now }])
    s.db.raw().exec('DROP TABLE conversation_attachments')
    s.db.raw().prepare('DELETE FROM schema_migrations WHERE id = ?').run('20261011_conversation_attachments')
    const migration = MIGRATIONS.filter(item => item.id === '20261011_conversation_attachments')
    assert.equal((await applyPendingMigrations('sqlite', s.db.raw(), migration)).applied.length, 1)
    assert.equal((await applyPendingMigrations('sqlite', s.db.raw(), migration)).skipped.length, 1)
    assert.equal((await s.page()).messages[0].content, 'retained prose')
    await s.record([image('post-upgrade')])
    const row = (await s.page()).messages.find(message => message.sourceId === 'post-upgrade')!
    assert.equal((await s.views(row.id))[0].status, 'available')
  } finally { await s.cleanup() }
})

test('per-message cap preserves ordered unavailable overflow entries and rejects MIME mismatch', async () => {
  const s = await fixture()
  try {
    await s.record([image('capped', { content: Array(10).fill('<image name="attachment"/>').join('\n'), imageReferences: Array.from({ length: 10 }, (_, ordinal) => ({ ordinal, dataUrl })) })])
    const capped = (await s.page()).messages[0]
    const views = await s.views(capped.id)
    assert.equal(views.length, 8)
    assert.deepEqual(views.map(a => a.ordinal), [0, 1, 2, 3, 4, 5, 6, 7])
    assert.equal(conversationContentParts(conversationDisplayContent(capped.content)).filter(part => part.kind === 'image').length, 10)
    await s.record([image('mime', { imageReferences: [{ ordinal: 0, dataUrl: dataUrl.replace('image/png', 'image/jpeg') }] })])
    const bad = (await s.page()).messages.find(message => message.sourceId === 'mime')!
    assert.equal((await s.views(bad.id))[0].status, 'unavailable')
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
    assert.equal(inspectConversationImage(gif)?.mime, 'image/gif')
  } finally { await s.cleanup() }
})

test('scoped opaque attachments persist bytes once and survive replay without path disclosure', async () => {
  const s = await fixture()
  try {
    const content = 'before <image path="/private/fake.png" name="a"/> between <image name="b"/> after'
    const msg = image('many', { content, imageReferences: [{ ordinal: 0, dataUrl }, { ordinal: 1, dataUrl }] })
    assert.equal((await s.record([msg])).inserted, 1)
    const stored = (await s.page()).messages[0]
    assert.equal(stored.content, content, 'stored redacted source stays unchanged')
    const attachments = await s.views(stored.id)
    assert.deepEqual(attachments.map(a => [a.ordinal, a.status]), [[0, 'available'], [1, 'available']])
    assert.equal((await s.record([msg])).inserted, 0)
    assert.deepEqual(await s.views(stored.id), attachments)
    assert.deepEqual((await s.read(attachments[0].id!, stored.id))?.bytes, PNG)
    unlinkSync(join(s.root, 'conversation-attachments', attachments[0].id!))
    await s.record([msg])
    assert.deepEqual((await s.read(attachments[0].id!, stored.id))?.bytes, PNG, 'exact replay repairs a missing blob')
    assert.ok(!JSON.stringify(attachments).includes('/private/fake'))
    for (const [ws, ns, id] of [['b', 'work', stored.id], ['a', 'private', stored.id], ['a', 'work', stored.id + 1]] as const) {
      assert.equal(await s.read(attachments[0].id!, id, ws, ns), undefined)
    }
    await assert.rejects(s.record([image('cross')], 'lead', 'private'), /namespace/)
    assert.equal((s.db.raw().prepare('SELECT COUNT(*) AS n FROM conversation_messages WHERE workspace_id = ?').get('private') as { n: number }).n, 0)
    s.db.raw().prepare('UPDATE conversation_messages SET redaction_state = NULL WHERE id = ?').run(stored.id)
    assert.deepEqual(await s.views(stored.id), [])
    assert.equal(await s.read(attachments[0].id!, stored.id), undefined)
  } finally { await s.cleanup() }
})

test('only a trusted structured local reference copies a raster; missing refs can retry without duplicates', async () => {
  const s = await fixture()
  try {
    const path = join(s.source, 'photo.png')
    await s.record([image('plain', { content: `<image name="a" path="${path}"/>`, imageReferences: undefined })])
    writeFileSync(path, PNG)
    await s.record([image('plain', { content: `<image name="a" path="${path}"/>`, imageReferences: undefined })])
    const plain = (await s.page()).messages[0]
    assert.equal((await s.views(plain.id))[0].status, 'unavailable')
    const missing = image('retry', { imageReferences: [{ ordinal: 0, sourcePath: join(s.source, 'later.png') }] })
    await s.record([missing])
    const row = (await s.page()).messages.find(m => m.sourceId === 'retry')!
    assert.equal((await s.views(row.id))[0].status, 'unavailable')
    writeFileSync(join(s.source, 'later.png'), PNG)
    await s.record([missing])
    assert.equal((await s.views(row.id))[0].status, 'available')
    assert.equal((s.db.raw().prepare('SELECT COUNT(*) AS n FROM conversation_attachments WHERE message_id = ?').get(row.id) as { n: number }).n, 1)
  } finally { await s.cleanup() }
})

test('outside paths, parent traversal, source symlinks and unsupported rasters stay unavailable', async () => {
  const s = await fixture()
  try {
    const outside = join(s.root, 'outside.png'); writeFileSync(outside, PNG)
    symlinkSync(outside, join(s.source, 'link.png'))
    writeFileSync(join(s.source, 'svg.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(join(s.source, 'big.png'), Buffer.alloc(MAX_CONVERSATION_IMAGE_BYTES + 1))
    for (const [i, path] of [outside, `${s.source}/../outside.png`, join(s.source, 'link.png'), join(s.source, 'svg.png'), join(s.source, 'big.png')].entries()) await s.record([image(`bad-${i}`, { imageReferences: [{ ordinal: 0, sourcePath: path }] })])
    for (const row of (await s.page()).messages) assert.equal((await s.views(row.id))[0].status, 'unavailable')
    assert.deepEqual(readFileSync(outside), PNG)
    const bomb = Buffer.from(PNG); bomb.writeUInt32BE(40_000_001, 16)
    assert.equal(inspectConversationImage(bomb), undefined)
    assert.equal(inspectConversationImage(Buffer.concat([PNG, Buffer.from('trailer')])), undefined)
  } finally { await s.cleanup() }
})

test('symlinked source parents and FIFOs are rejected without following or blocking', async () => {
  const s = await fixture()
  try {
    const directory = join(s.root, 'outside-directory'); mkdirSync(directory)
    writeFileSync(join(directory, 'owned.png'), PNG)
    symlinkSync(directory, join(s.source, 'parent'))
    const fifo = join(s.source, 'pipe.png')
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0)
    await s.record([
      image('parent', { imageReferences: [{ ordinal: 0, sourcePath: join(s.source, 'parent', 'owned.png') }] }),
      image('fifo', { imageReferences: [{ ordinal: 0, sourcePath: fifo }] })
    ])
    for (const row of (await s.page()).messages) assert.equal((await s.views(row.id))[0].status, 'unavailable')
  } finally { await s.cleanup() }
})

test('blob tampering, missing blobs and storage symlinks cannot serve arbitrary bytes', async () => {
  const s = await fixture()
  try {
    await s.record([image('one')]); const row = (await s.page()).messages[0]; const id = (await s.views(row.id))[0].id!
    const blob = join(s.root, 'conversation-attachments', id)
    const altered = Buffer.from(PNG); altered[altered.length - 1] ^= 1; writeFileSync(blob, altered)
    assert.equal(await s.read(id, row.id), undefined)
    unlinkSync(blob); assert.equal(await s.read(id, row.id), undefined)
    const other = join(s.source, 'other.png'); writeFileSync(other, PNG); symlinkSync(other, blob)
    assert.equal(await s.read(id, row.id), undefined)
    assert.equal(await s.read('../other.png', row.id), undefined)
    unlinkSync(blob); rmSync(join(s.root, 'conversation-attachments'), { recursive: true }); symlinkSync(s.source, join(s.root, 'conversation-attachments'))
    assert.equal(await s.read(id, row.id), undefined)
    assert.deepEqual(readFileSync(other), PNG)
  } finally { await s.cleanup() }
})

test('retention and explicit deletion remove exact blobs and orphan cleanup preserves live files', async () => {
  const s = await fixture()
  try {
    await s.record([image('old', { occurredAt: '2020-01-01T00:00:00Z' }), image('new')])
    await s.record([image('other')], 'other')
    const all = s.db.raw().prepare('SELECT id FROM conversation_attachments').all() as { id: string }[]
    assert.equal((await pruneConversationMessagesAsync(s.deps, { workspaceId: 'a', agentId: 'lead', policy: { maxAgeDays: 7, maxPerAgent: 10 }, now: new Date(now) })).purged, 1)
    assert.equal(all.filter(a => existsSync(join(s.root, 'conversation-attachments', a.id))).length, 2)
    const orphan = join(s.root, 'conversation-attachments', randomUUID()); writeFileSync(orphan, PNG)
    assert.equal(await cleanupConversationAttachmentFiles(s.deps), 0)
    utimesSync(orphan, new Date(0), new Date(0))
    assert.equal(await cleanupConversationAttachmentFiles(s.deps), 1)
    assert.equal((await deleteConversationAsync(s.deps, { workspaceId: 'a', lineageKey: 'lead' })).deleted, 1)
    assert.equal((s.db.raw().prepare('SELECT COUNT(*) AS n FROM conversation_attachments').get() as { n: number }).n, 1)
    assert.equal(all.filter(a => existsSync(join(s.root, 'conversation-attachments', a.id))).length, 1)
  } finally { await s.cleanup() }
})

test('actual HTTP API sanitizes source metadata and enforces namespace/workspace/message scope', async () => {
  const s = await fixture()
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  const keys = ['CODORQ_DIR', 'CODORQ_LOGGING_DIR', 'CODORQ_EVENTS_DIR', 'CODORQ_NAMESPACE', 'CODORQ_SEMANTIC_ENABLED']
  const previous = keys.map(key => process.env[key])
  try {
    Object.assign(process.env, { CODORQ_DIR: s.root, CODORQ_LOGGING_DIR: join(s.root, 'logs'), CODORQ_EVENTS_DIR: join(s.root, 'events'), CODORQ_NAMESPACE: 'work', CODORQ_SEMANTIC_ENABLED: 'false' })
    await s.record([image('api', { content: 'before <image path="/private/source.png" name="secret"/> after' })])
    runtime = await startWebServer({ db: s.db, host: '127.0.0.1', port: 0, startIdleWakeTimer: false })
    const base = `http://${runtime.host}:${runtime.port}`
    const response = await fetch(`${base}/api/conversation?workspaceId=a&namespace=work`)
    assert.equal(response.status, 200)
    const page = await response.json() as { messages: { id: number; content: string; attachments: { url: string }[] }[] }
    assert.equal(page.messages[0].content, 'before <image name="attachment"/> after')
    const url = page.messages[0].attachments[0].url
    const binary = await fetch(`${base}${url}`)
    assert.equal(binary.status, 200); assert.equal(binary.headers.get('content-type'), 'image/png')
    assert.equal(binary.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(binary.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(Buffer.from(await binary.arrayBuffer()), PNG)
    for (const suffix of [url.replace('workspaceId=a', 'workspaceId=b'), url.replace('namespace=work', 'namespace=private'), url.replace(`messageId=${page.messages[0].id}`, 'messageId=999999'), '/api/conversation/attachments/not-an-id?workspaceId=a&messageId=1&namespace=work', '/api/conversation?workspaceId=private&namespace=work']) {
      const refused = await fetch(`${base}${suffix}`); assert.equal(refused.status, 404)
      assert.ok(!(await refused.text()).includes('/private/source'))
    }
  } finally {
    await runtime?.close(); await s.cleanup()
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
  }
})


test('native structured capture preserves literal image code and binds the genuine raster to its raw source ordinal', async () => {
  const s = await fixture()
  try {
    const blocks = [
      { type: 'input_text', text: 'Example: `<image name="inline.png"/>`\n\n```xml\n<image name="fenced.png"/>\n```' },
      { type: 'input_image', image_url: dataUrl },
      { type: 'input_text', text: 'After the real image.' }
    ]
    const [captured] = extractConversationFromCodexRollout(JSON.stringify({ type: 'response_item', timestamp: now, payload: { type: 'message', id: 'literal-code-images', role: 'user', content: blocks } }))
    assert.deepEqual(captured.imageReferences?.map(reference => reference.ordinal), [2])
    assert.deepEqual(conversationContentParts(captured.content).filter(part => part.kind === 'image').map(part => part.sourceOrdinal), [2])
    await s.record([captured])
    const [stored] = (await s.page()).messages
    const views = await s.views(stored.id)
    assert.deepEqual(views.map(attachment => [attachment.ordinal, attachment.status]), [[2, 'available']])
    assert.deepEqual(await s.read(views[0].id!, stored.id), { bytes: PNG, mime: 'image/png' })
    assert.match(conversationDisplayContent(stored.content), /`<image name="inline.png"\/>`/)
    assert.match(conversationDisplayContent(stored.content), /```xml\n<image name="fenced.png"\/>\n```/)
  } finally { await s.cleanup() }
})


test('unfinished code fences keep image-shaped text literal without crashing structured capture', () => {
  const [captured] = extractConversationFromCodexRollout(JSON.stringify({ type: 'response_item', timestamp: now, payload: { type: 'message', role: 'user', content: [
    { type: 'input_text', text: '```xml\n<image name="example.png"/>' }, { type: 'input_image', image_url: dataUrl }
  ] } }))
  assert.equal(captured.imageReferences, undefined)
  assert.equal(conversationContentParts(captured.content).filter(part => part.kind === 'image').length, 0)
  assert.match(conversationDisplayContent(captured.content), /<image name="example.png"\/>/)
})
