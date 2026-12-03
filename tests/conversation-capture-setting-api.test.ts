import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { readConversationCaptureSetting } from '../src/core/conversation-capture-setting.js'
import {
  recordConversationCaptureConfiguredAsync,
  recordConversationCaptureStateAsync,
  recordConversationMessagesAsync
} from '../src/core/conversation-store.js'
import { describeCaptureStatus, toConversationPageView, type ConversationApiPage } from '../web/src/conversation/conversationStream.js'

process.env.NODE_ENV = 'test'

const WS = 'ws-capture-setting'
const LEAD = 'claude-capture-setting-lead'
const OPERATOR = { 'Content-Type': 'application/json', 'x-codorq-operator': 'true' }

type CaptureConfig = { enabled: boolean; source: string; applyMode: string; error?: string }

test('the capture setting is operator-only, validated before any write, and overlays the conversation status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-setting-api-'))
  const before = process.env.CODORQ_DIR
  process.env.CODORQ_DIR = dir
  const db = await createTestMemoryDb()
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    const now = new Date().toISOString()
    db.getAdapter().requireSqlite().prepare("INSERT INTO workspaces (id,title,namespace,status,created_at,updated_at) VALUES (?,?,'work','active',?,?)").run(WS, WS, now, now)
    const deps = { getAdapter: () => db.getAdapter() }
    await recordConversationCaptureConfiguredAsync(deps, { workspaceId: WS, agentId: LEAD })
    await recordConversationMessagesAsync(deps, { workspaceId: WS, agentId: LEAD, messages: [{ role: 'operator', sourceId: 'turn-1', occurredAt: now, content: 'stored before the switch' }] })
    await recordConversationCaptureStateAsync(deps, { workspaceId: WS, agentId: LEAD, sourceStream: 'lead:1', restarted: false, retentionPurged: false, lastSuccessfulCaptureAt: now })

    server = await startWebServer({ db, host: '127.0.0.1', port: 0, startIdleWakeTimer: false })
    const base = `http://127.0.0.1:${server.port}`
    const settingPath = join(dir, 'conversation-capture.json')
    const config = async () => ((await (await fetch(base + '/api/admin/config')).json()) as { config: { conversationCapture: CaptureConfig } }).config.conversationCapture
    const post = (body: unknown, headers: Record<string, string> = OPERATOR) => fetch(base + '/api/admin/config', { method: 'POST', headers, body: JSON.stringify(body) })
    const conversation = async () => (await (await fetch(`${base}/api/conversation?workspaceId=${WS}&namespace=work`)).json()) as ConversationApiPage & { captureSetting: { enabled: boolean; source: string } }

    assert.deepEqual(await config(), { enabled: true, source: 'default', path: settingPath, applyMode: 'next-response' })
    const recording = await conversation()
    assert.equal(recording.captureHealth.status, 'healthy')
    assert.deepEqual(recording.captureSetting, { enabled: true, source: 'default' })

    // Authority and type are checked before anything is written.
    assert.equal((await post({ conversationCaptureEnabled: false }, { 'Content-Type': 'application/json' })).status, 403)
    assert.equal((await post({ conversationCaptureEnabled: 'off' })).status, 400)
    assert.equal(existsSync(settingPath), false)
    // Two settings files cannot be replaced atomically together, so the pair is refused whole.
    const combined = await post({ conversationCaptureEnabled: false, agentNames: ['willow'] })
    assert.equal(combined.status, 400)
    assert.match((await combined.json() as { error: string }).error, /No settings were applied/)
    assert.equal(existsSync(settingPath), false)
    assert.equal(existsSync(join(dir, 'agent-names.json')), false)
    // An invalid agent-name list fails validation first and still writes neither file.
    assert.equal((await post({ conversationCaptureEnabled: false, agentNames: ['same', 'SAME'] })).status, 400)
    assert.equal(existsSync(settingPath), false)

    const off = await post({ conversationCaptureEnabled: false })
    assert.equal(off.status, 200)
    const offBody = await off.json() as { config: { conversationCapture: CaptureConfig; message: string } }
    assert.equal(offBody.config.conversationCapture.enabled, false)
    assert.match(offBody.config.message, /off for every agent in every workspace from the next response\. Stored history is kept/)
    assert.doesNotMatch(offBody.config.message, /Applied immediately/)
    assert.equal(readConversationCaptureSetting(dir).enabled, false)
    assert.equal((await config()).enabled, false)

    // Stored state still says configured and recently captured; the overlay must win.
    const paused = await conversation()
    assert.equal(paused.captureHealth.status, 'disabled')
    assert.equal(paused.captureHealth.configured, true)
    assert.equal(paused.messages.length, 1, 'stored history stays readable')
    assert.deepEqual(paused.captureSetting, { enabled: false, source: 'file' })
    assert.equal(describeCaptureStatus(toConversationPageView(paused).captureStatus), 'Capture off (all agents, all workspaces)')

    writeFileSync(settingPath, '{"enabled":')
    const invalidConfig = await config()
    assert.equal(invalidConfig.source, 'invalid-file')
    assert.equal(invalidConfig.enabled, false)
    assert.ok(invalidConfig.error)
    const invalid = await conversation()
    assert.equal(invalid.captureHealth.status, 'setting_invalid')
    assert.equal(describeCaptureStatus(toConversationPageView(invalid).captureStatus), 'Capture setting unreadable — capture paused')

    // Saving again repairs the file.
    assert.equal((await post({ conversationCaptureEnabled: true })).status, 200)
    assert.deepEqual(JSON.parse(readFileSync(settingPath, 'utf8')).enabled, true)
    assert.equal((await config()).source, 'file')
    assert.equal((await conversation()).captureHealth.status, 'healthy')
  } finally {
    await server?.close()
    await db.close()
    if (before === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = before
    rmSync(dir, { recursive: true, force: true })
  }
})
