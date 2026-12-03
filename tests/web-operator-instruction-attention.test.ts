// Task 0f418f6d: an operator instruction posted from the web UI must be in the addressed agent's
// very next workspace_my_work channelAttention, ranked as an instruction. The post goes through the
// real web route and channel daemon, so it lands in the file log exactly as it does live.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { startChannelServer } from '../src/channel/socket.js'
import { channelAttentionPriority, parseAudienceMetadata } from '../src/channel/namespace.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'

async function withOperatorRuntime(fn: (ctx: { base: string; service: MemoryService }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-web-operator-attention-'))
  const socketPath = join('/tmp', `cdq-web-${randomUUID()}.sock`)
  const channelServer = await startChannelServer({ socketPath, historySize: 100, persistenceDir: join(dataDir, 'channel-events') })
  const originalSocket = process.env.CODORQ_CHANNEL_SOCKET
  const originalDir = process.env.CODORQ_DIR
  process.env.CODORQ_CHANNEL_SOCKET = socketPath
  process.env.CODORQ_DIR = dataDir
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', dataDir }))
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  try {
    await fn({ base: `http://${runtime.host}:${runtime.port}`, service })
  } finally {
    await runtime.close()
    await db.close()
    channelServer.close()
    if (originalSocket === undefined) delete process.env.CODORQ_CHANNEL_SOCKET
    else process.env.CODORQ_CHANNEL_SOCKET = originalSocket
    if (originalDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = originalDir
    rmSync(dataDir, { recursive: true, force: true })
  }
}

test('a web-operator instruction is visible and ranked first on the very next check-in', async () => {
  await withOperatorRuntime(async ({ base, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'Operator attention', paths: [`/tmp/${workspaceId}`] })
    const sessionId = `sess-${randomUUID()}`
    service.upsertSession({ id: sessionId, agent: 'claude' })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId, metadata: { nonTerminal: true } })
    const topic = `workspace/${workspaceId}/agent/${agent.id}`

    // The incident's standing row: an older machine notice written to the messages table on the
    // same topic, classified as an instruction.
    service.upsertSession({ id: topic, title: topic, agent: 'system' })
    service.addMessage({
      sessionId: topic,
      role: 'codorq-integrity-guard',
      content: 'Watchdog notice from a day ago',
      timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      metadata: { type: 'instruction', audience: [{ type: 'agent', agentId: agent.id }] }
    })

    const before = await service.workspaceMyWork(workspaceId, agent.id, 10, { detail: 'full' })
    assert.equal(before.ok, true)

    const note = `a) for now as suggested ${randomUUID()}`
    const res = await fetch(`${base}/api/channels/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic,
        workspaceId,
        sender: 'Operator',
        message: JSON.stringify({ event: 'operator_instruction', taskId: 'task-1', note }),
        type: 'instruction',
        audience: [{ type: 'agent', agentId: agent.id }]
      })
    })
    assert.equal(res.status, 200)

    const after = await service.workspaceMyWork(workspaceId, agent.id, 10, { detail: 'full' })
    assert.equal(after.ok, true)
    if (!after.ok) return
    const attention = after.channelAttention
    const operatorRow = attention.find((row) => String(row.message).includes(note))
    assert.ok(operatorRow, 'the operator instruction is present on the check-in right after the post')
    assert.equal(attention[0], operatorRow, 'and ranked first, above the older machine instruction')
    assert.ok(attention.some((row) => row.message === 'Watchdog notice from a day ago'), 'the classified DB notice still surfaces')

    const metadata = operatorRow!.metadata as Record<string, unknown>
    assert.equal(metadata.source, 'web-operator')
    assert.equal(metadata.type, 'instruction', 'the instruction is declared in metadata at post time')
    assert.equal(channelAttentionPriority(topic, parseAudienceMetadata(metadata), metadata), -1)
  })
})

test('a web post without type:instruction keeps its ordinary direct-mention rank', async () => {
  await withOperatorRuntime(async ({ base, service }) => {
    const workspaceId = `ws-${randomUUID()}`
    service.upsertWorkspace({ id: workspaceId, title: 'Operator note', paths: [`/tmp/${workspaceId}`] })
    const sessionId = `sess-${randomUUID()}`
    service.upsertSession({ id: sessionId, agent: 'claude' })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId, metadata: { nonTerminal: true } })
    const topic = `workspace/${workspaceId}/agent/${agent.id}`

    const res = await fetch(`${base}/api/channels/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, workspaceId, message: 'fyi', type: 'note', audience: [{ type: 'agent', agentId: agent.id }] })
    })
    assert.equal(res.status, 200)

    const work = await service.workspaceMyWork(workspaceId, agent.id, 10, { detail: 'full' })
    assert.equal(work.ok, true, JSON.stringify(work).slice(0, 400))
    if (!work.ok) return
    const row = work.channelAttention.find((entry) => entry.message === 'fyi')
    assert.ok(row)
    const metadata = row!.metadata as Record<string, unknown>
    assert.equal(metadata.type, undefined, 'only the instruction value is accepted from the body')
    assert.equal(channelAttentionPriority(topic, parseAudienceMetadata(metadata), metadata), 0)
  })
})
