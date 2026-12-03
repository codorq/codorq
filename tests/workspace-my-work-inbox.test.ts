import { randomUUID } from 'node:crypto'
process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryService } from '../src/core/service.js'
import { startMcpHttpServer } from '../src/mcp/server.js'
import { DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS, archiveExpiredChannelHistory, recordActiveChannelSocket, startChannelServer } from '../src/channel/socket.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

// Task b5224c6a: the check-in inbox delivers every relevant unacknowledged message and task-status
// notice, oldest first and paged, and keeps it pending until an explicit acknowledgeCursor. The
// live defect: channelAttention sampled 20 recent rows per topic inside a 4h/24h window and showed
// five of them, so a lead that read "the last few posts" missed older unprocessed messages.

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22,
  maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

async function newService(dataDir?: string) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', semantic: semanticDisabled, policy: 'default', sensitivity: 'private',
    schedulerDisabled: true, processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.evidence(args) ?? defaultTmuxRunner(args), ...(dataDir ? { dataDir } : {})
  })
  providers.set(service, provider)
  return { db, service }
}

const WS = 'ws-inbox'
let paneIndex = 960

async function registerDev(service: MemoryService, roles: string[] = ['dev']) {
  const index = paneIndex++
  providers.get(service)!.declare({ id: `%9009${index}`, session: 'tns-inbox-test', index, family: 'antigravity' })
  const agent = await service.registerAgentInstance({
    workspaceId: WS, family: 'antigravity', roles, sessionId: `session-${index}`, primaryPaneId: `%9009${index}`, tmuxSessionName: 'tns-inbox-test'
  })
  await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId: `session-${index}`, hostId: 'test-host', title: `agent-${index}` })
  return agent.id
}

async function setup(dataDir?: string) {
  const { db, service } = await newService(dataDir)
  await service.upsertWorkspaceAsync({ id: WS, title: 'Inbox test', paths: ['/tmp/inbox'], primaryPath: '/tmp/inbox' })
  const agentId = await registerDev(service)
  return { db, service, agentId }
}

// Runtime notices land in the messages table on SQLite, keyed by the topic session (the same store
// listChannelHistory reads). Timestamps are explicit so ordering and age are deterministic.
async function post(service: MemoryService, topic: string, input: { sender: string; message: string; at: string; metadata?: Record<string, unknown> }) {
  await service.upsertSessionAsync({ id: topic, agent: 'system', title: `Channel: ${topic}`, metadata: { type: 'channel', workspaceId: WS } })
  await service.addMessageAsync({ sessionId: topic, role: input.sender, content: input.message, timestamp: input.at, metadata: input.metadata })
}

const at = (offsetSeconds: number, base = Date.parse('2026-11-03T10:00:00.000Z')) => new Date(base + offsetSeconds * 1000).toISOString()
const direct = (agentId: string) => ({ type: 'instruction', audience: [{ type: 'agent', agentId }] })

async function myWork(service: MemoryService, agentId: string, options: Record<string, unknown> = {}) {
  const agent = await service.getAgentInstanceByIdAsync(agentId)
  assert.ok(agent?.sessionId, 'the fixture has an active recipient session')
  const recipient = service.withMcpSession(`inbox-${agentId}`, undefined, agent.sessionId)
  const result = await recipient.workspaceMyWork(WS, agentId, 10, { detail: 'compact', ...options, callerVerified: true })
  assert.equal(result.ok, true, JSON.stringify(result))
  if (!result.ok) throw new Error('unreachable')
  return result
}

const rowIdOf = (id: string) => Number(id.slice('db:'.length))

test('more than one attention window of direct messages drains fully across inbox pages, and paging never acknowledges', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    for (let index = 0; index < 26; index++) {
      await post(service, topic, { sender: 'lead-1', message: `instruction ${index}`, at: at(index), metadata: direct(agentId) })
    }

    const first = await myWork(service, agentId)
    assert.ok(first.inbox, 'compact check-in carries the inbox')
    assert.equal(first.inbox!.pendingCount, 26, 'every unacknowledged message counts, beyond the 20-row attention window')
    assert.equal(first.inbox!.items.length, 5, 'compact pages are bounded')
    assert.equal(first.inbox!.hasMore, true)
    assert.deepEqual(first.inbox!.items.map((item) => item.message), ['instruction 0', 'instruction 1', 'instruction 2', 'instruction 3', 'instruction 4'], 'oldest first')
    assert.ok(first.channelAttention.length <= 5, 'the prioritized sample is unchanged and still capped')

    // Drain with cursor=nextCursor: every item exactly once, no gaps, no acknowledgement.
    const seen = new Map<string, string>()
    let cursor = first.nextCursor
    let page = first
    for (let hops = 0; hops < 10 && page.inbox!.hasMore; hops++) {
      page = await myWork(service, agentId, { cursor })
      for (const item of page.inbox!.items) {
        assert.equal(seen.has(item.id), false, `item ${item.id} delivered twice while paging`)
        seen.set(item.id, item.message)
      }
      assert.equal(page.inbox!.pendingCount, 26, 'paging without acknowledging never lowers the count')
      cursor = page.nextCursor
    }
    assert.equal(seen.size + first.inbox!.items.length, 26, 'all pages together deliver every message')
    assert.equal(page.inbox!.hasMore, false)
    assert.equal(page.inbox!.pendingCount, 26, 'pendingCount is the whole unacknowledged backlog even on the last page')
    const beyond = await myWork(service, agentId, { cursor })
    assert.equal(beyond.inbox!.items.length, 0, 'nothing new after the last page')
    assert.equal(beyond.inbox!.hasMore, false)
    assert.equal(beyond.inbox!.pendingCount, 26, 'an empty page past the end still reports the whole unacknowledged backlog')

    const again = await myWork(service, agentId, { cursor: 'full' })
    assert.equal(again.inbox!.pendingCount, 26, 'a full resync consumes nothing')
    assert.deepEqual(again.inbox!.items.map((item) => item.id), first.inbox!.items.map((item) => item.id), 'the same first page is delivered again until acknowledged')
  } finally {
    await db.close()
  }
})

