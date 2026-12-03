import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../src/core/service.js'
import { listConversationMessagesAsync } from '../src/core/conversation-store.js'
import { conversationAttachmentsForMessage, readConversationAttachment } from '../src/core/conversation-attachments.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { upsertCodexNotifyToml } from '../src/hooks/wiring.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Task fa1eebf3 (audit d4e8cbf2 defect D1). The installed Codex notify is the only Codex hook and
// it never ran conversation capture, so no Codex message was ever stored and the Operator <-> Lead
// view stayed on the previous Claude lead. These run the real notify with only the thread id, as
// the Codex notifier invokes it: no pane, no CODORQ_* identity.

const THREAD = '01a0aaaa-bbbb-7ccc-8ddd-eeeeffff0f1e'
const WS = 'ws-codex-capture'
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

const line = (value: unknown) => JSON.stringify(value)
const message = (id: string, role: 'user' | 'assistant', text: string, timestamp: string) => line({
  timestamp, type: 'response_item',
  payload: { type: 'message', id, role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }
})

// Turns happen after the lead claim, which the sandbox records at the real current time.
function rollout(threadId: string): string {
  const base = Date.now() + 60_000
  const at = (second: number) => new Date(base + second * 1000).toISOString()
  return [
    line({ timestamp: at(0), type: 'session_meta', payload: { id: threadId } }),
    message('m-inj', 'user', '<environment_context>cwd=/repo</environment_context>', at(1)),
    message('m-wake', 'user', 'codorq-wake: automated runtime check-in (not operator-typed) - run workspace_my_work', at(2)),
    message('m-op', 'user', `Please ship the capture fix. token=${SECRET}`, at(3)),
    line({ timestamp: at(4), type: 'response_item', payload: { type: 'function_call', name: 'mcp__codorq__task_update', arguments: '{"taskId":"x"}' } }),
    line({ timestamp: at(5), type: 'response_item', payload: { type: 'function_call_output', output: 'tool result body' } }),
    line({ timestamp: at(6), type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hidden thought' }] } }),
    message('m-lead', 'assistant', 'Capture fix is under way.', at(7))
  ].join('\n') + '\n'
}

async function sandbox(options: { rolloutThread?: string; blockedStartup?: boolean; interruptAfterStore?: boolean } = {}) {
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'codorq-codex-capture-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  const config = buildTestMemoryConfig({ dataDir, dbPath: join(dataDir, 'memory.db') })
  const db = await createTestMemoryDb(config)
  const provider = providerProcessFixture([{ id: '%900511', session: 'tns-codex-capture', window: 0, index: 1, family: 'codex' }])
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: config.semantic,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    // Fixture-owned pane snapshot: session setup never inspects the operator's tmux server.
    // Notify children deliberately have no pane below, preserving thread/daemon capture guards.
    tmuxRunner: (args) => provider.merge(args, { status: 0, stderr: '', stdout: args[0] === 'list-panes'
      ? '%900511\ttns-codex-capture\t0\t1\tfixture\t' + root : '' })
  })
  service.upsertWorkspace({ id: WS, title: 'Codex capture', paths: [root] })
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['lead', 'dev'], sessionId: THREAD, claimLeadIfMissing: true })
  await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId: THREAD, primaryPaneId: '%900511', tmuxSessionName: 'tns-codex-capture', primaryWindowIndex: 0 })
  await service.createTerminalBinding({ workspaceId: WS, agentId: agent.id, sessionId: THREAD, tmuxSessionName: 'tns-codex-capture', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900511' })

  for (const dir of ['scripts', 'logs', 'bin', 'codex/sessions/2026/10/06']) mkdirSync(join(root, dir), { recursive: true })
  for (const script of ['codex-notify.mjs', 'conversation-capture-hook.mjs']) copyFileSync(join(repo, 'scripts', script), join(root, 'scripts', script))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  mkdirSync(join(root, 'dist'))
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
  writeFileSync(join(root, 'dist/index.js'), `
import { existsSync, writeFileSync } from 'node:fs'
import { register } from 'tsx/esm/api'
register()
${options.blockedStartup ? `
const { MemoryService } = await import(${JSON.stringify(new URL('../src/core/service.ts', import.meta.url).href)})
MemoryService.prototype.init = async function () {
  writeFileSync(${JSON.stringify(join(root, 'startup-entered'))}, 'global startup entered')
  await new Promise(resolve => setTimeout(resolve, 60000))
}
` : ''}
${options.interruptAfterStore ? `
const { MemoryService } = await import(${JSON.stringify(new URL('../src/core/service.ts', import.meta.url).href)})
const getAdapter = MemoryService.prototype.getAdapter
let wrapped = false
MemoryService.prototype.getAdapter = function () {
  const adapter = getAdapter.call(this)
  if (!wrapped) {
    wrapped = true
    const sqlite = adapter.requireSqlite()
    const prepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = function (sql) {
      const statement = prepare(sql)
      if (/INSERT OR IGNORE INTO conversation_messages/.test(sql)) {
        const run = statement.run.bind(statement)
        statement.run = function (...args) {
          const result = run(...args)
          const marker = ${JSON.stringify(join(root, 'store-interrupted'))}
          if (!existsSync(marker)) {
            writeFileSync(marker, 'one committed row, no checkpoint')
            process.exit(9)
          }
          return result
        }
      }
      return statement
    }
  }
  return adapter
}
` : ''}
await import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)})
`)
  writeFileSync(join(root, 'bin/tmux'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(root, 'bin/tmux'), 0o755)
  const rolloutPath = join(root, `codex/sessions/2026/10/06/rollout-2026-10-06-${THREAD}.jsonl`)
  writeFileSync(rolloutPath, rollout(options.rolloutThread ?? THREAD))

  const { next } = upsertCodexNotifyToml('', [process.execPath, join(root, 'scripts/codex-notify.mjs')])
  const command = JSON.parse(next.match(/^notify = (.+)$/m)![1]) as string[]
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite', CODORQ_DIR: dataDir,
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false',
    CODORQ_NAMESPACE: 'work', CODEX_HOME: join(root, 'codex'), PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'),
    CODORQ_CONVERSATION_CAPTURE_TIMEOUT_MS: options.blockedStartup ? '5000' : '60000' }
  for (const key of Object.keys(env)) {
    if (key === 'TMUX' || key === 'TMUX_PANE' || key === 'WEZTERM_PANE' || ['CODORQ_AGENT_ID', 'CODORQ_SESSION_ID', 'CODORQ_WORKSPACE_ID', 'CODORQ_AGENT_ROLES', 'CODORQ_AGENT_ROLE'].includes(key)) delete env[key]
  }
  const notify = () => spawnSync(command[0], [...command.slice(1), JSON.stringify({ type: 'agent-turn-complete', 'thread-id': THREAD, cwd: root })], { env, encoding: 'utf8', timeout: 90000 })
  const captureHook = (payload: Record<string, unknown>) => spawnSync(process.execPath, [join(root, 'scripts/conversation-capture-hook.mjs'), '--agent', 'codex'], { env, input: JSON.stringify(payload), encoding: 'utf8', timeout: 90000 })
  const familyCaptureHook = (family: string, agentId: string, transcriptPath: string) => spawnSync(process.execPath, [join(root, 'scripts/conversation-capture-hook.mjs'), '--agent', family], {
    env: { ...env, CODORQ_AGENT_ID: agentId, CODORQ_WORKSPACE_ID: WS }, input: JSON.stringify({ transcript_path: transcriptPath, cwd: root }), encoding: 'utf8', timeout: 90000
  })
  const rows = () => db.raw().prepare('SELECT agent_id, role, content, redaction_state, session_id FROM conversation_messages WHERE workspace_id = ? ORDER BY occurred_at').all(WS) as Array<{ agent_id: string; role: string; content: string; redaction_state: string | null; session_id: string | null }>
  const append = (...lines: string[]) => appendFileSync(rolloutPath, lines.join('\n') + '\n')
  const dropCheckpoints = () => rmSync(join(dataDir, 'conversation-capture'), { recursive: true, force: true })
  const cleanup = async () => {
    await service.close()
    rmSync(root, { recursive: true, force: true })
  }
  const receipts = () => readdirSync(join(root, 'logs')).flatMap(name => readFileSync(join(root, 'logs', name), 'utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
  return { db, service, agent, root, notify, captureHook, familyCaptureHook, rows, append, dropCheckpoints, receipts, cleanup }
}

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

test('a rollout naming another thread in its session_meta is never attributed', async () => {
  const s = await sandbox({ rolloutThread: '01a0aaaa-bbbb-7ccc-8ddd-eeeeffff9999' })
  try {
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 0)
  } finally {
    await s.cleanup()
  }
})

test('a notify from the shared app-server daemon is not attributed to any identity', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.captureHook({ type: 'agent-turn-complete', 'thread-id': THREAD, cwd: s.root, tmuxPaneReason: 'shared_app_server_daemon' }).status, 0)
    assert.equal(s.rows().length, 0)
    assert.equal(s.captureHook({ type: 'agent-turn-complete', 'thread-id': THREAD, cwd: s.root }).status, 0)
    assert.equal(s.rows().length, 2, 'the same payload without the daemon marker is captured')
  } finally {
    await s.cleanup()
  }
})