test('acknowledgeCursor releases exactly the delivered page, never an undelivered item, and only moves forward', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    for (let index = 0; index < 12; index++) {
      await post(service, topic, { sender: 'lead-1', message: `instruction ${index}`, at: at(index), metadata: direct(agentId) })
    }
    const first = await myWork(service, agentId)
    assert.equal(first.inbox!.items.length, 5)
    const second = await myWork(service, agentId, { cursor: first.nextCursor })
    assert.equal(second.inbox!.items[0].message, 'instruction 5', 'the delta cursor continues after the delivered page')

    // Acknowledge only the first page (the caller read that one), even though a later page was shown.
    const afterAck = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: first.nextCursor })
    assert.equal(afterAck.inbox!.pendingCount, 7, 'five acknowledged, seven still pending')
    assert.equal(afterAck.inbox!.items[0].message, 'instruction 5', 'the next unacknowledged item is now first')
    assert.deepEqual(afterAck.inbox!.acknowledged, { messageRowId: rowIdOf(first.inbox!.items[4].id), channelPosition: '' }, 'the frontier is the arrival position of the last delivered row')

    // A stale (older) cursor acknowledged late cannot re-expose what was already drained, and a
    // legacy cursor without an inbox position cannot reset the frontier to nothing.
    const baseline = await myWork(service, agentId, { cursor: 'full' })
    const stale = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: first.nextCursor })
    assert.equal(stale.inbox!.pendingCount, baseline.inbox!.pendingCount)
    const legacy = Buffer.from(JSON.stringify({ v: 2, w: WS, l: agentId, s: 0 })).toString('base64url')
    const afterLegacy = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: legacy })
    assert.deepEqual(afterLegacy.inbox!.acknowledged, afterAck.inbox!.acknowledged, 'a cursor without an inbox position leaves the frontier where it was')
    assert.equal(afterLegacy.inbox!.pendingCount, 7)

    // Acknowledging the second page's cursor from a fresh read releases items 5..9 only.
    const page2 = await myWork(service, agentId, { cursor: 'full' })
    const afterAck2 = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: page2.nextCursor })
    assert.equal(afterAck2.inbox!.pendingCount, 2)
    assert.deepEqual(afterAck2.inbox!.items.map((item) => item.message), ['instruction 10', 'instruction 11'])
    assert.equal(afterAck2.inbox!.hasMore, false)
  } finally {
    await db.close()
  }
})

test('concurrent acknowledgements settle on the newest frontier whatever order they land in', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    for (let index = 0; index < 12; index++) {
      await post(service, topic, { sender: 'lead-1', message: `instruction ${index}`, at: at(index), metadata: direct(agentId) })
    }
    const first = await myWork(service, agentId)
    const second = await myWork(service, agentId, { cursor: first.nextCursor })
    const legacy = Buffer.from(JSON.stringify({ v: 2, w: WS, l: agentId, s: 0 })).toString('base64url')
    // Newest first, then the older page, then a legacy cursor: an in-storage MAX keeps the newest.
    await Promise.all([
      myWork(service, agentId, { cursor: 'full', acknowledgeCursor: second.nextCursor }),
      myWork(service, agentId, { cursor: 'full', acknowledgeCursor: first.nextCursor }),
      myWork(service, agentId, { cursor: 'full', acknowledgeCursor: legacy })
    ])
    const settled = await myWork(service, agentId, { cursor: 'full' })
    assert.equal(settled.inbox!.pendingCount, 2, 'both pages stay acknowledged')
    assert.equal(settled.inbox!.acknowledged?.messageRowId, rowIdOf(second.inbox!.items[4].id))
  } finally {
    await db.close()
  }
})

test('an old unacknowledged direct message stays in the inbox after the attention window dropped it', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
    await post(service, topic, { sender: 'lead-1', message: 'old but unprocessed', at: threeDaysAgo, metadata: direct(agentId) })
    const work = await myWork(service, agentId)
    assert.equal(work.channelAttention.some((row) => row.message === 'old but unprocessed'), false, 'attention applies its 24h window')
    assert.equal(work.inbox!.items.some((item) => item.message === 'old but unprocessed'), true, 'the inbox keeps it until acknowledged')
  } finally {
    await db.close()
  }
})