// Finding 9d49ba13: a resumed pass starts after session_meta, so rows lost their session and id-less
// items changed their fallback source id between passes.
const later = (second: number) => new Date(Date.now() + 120_000 + second * 1000).toISOString()

test('a turn appended after the checkpoint keeps the validated thread as its session', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 2)
    s.append(message('m-next', 'assistant', 'Next lead turn.', later(1)))
    assert.equal(s.notify().status, 0)
    const stored = s.rows()
    assert.equal(stored.length, 3)
    assert.ok(stored.every((row) => row.session_id === THREAD), `every row carries the thread: ${JSON.stringify(stored.map((r) => r.session_id))}`)
  } finally {
    await s.cleanup()
  }
})

test('id-less items keep one fallback source id across passes, so a full replay adds nothing', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.notify().status, 0)
    const idless = (text: string, second: number) => line({ timestamp: later(second), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
    s.append(idless('First id-less turn.', 1), idless('Second id-less turn.', 2))
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 4)
    s.dropCheckpoints()
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 4, 'replaying the whole rollout from the start stores nothing twice')
  } finally {
    await s.cleanup()
  }
})

// Task aaa525c4: the operator switch stops capture without touching stored rows or the cursor, and
// turning it back on continues from the stored cursor, so a turn from the off period is stored then.
test('capture turned off stores nothing new, and turned back on resumes from the stored cursor', async () => {
  const s = await sandbox()
  try {
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 2)
    const setting = join(s.root, 'data', 'conversation-capture.json')
    writeFileSync(setting, '{"enabled":false}')
    s.append(message('m-off', 'assistant', 'Said while capture was off.', later(1)))
    assert.equal(s.notify().status, 0)
    assert.equal(s.rows().length, 2, 'nothing is stored while capture is off, and stored rows stay')
    writeFileSync(setting, '{"enabled":true}')
    assert.equal(s.notify().status, 0)
    const stored = s.rows()
    assert.equal(stored.length, 3)
    assert.equal(stored[2].content, 'Said while capture was off.')
  } finally {
    await s.cleanup()
  }
})