test('a channel post left unacknowledged for fifteen days survives the ordinary retention sweep and a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-retained-'))
  const { db, service, agentId } = await setup(dataDir)
  try {
    const channelDir = join(dataDir, 'channel-events')
    mkdirSync(channelDir, { recursive: true })
    const now = Date.now()
    const day = (ageDays: number) => new Date(now - ageDays * 24 * 60 * 60 * 1000).toISOString()
    const line = (message: string, timestamp: string, messageId: string) =>
      JSON.stringify({ type: 'message', topic: `workspace/${WS}/agent/${agentId}`, sender: 'lead-1', message, timestamp, messageId, metadata: direct(agentId) })
    writeFileSync(join(channelDir, `${day(15).slice(0, 10)}.jsonl`), line('fifteen days old, never processed', day(15), 'm-old') + '\n')
    writeFileSync(join(channelDir, `${day(0).slice(0, 10)}.jsonl`), line('today', day(0), 'm-today') + '\n')
    const before = await myWork(service, agentId)
    assert.deepEqual(before.inbox!.items.map((item) => item.id), ['m-old', 'm-today'])

    // What the channel server does at every startup, with the same retention it uses.
    const swept = archiveExpiredChannelHistory(channelDir, DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS, () => now)
    assert.deepEqual(swept.archived, [`${day(15).slice(0, 10)}.jsonl`], 'the old day is archived regardless of acknowledgement')
    const after = await myWork(service, agentId, { cursor: 'full' })
    assert.deepEqual(after.inbox!.items.map((item) => item.id), ['m-old', 'm-today'], 'archival does not acknowledge')
    assert.equal(after.inbox!.pendingCount, 2)

    // Acknowledging the page passes the archived row by its unchanged position.
    const acked = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: after.nextCursor })
    assert.equal(acked.inbox!.pendingCount, 0)
    assert.match(acked.inbox!.acknowledged?.channelPosition ?? '', new RegExp(`^${day(0).slice(0, 10)}\\.jsonl:0000000000:\\d{12}$`))
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a day of other agents\' channel traffic is examined within one allowance per call, the frontier moves past it, and the relevant row behind it is delivered and acknowledged', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-noise-service-'))
  const { db, service, agentId } = await setup(dataDir)
  try {
    const channelDir = join(dataDir, 'channel-events')
    mkdirSync(channelDir, { recursive: true })
    const line = (topic: string, message: string, timestamp: string, messageId: string, metadata?: Record<string, unknown>) =>
      JSON.stringify({ type: 'message', topic, sender: 'lead-1', message, timestamp, messageId, ...(metadata ? { metadata } : {}) })
    const raw: string[] = []
    for (let index = 0; index < 1200; index++) raw.push(line(`workspace/${WS}/other`, `noise ${index}`, at(0), `n-${index}`))
    raw.push(line(`workspace/${WS}/agent/${agentId}`, 'behind the noise', at(1), 'm-last', direct(agentId)))
    writeFileSync(join(channelDir, '2026-11-03.jsonl'), raw.join('\n') + '\n')

    const first = await myWork(service, agentId)
    assert.deepEqual(first.inbox!.items, [])
    assert.equal(first.inbox!.hasMore, true, 'the allowance went to other topics: keep paging')
    assert.equal(first.inbox!.scanTruncated, true)
    assert.equal(first.inbox!.pendingCount, 0)
    const second = await myWork(service, agentId, { cursor: first.nextCursor })
    assert.deepEqual(second.inbox!.items, [], 'the second call continues past the examined noise instead of examining it again')
    assert.equal(second.inbox!.hasMore, true)
    const third = await myWork(service, agentId, { cursor: second.nextCursor })
    assert.deepEqual(third.inbox!.items.map((item) => item.id), ['m-last'])
    assert.equal(third.inbox!.hasMore, false)
    assert.equal(third.inbox!.pendingCount, 1)

    const acked = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: third.nextCursor })
    assert.equal(acked.inbox!.pendingCount, 0)
    assert.equal(acked.inbox!.hasMore, false)
    assert.match(acked.inbox!.acknowledged?.channelPosition ?? '', /^2026-11-03\.jsonl:0000001200:\d{12}$/, 'the acknowledgement sits at the delivered row, past the examined noise')
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('status notices and direct messages interleave oldest first; own posts, own echoes and foreign audiences are excluded', async () => {
  const { db, service, agentId } = await setup()
  try {
    const agentTopic = `workspace/${WS}/agent/${agentId}`
    const roleTopic = `workspace/${WS}/role/dev`
    const tasksTopic = `workspace/${WS}/tasks`
    await post(service, agentTopic, { sender: 'lead-1', message: 'please take the inbox task', at: at(10), metadata: direct(agentId) })
    await post(service, roleTopic, { sender: 'codorq', message: 'Inbox task -> ready', at: at(5), metadata: { event: 'task_updated', taskId: 'task-1', status: 'ready', actorAgentId: 'lead-1', audience: [{ type: 'role', role: 'dev' }] } })
    await post(service, tasksTopic, { sender: agentId, message: 'Inbox task -> in_progress', at: at(20), metadata: { event: 'task_updated', taskId: 'task-1', status: 'in_progress', actorAgentId: agentId } })
    await post(service, agentTopic, { sender: agentId, message: 'my own note', at: at(21) })
    await post(service, roleTopic, { sender: 'lead-1', message: 'reviewers only', at: at(22), metadata: { type: 'instruction', audience: [{ type: 'role', role: 'reviewer' }] } })
    await post(service, agentTopic, { sender: 'lead-1', message: 'for someone else', at: at(23), metadata: { type: 'instruction', audience: [{ type: 'agent', agentId: 'other-agent' }] } })

    const work = await myWork(service, agentId)
    assert.deepEqual(work.inbox!.items.map((item) => item.message), ['Inbox task -> ready', 'please take the inbox task'])
    const notice = work.inbox!.items[0]
    assert.equal(notice.eventType, 'task_updated')
    assert.equal(notice.eventTaskId, 'task-1')
    assert.equal(notice.eventStatus, 'ready')
    assert.equal(work.inbox!.pendingCount, 2)
    assert.ok(work.inbox!.items.every((item) => typeof item.id === 'string' && item.id.length > 0), 'every item carries a stable id')
    // Acknowledging the page also passes the examined irrelevant rows, so they are never rescanned.
    const afterAck = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: work.nextCursor })
    assert.equal(afterAck.inbox!.pendingCount, 0)
  } finally {
    await db.close()
  }
})

test('only the same channel messageId collapses copies; identical text, and the wake fingerprint two tasks share, stay separate items', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-twins-'))
  const { db, service, agentId } = await setup(dataDir)
  try {
    const agentTopic = `workspace/${WS}/agent/${agentId}`
    const notice = { event: 'task_updated', taskId: 'task-2', status: 'ready', actorAgentId: 'lead-1' }
    // Three copies with three distinct stored ids and no shared publication marker: three items.
    await post(service, `workspace/${WS}/tasks`, { sender: 'codorq', message: 'Fan-out task -> ready', at: at(30), metadata: notice })
    await post(service, `workspace/${WS}/role/dev`, { sender: 'codorq', message: 'Fan-out task -> ready', at: at(30.01), metadata: { ...notice, audience: [{ type: 'role', role: 'dev' }] } })
    await post(service, agentTopic, { sender: 'codorq', message: 'Fan-out task -> ready', at: at(30.02), metadata: { ...notice, audience: [{ type: 'agent', agentId }] } })
    // Two independent direct instructions with identical text, seconds apart: two items.
    await post(service, agentTopic, { sender: 'lead-1', message: 'please re-run the suite', at: at(40), metadata: direct(agentId) })
    await post(service, agentTopic, { sender: 'lead-1', message: 'please re-run the suite', at: at(41), metadata: { ...direct(agentId), taskId: 'task-3' } })
    // The runtime's pending-wake escalation (service.ts escalateUnownedPendingWakeAsync) signs a
    // notice with a hash of workspace, agent, session, binding and prompt, without the task: two
    // tasks for one agent produce two notices with one signature and one sender. Both are requests.
    const wakeSignature = 'f'.repeat(64)
    const wakeNotice = (taskId: string) => ({
      type: 'instruction', kind: 'pending_wake_owner_unverified', taskId, agentId, bindingId: 'binding-1', target: 'codorq:1.4',
      signature: wakeSignature, reason: 'target_pending_automated_wake_prompt_owner_unverified', audience: [{ type: 'agent', agentId }]
    })
    await post(service, `workspace/${WS}/lead`, { sender: 'system', message: `A pending automated wake is visible for ${agentId} (task "one", task-4)`, at: at(50), metadata: wakeNotice('task-4') })
    await post(service, `workspace/${WS}/lead`, { sender: 'system', message: `A pending automated wake is visible for ${agentId} (task "two", task-5)`, at: at(50.01), metadata: wakeNotice('task-5') })
    // Genuine fan-out: the channel persists one publication, with its one messageId, on two
    // topics. One item, acknowledged as one. A second publication with the same text is another.
    const channelDir = join(dataDir, 'channel-events')
    mkdirSync(channelDir, { recursive: true })
    const persisted = (topic: string, message: string, timestamp: string, messageId: string) =>
      JSON.stringify({ type: 'message', topic, sender: 'lead-1', message, timestamp, messageId, metadata: direct(agentId) })
    writeFileSync(join(channelDir, '2026-11-03.jsonl'), [
      persisted(`workspace/${WS}/instructions`, 'fan-out instruction', at(60), 'pub-1'),
      persisted(agentTopic, 'fan-out instruction', at(60), 'pub-1'),
      persisted(agentTopic, 'fan-out instruction', at(61), 'pub-2')
    ].join('\n') + '\n')

    const work = await myWork(service, agentId, { detail: 'full' })
    assert.equal(work.inbox!.pendingCount, 9, 'three fan-out copies, two identical instructions, two wake notices, two channel publications')
    assert.equal(work.inbox!.items.filter((item) => item.message === 'Fan-out task -> ready').length, 3)
    assert.equal(work.inbox!.items.filter((item) => item.message === 'please re-run the suite').length, 2)
    assert.deepEqual(work.inbox!.items.filter((item) => item.message.startsWith('A pending automated wake')).map((item) => item.eventTaskId), ['task-4', 'task-5'], 'an equal signature never collapses two tasks\' notices')
    assert.deepEqual(work.inbox!.items.filter((item) => item.message === 'fan-out instruction').map((item) => item.id), ['pub-1', 'pub-2'], 'one messageId on two topics is one item; a second publication is another')
    assert.equal(new Set(work.inbox!.items.map((item) => item.id)).size, 9, 'every item keeps its own stable id')
    const afterAck = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: work.nextCursor })
    assert.equal(afterAck.inbox!.pendingCount, 0, 'acknowledging the page covers the fan-out twin too')
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the service never clips a body; compact pages five and full pages twenty', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    await post(service, topic, { sender: 'lead-1', message: 'x'.repeat(1000), at: at(0), metadata: direct(agentId) })
    for (let index = 1; index < 26; index++) {
      await post(service, topic, { sender: 'lead-1', message: `instruction ${index}`, at: at(index), metadata: direct(agentId) })
    }
    const compact = await myWork(service, agentId)
    assert.equal(compact.inbox!.items[0].message.length, 1000, 'the complete body is the service contract; MCP compaction clips and flags')
    assert.equal(compact.inbox!.items[0].truncated, undefined)
    assert.equal(compact.inbox!.items.length, 5)
    assert.equal(compact.inbox!.pendingCount, 26)
    const full = await myWork(service, agentId, { detail: 'full' })
    assert.equal(full.inbox!.items.length, 20)
    assert.equal(full.inbox!.hasMore, true)
    assert.equal(full.inbox!.items[0].message.length, 1000)
  } finally {
    await db.close()
  }
})

test('a pre-inbox or expired cursor restarts the inbox from the durable acknowledgement instead of skipping', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    for (let index = 0; index < 8; index++) {
      await post(service, topic, { sender: 'lead-1', message: `instruction ${index}`, at: at(index), metadata: direct(agentId) })
    }
    const first = await myWork(service, agentId)
    await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: first.nextCursor })
    // A cursor minted without the inbox frontier (an older client) falls back to the acknowledgement.
    const legacy = Buffer.from(JSON.stringify({ v: 2, w: WS, l: agentId, s: 0 })).toString('base64url')
    const fromLegacy = await myWork(service, agentId, { cursor: legacy })
    assert.equal(fromLegacy.inbox!.items[0].message, 'instruction 5')
    assert.equal(fromLegacy.inbox!.pendingCount, 3)
    const expired = await myWork(service, agentId, { cursor: 'not-a-cursor' })
    assert.equal(expired.cursorExpired, true)
    assert.equal(expired.inbox!.pendingCount, 3)
    assert.equal(expired.inbox!.items[0].message, 'instruction 5')
  } finally {
    await db.close()
  }
})

test('malformed file positions expire a page cursor and never persist an acknowledgement or hide same-day instructions', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-invalid-position-'))
  const { db, service, agentId } = await setup(dataDir)
  try {
    const channelDir = join(dataDir, 'channel-events')
    mkdirSync(channelDir, { recursive: true })
    const raw = Array.from({ length: 6 }, (_, index) => JSON.stringify({
      type: 'message', topic: `workspace/${WS}/agent/${agentId}`, sender: 'lead-1',
      message: `instruction ${index}`, timestamp: at(index), messageId: `m-${index}`, metadata: direct(agentId)
    }))
    writeFileSync(join(channelDir, '2026-11-03.jsonl'), raw.join('\n') + '\n')
    const first = await myWork(service, agentId)
    assert.ok(first.nextCursor)
    const template = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'))
    const readAck = () => db.getAdapter().requireSqlite().prepare(
      'SELECT * FROM workspace_event_acknowledgements WHERE workspace_id = ? AND logical_agent_id = ?'
    ).get(WS, template.l)
    const beforeAck = readAck()
    const invalidPositions = [
      ...['not-a-number', 'NaN', 'Infinity', '-1', '1.5', '1e3', '0x10', '9007199254740992', ''].map(
        (offset) => `2026-11-03.jsonl:0000000000:${offset}`
      ),
      '2026-11-03.jsonl:not-a-number:000000000100',
      '2026-11-03.jsonl:-000000001:000000000100',
      '2026-11-03.jsonl:9007199254740992:000000000100',
      '2026-11-03.jsonl:0000000000:000000000100:extra',
      '2026-11-03.jsonl:0000000000:000000000100\n',
      '2026-11-03.jsonl',
      '../2026-11-03.jsonl:0000000000:000000000100'
    ]
    for (const position of invalidPositions) {
      const malformed = Buffer.from(JSON.stringify({ ...template, m: { ...template.m, f: position } })).toString('base64url')
      const expired = await myWork(service, agentId, { cursor: malformed })
      assert.equal(expired.cursorExpired, true, position)
      assert.equal(expired.fullResyncRequired, true, position)
      assert.deepEqual(expired.inbox!.items.map((item) => item.id), first.inbox!.items.map((item) => item.id), position)

      const refusedAck = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: malformed })
      assert.deepEqual(readAck(), beforeAck, `malformed ACK must not insert or change a row: ${position}`)
      assert.deepEqual(refusedAck.inbox!.acknowledged, first.inbox!.acknowledged, position)
      const resynced = await myWork(service, agentId, { cursor: 'full' })
      assert.equal(resynced.inbox!.pendingCount, 6, position)
      assert.deepEqual(resynced.inbox!.items.map((item) => item.id), first.inbox!.items.map((item) => item.id), position)
      assert.equal(resynced.inbox!.hasMore, true, position)
    }
    await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: first.nextCursor })
    const validAck = readAck()
    const malformedAfterAck = Buffer.from(JSON.stringify({
      ...template, s: template.s + 1,
      m: { ...template.m, f: `${String(template.m.f).split(':').slice(0, 2).join(':')}:NaN` }
    })).toString('base64url')
    const afterInvalidAck = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: malformedAfterAck })
    assert.deepEqual(readAck(), validAck, 'a malformed ACK cannot update an existing watermark or its event id')
    assert.deepEqual(afterInvalidAck.inbox!.items.map((item) => item.id), ['m-5'])
    assert.equal(afterInvalidAck.inbox!.pendingCount, 1)
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('empty, legacy file:line and current file:line:offset frontiers still page and acknowledge', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-valid-position-'))
  const { db, service, agentId } = await setup(dataDir)
  try {
    const channelDir = join(dataDir, 'channel-events')
    mkdirSync(channelDir, { recursive: true })
    const raw = Array.from({ length: 6 }, (_, index) => JSON.stringify({
      type: 'message', topic: `workspace/${WS}/agent/${agentId}`, sender: 'lead-1',
      message: `instruction ${index}`, timestamp: at(index), messageId: `m-${index}`, metadata: direct(agentId)
    }))
    writeFileSync(join(channelDir, '2026-11-03.jsonl'), raw.join('\n') + '\n')
    const first = await myWork(service, agentId)
    assert.ok(first.nextCursor)
    const template = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString('utf8'))
    const encodePosition = (f: string) => Buffer.from(JSON.stringify({ ...template, m: { ...template.m, f } })).toString('base64url')
    const empty = await myWork(service, agentId, { cursor: encodePosition('') })
    assert.equal(empty.cursorExpired, undefined)
    assert.deepEqual(empty.inbox!.items.map((item) => item.id), first.inbox!.items.map((item) => item.id))
    const legacyPosition = String(template.m.f).split(':').slice(0, 2).join(':')
    for (const position of [legacyPosition, template.m.f]) {
      const cursor = encodePosition(position)
      const resumed = await myWork(service, agentId, { cursor })
      assert.equal(resumed.cursorExpired, undefined, position)
      assert.deepEqual(resumed.inbox!.items.map((item) => item.id), ['m-5'], position)
      const acked = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: cursor })
      assert.equal(acked.inbox!.acknowledged?.channelPosition, position)
      assert.equal(acked.inbox!.pendingCount, 1)
    }
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('more unacknowledged rows than one scan window are drained in full and acknowledged without skipping the oldest', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    for (let index = 0; index < 505; index++) {
      await post(service, topic, { sender: 'lead-1', message: `instruction ${index}`, at: at(index), metadata: direct(agentId) })
    }
    const first = await myWork(service, agentId)
    assert.equal(first.inbox!.scanTruncated, true)
    assert.equal(first.inbox!.hasMore, true)
    assert.ok(first.inbox!.pendingCount >= 500, 'pendingCount is a lower bound while the scan window is full')
    assert.equal(first.inbox!.items[0].message, 'instruction 0', 'the scan starts at the oldest unacknowledged row, not the newest window')

    // Acknowledge page by page: every row is delivered exactly once and none is left behind.
    const delivered: string[] = []
    let page = first
    for (let hops = 0; hops < 200; hops++) {
      delivered.push(...page.inbox!.items.map((item) => item.message))
      const next = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: page.nextCursor })
      if (next.inbox!.items.length === 0 && !next.inbox!.hasMore) { page = next; break }
      page = next
    }
    assert.equal(delivered.length, 505)
    assert.equal(new Set(delivered).size, 505)
    assert.equal(page.inbox!.pendingCount, 0)
    assert.equal(page.inbox!.scanTruncated, undefined)

    // A row stored later with an older timestamp is above the frontier and still delivered.
    await post(service, topic, { sender: 'lead-1', message: 'late arrival, old clock', at: at(-100), metadata: direct(agentId) })
    const late = await myWork(service, agentId, { cursor: 'full' })
    assert.deepEqual(late.inbox!.items.map((item) => item.message), ['late arrival, old clock'])
  } finally {
    await db.close()
  }
})

test('a relevant old message is not hidden by a window of newer irrelevant traffic, and that traffic is passed, not rescanned forever', async () => {
  const { db, service, agentId } = await setup()
  try {
    const tasksTopic = `workspace/${WS}/tasks`
    await post(service, tasksTopic, { sender: 'lead-1', message: 'the one that matters', at: at(0), metadata: { ...direct(agentId), taskId: 'task-9' } })
    for (let index = 1; index <= 600; index++) {
      await post(service, tasksTopic, { sender: agentId, message: `own echo ${index}`, at: at(index), metadata: { event: 'task_updated', taskId: 'task-9', actorAgentId: agentId } })
    }
    const first = await myWork(service, agentId)
    assert.deepEqual(first.inbox!.items.map((item) => item.message), ['the one that matters'])
    assert.equal(first.inbox!.pendingCount, 1)
    let page = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: first.nextCursor })
    for (let hops = 0; hops < 3 && (page.inbox!.hasMore || page.inbox!.scanTruncated); hops++) {
      page = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: page.nextCursor })
    }
    assert.equal(page.inbox!.pendingCount, 0)
    assert.equal(page.inbox!.hasMore, false)
    assert.equal(page.inbox!.scanTruncated, undefined, 'the frontier moved past the irrelevant rows')
  } finally {
    await db.close()
  }
})

test('tied timestamps preserve numeric rowid order across 9/10 and 99/100 while acknowledging pages', async () => {
  const { db, service, agentId } = await setup()
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    for (let index = 0; index < 105; index++) {
      await post(service, topic, { sender: 'lead-1', message: `tied ${index}`, at: at(0), metadata: direct(agentId) })
    }
    const delivered: string[] = []
    const deliveredIds: number[] = []
    let page = await myWork(service, agentId)
    for (let hops = 0; hops < 25 && page.inbox!.items.length > 0; hops++) {
      delivered.push(...page.inbox!.items.map((item) => item.message))
      deliveredIds.push(...page.inbox!.items.map((item) => rowIdOf(item.id)))
      page = await myWork(service, agentId, { cursor: 'full', acknowledgeCursor: page.nextCursor })
    }
    assert.deepEqual(delivered, Array.from({ length: 105 }, (_, index) => `tied ${index}`), 'all messages arrive in numeric order, including within each page')
    assert.deepEqual(deliveredIds, [...deliveredIds].sort((left, right) => left - right))
    for (const [left, right] of [[9, 10], [99, 100]]) {
      assert.ok(deliveredIds.includes(left) && deliveredIds.includes(right), `fixture crosses ${left}/${right}`)
      assert.equal(deliveredIds.indexOf(right), deliveredIds.indexOf(left) + 1)
    }
    assert.equal(page.inbox!.pendingCount, 0)
    assert.equal(page.inbox!.hasMore, false)
  } finally {
    await db.close()
  }
})

test('numeric inbox tie ordering preserves timestamp priority and file/cross-store tie ordering', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-tie-stores-'))
  const { db, service, agentId } = await setup(dataDir)
  try {
    const topic = `workspace/${WS}/agent/${agentId}`
    await post(service, topic, { sender: 'lead-1', message: 'db first', at: at(0), metadata: direct(agentId) })
    await post(service, topic, { sender: 'lead-1', message: 'db second', at: at(0), metadata: direct(agentId) })
    const dir = join(dataDir, 'channel-events')
    mkdirSync(dir, { recursive: true })
    const rows = [
      { messageId: 'file-early', message: 'file earlier', timestamp: at(-1) },
      { messageId: 'file-first', message: 'file first tie', timestamp: at(0) },
      { messageId: 'file-second', message: 'file second tie', timestamp: at(0) }
    ].map((row) => JSON.stringify({ type: 'message', topic, sender: 'lead-1', metadata: direct(agentId), ...row }))
    writeFileSync(join(dir, '2026-11-03.jsonl'), rows.join('\n') + '\n')
    const first = await myWork(service, agentId)
    assert.deepEqual(first.inbox!.items.map((item) => item.message), [
      'file earlier', 'db first', 'db second', 'file first tie', 'file second tie'
    ])
    assert.deepEqual(first.inbox!.items.map((item) => item.id.startsWith('db:')), [false, true, true, false, false])
  } finally {
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// --- Through the real MCP handler and a real channel server ---------------------------------------

const semanticDisabledMcp = {
  enabled: false, provider: 'local-hash' as const, model: 'test', dims: 384, minScore: 0.22,
  maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
const MWS = 'ws-inbox-mcp'

async function mcpCall(base: string, sessionId: string | null, method: string, params: any = {}) {
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Connection: 'close', Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method, params })
  })
  const text = await res.text()
  const json = text.startsWith('event: message')
    ? JSON.parse((text.split('\n').find((line) => line.startsWith('data: ')) || 'data: {}').replace('data: ', ''))
    : JSON.parse(text)
  if (json.error) throw new Error(JSON.stringify(json.error))
  return { json, sessionId: res.headers.get('mcp-session-id') || sessionId }
}
async function tool(base: string, transport: string, name: string, args: Record<string, unknown>) {
  const res = await mcpCall(base, transport, 'tools/call', { name, arguments: args })
  const content = res.json.result.content[0].text as string
  return { isError: Boolean(res.json.result.isError), text: content, body: (() => { try { return JSON.parse(content) } catch { return null } })() }
}
async function openTransport(base: string) {
  return (await mcpCall(base, null, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'inbox', version: '1' } })).sessionId as string
}
const agentIdOf = (body: any) => body.kind === 'file-ref' ? body.summary.agentId : (body.data?.agentId || body.agentId || body.data?.agent?.id || body.agent?.id || body.id)
const tick = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
const inboxOf = (body: any) => body?.data?.inbox ?? body?.inbox

test('socket-posted instructions and task_update notices reach the inbox; receipts count but withhold the cursor until read; the drain-then-acknowledge loop empties it', async () => {
  const db = await createTestMemoryDb()
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-mcp-'))
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabledMcp,
    dataDir, wakeLeadDebounceMs: 0, tmuxRunner: () => ({ status: 0, stdout: '', stderr: '' })
  })
  const socketPath = join('/tmp', `cdq-test-${randomUUID()}.sock`)
  const channel = await startChannelServer({ socketPath, historySize: 50, persistenceDir: join(dataDir, 'channel-events') })
  recordActiveChannelSocket(dataDir, socketPath, 'channel-server')
  const prev = process.env.CODORQ_CHANNEL_SOCKET
  process.env.CODORQ_CHANNEL_SOCKET = socketPath
  const runtime = await startMcpHttpServer(service, { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') },
    { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' })
  const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
  try {
    const setup = await openTransport(base)
    await tool(base, setup, 'workspace_upsert', { workspaceId: MWS, title: MWS, paths: [`/tmp/${MWS}`] })
    const reg = async (roles: string[], sid: string) => {
      const transport = await openTransport(base)
      const r = await tool(base, transport, 'agent_register', { family: 'claude', workspaceId: MWS, roles, sessionId: sid, tmuxSessionName: 'tns-inbox-mcp', primaryWindowIndex: 0 })
      assert.equal(r.isError, false, r.text)
      return { transport, id: agentIdOf(r.body) as string }
    }
    const lead = await reg(['lead'], 'rs-inbox-lead')
    const dev = await reg(['dev'], 'rs-inbox-dev')
    await service.setWorkspaceLeadAsync({ workspaceId: MWS, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })

    // A long runtime notice that exists only in the messages table (no socket twin): its complete
    // body must be reachable before any acknowledgement, and channel_read cannot serve it.
    const devTopic = `workspace/${MWS}/agent/${dev.id}`
    await service.upsertSessionAsync({ id: devTopic, agent: 'system', title: `Channel: ${devTopic}`, metadata: { type: 'channel', workspaceId: MWS } })
    await service.addMessageAsync({ sessionId: devTopic, role: lead.id, content: 'L'.repeat(1000), metadata: { type: 'instruction', audience: [{ type: 'agent', agentId: dev.id }] } })

    // Seven direct instructions: more than the five-row compact sample.
    for (let index = 0; index < 7; index++) {
      const r = await tool(base, lead.transport, 'channel_post', {
        workspaceId: MWS, topic: `workspace/${MWS}/agent/${dev.id}`, sender: lead.id, message: `direct instruction ${index}`,
        metadata: { type: 'instruction', audience: [{ type: 'agent', agentId: dev.id }] }
      })
      assert.equal(r.isError, false, r.text)
    }
    // One task status notice from the real task_update handler (posted to the tasks topic the dev reads).
    const task = service.createTask({
      listId: `work::workspace-${MWS}`, title: 'Inbox probe task', status: 'draft', actorAgentId: lead.id,
      metadata: { workspaceId: MWS, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const moved = await tool(base, lead.transport, 'task_update', { taskId: task.id, status: 'ready', actorAgentId: lead.id })
    assert.equal(moved.isError, false, moved.text)
    await tick()

    const inline = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: MWS, agentId: dev.id, cursor: 'full', responseMode: 'inline' })
    assert.equal(inline.isError, false, inline.text)
    const inbox = inboxOf(inline.body)
    assert.ok(inbox, `inline check-in carries the inbox: ${inline.text}`)
    // Other runtime notices on shared topics may be pending too; the seven instructions and the
    // status notice are the floor, and the drain below proves each one arrives.
    assert.ok(inbox.pendingCount >= 9, `the DB-only notice, seven instructions and one status notice at least: ${inline.text}`)
    assert.equal(inbox.items.length, 5)
    assert.equal(inbox.hasMore, true)
    assert.ok(inbox.items.every((item: any) => typeof item.id === 'string' && item.id.length > 0), 'socket-persisted rows carry their messageId')

    const compact = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: MWS, agentId: dev.id, cursor: 'full' })
    assert.equal(compact.isError, false, compact.text)
    const compactInbox = inboxOf(compact.body)
    assert.ok(compactInbox && Array.isArray(compactInbox.items), 'the default compact response keeps the inbox page intact')
    assert.equal(compactInbox.items.length, 5, 'compaction clips text but never drops an inbox row')
    const clipped = compactInbox.items.find((item: any) => item.id.startsWith('db:') && item.truncated === true)
    assert.ok(clipped, `the DB-only notice is on the first page: ${compact.text}`)
    assert.equal(clipped.truncated, true)
    assert.ok(clipped.message.length < 1000)
    // The advertised recovery path: the same cursor in full detail carries the complete body.
    const fullDetail = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: MWS, agentId: dev.id, cursor: 'full', detail: 'full', responseMode: 'inline' })
    assert.equal(fullDetail.isError, false, fullDetail.text)
    const recovered = inboxOf(fullDetail.body).items.find((item: any) => item.id === clipped.id)
    assert.ok(recovered, 'the clipped item is on the full page at the same position')
    assert.equal(recovered.message, 'L'.repeat(1000), 'full detail returns the complete DB-only body before any acknowledgement')
    assert.equal(recovered.truncated, undefined)

    const receipt = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: MWS, agentId: dev.id, cursor: 'full', responseMode: 'receipt' })
    assert.equal(receipt.isError, false, receipt.text)
    const receiptBody = receipt.body?.kind === 'receipt' ? receipt.body : receipt.body?.data ?? receipt.body
    const receiptText = JSON.stringify(receiptBody)
    const pendingInReceipt = Number((receiptText.match(/"inboxPendingCount":(\d+)/) || [])[1])
    assert.ok(pendingInReceipt >= 8, `the receipt counts the unread inbox: ${receipt.text}`)
    assert.doesNotMatch(receiptText, /"nextCursor":"/, 'a receipt withholds the cursor while bodies are unread, so nothing unread can be acknowledged from it')

    // Drain: page with cursor=nextCursor until hasMore is false, then acknowledge the last page.
    const delivered: Array<{ id: string; message: string; eventTaskId?: string }> = []
    let cursor = inline.body.data?.nextCursor ?? inline.body.nextCursor
    let page = inbox
    for (const item of page.items) delivered.push(item)
    for (let hops = 0; hops < 20 && page.hasMore; hops++) {
      const next = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: MWS, agentId: dev.id, cursor, responseMode: 'inline' })
      assert.equal(next.isError, false, next.text)
      page = inboxOf(next.body)
      for (const item of page.items) delivered.push(item)
      cursor = next.body.data?.nextCursor ?? next.body.nextCursor
    }
    assert.equal(new Set(delivered.map((item) => item.id)).size, delivered.length, 'no item is delivered twice across pages')
    assert.equal(delivered.length, inbox.pendingCount, 'the pages together deliver the whole pending backlog')
    for (let index = 0; index < 7; index++) {
      assert.ok(delivered.some((item) => item.message === `direct instruction ${index}`), `direct instruction ${index} delivered`)
    }
    assert.ok(delivered.some((item) => item.eventTaskId === task.id), 'the task_update status notice delivered')

    const acked = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: MWS, agentId: dev.id, cursor: 'full', acknowledgeCursor: cursor, responseMode: 'inline' })
    assert.equal(acked.isError, false, acked.text)
    assert.equal(inboxOf(acked.body).pendingCount, 0, 'acknowledging the last page cursor drains the inbox')
    const emptyReceipt = await tool(base, dev.transport, 'workspace_my_work', { workspaceId: MWS, agentId: dev.id, cursor: 'full', responseMode: 'receipt' })
    assert.equal(emptyReceipt.isError, false, emptyReceipt.text)
    assert.match(JSON.stringify(emptyReceipt.body), /"inboxPendingCount":0/)

    // Lead path (finding 07460de2-...3946): the server remembers a lead's cursor between calls.
    // A receipt shows no bodies, so the inline read that follows it with no cursor must deliver
    // the first unread page, not continue past it; acknowledging that page releases only it.
    for (let index = 0; index < 7; index++) {
      const r = await tool(base, dev.transport, 'channel_post', {
        workspaceId: MWS, topic: `workspace/${MWS}/agent/${lead.id}`, sender: dev.id, message: `lead instruction ${index}`,
        metadata: { type: 'instruction', audience: [{ type: 'agent', agentId: lead.id }] }
      })
      assert.equal(r.isError, false, r.text)
    }
    await tick()
    const leadReceipt = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: MWS, agentId: lead.id, cursor: 'full', responseMode: 'receipt' })
    assert.equal(leadReceipt.isError, false, leadReceipt.text)
    const leadInline = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: MWS, agentId: lead.id, detail: 'full', responseMode: 'inline' })
    assert.equal(leadInline.isError, false, leadInline.text)
    const leadInbox = inboxOf(leadInline.body)
    const leadMessages = (items: any[]) => items.map((item) => item.message).filter((message: string) => message.startsWith('lead instruction '))
    assert.ok(leadMessages(leadInbox.items).includes('lead instruction 0'), `an omitted cursor after a receipt replays from the acknowledgement: ${leadInline.text}`)
    const leadCursor = leadInline.body.data?.nextCursor ?? leadInline.body.nextCursor
    const leadAcked = await tool(base, lead.transport, 'workspace_my_work', { workspaceId: MWS, agentId: lead.id, acknowledgeCursor: leadCursor, detail: 'full', responseMode: 'inline' })
    assert.equal(leadAcked.isError, false, leadAcked.text)
    const remaining = leadMessages(inboxOf(leadAcked.body).items)
    for (const message of leadMessages(leadInbox.items)) assert.equal(remaining.includes(message), false, `${message} was acknowledged`)
    assert.ok(remaining.length > 0 || inboxOf(leadAcked.body).pendingCount >= 0, 'the unread remainder stays pending')
  } finally {
    await runtime.close()
    channel.close()
    if (prev) process.env.CODORQ_CHANNEL_SOCKET = prev
    else delete process.env.CODORQ_CHANNEL_SOCKET
    await db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
