import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_AGENT_NAMES, validateAgentNames } from '../src/shared-agent-names.js'
import { readAgentNamePool, saveAgentNamePool } from '../src/core/agent-name-config.js'
import { resolveOperatorCallsign } from '../src/core/callsign.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { recordConversationMessagesAsync, listConversationMessagesAsync } from '../src/core/conversation-store.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

process.env.NODE_ENV = 'test'
const disabled = { enabled: false, provider: 'local-hash' as const, model: 'local-hash-v1', dims: 384, minScore: .22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 }
const directory = () => mkdtempSync(join(tmpdir(), 'agent-names-'))

test('pool validation normalizes case/outer spaces but rejects ambiguity and terminal controls', () => {
  assert.deepEqual(validateAgentNames([' Sage ', 'Willow2']), ['sage', 'willow2'])
  for (const value of [[], [''], ['sage', 'SAGE'], ['two words'], ['red-fox'], ['lead'], ['10'], ['café'], ['sage\u001b[0m'], ['sage\t'], ['x'.repeat(33)], Array(129).fill('sage'), 'sage', [42]]) {
    assert.throws(() => validateAgentNames(value))
  }
})

test('persisted pool is ordered, readable after reload and atomically preserved on validation failure', () => {
  const dir = directory()
  try {
    assert.deepEqual(readAgentNamePool(dir).names, [...DEFAULT_AGENT_NAMES])
    const saved = saveAgentNamePool(dir, ['Willow', 'Sage'])
    assert.equal(saved.source, 'file')
    assert.deepEqual(readAgentNamePool(dir).names, ['willow', 'sage'])
    const before = readFileSync(saved.path, 'utf8')
    assert.throws(() => saveAgentNamePool(dir, ['same', 'SAME']))
    assert.equal(readFileSync(saved.path, 'utf8'), before)
    writeFileSync(saved.path, '{')
    const invalid = readAgentNamePool(dir)
    assert.equal(invalid.source, 'invalid-file')
    assert.match(invalid.error!, /could not be loaded/)
    assert.deepEqual(invalid.names, [...DEFAULT_AGENT_NAMES])
    saveAgentNamePool(dir, DEFAULT_AGENT_NAMES)
    assert.deepEqual(readAgentNamePool(dir).names, [...DEFAULT_AGENT_NAMES])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('allocator uses ordered custom suffixes, reserves legacy and explicit names across families, and exhausts safely', () => {
  const resolve = (activeOperatorLabels: string[], names = ['sage', 'willow']) => resolveOperatorCallsign({ family: 'codex', workspaceId: 'codorq-runtime', logicalName: 'codex-codorq-200', activeOperatorLabels, namePool: names })
  assert.equal(resolve(['cl-codorq-alpha']), 'cx-codorq-sage')
  assert.equal(resolve(['cl-codorq-SAGE']), 'cx-codorq-willow')
  assert.equal(resolve(['cl-codorq-sage', 'ag-codorq-willow', 'oc-codorq-10']), 'cx-codorq-11')
  assert.equal(resolve(['ag-codorq-willow'], ['willow', 'sage']), 'cx-codorq-sage')
  assert.equal(resolveOperatorCallsign({ family: 'codex', workspaceId: 'codorq-runtime', logicalName: 'codex-codorq-200', activeOperatorLabels: [], namePool: ['willow'], preserveExplicit: true, metadata: { operatorCallsign: 'cx-codorq-1' } }), 'cx-codorq-1')
  assert.equal(resolveOperatorCallsign({ family: 'codex', workspaceId: 'codorq-runtime', logicalName: 'codex-codorq-200', metadata: { operatorCallsign: 'cx-codorq-1', operatorCallsignLiteral: true } }), 'cx-codorq-1', 'read-only history/roster resolver preserves the literal stored label')
  assert.equal(resolveOperatorCallsign({ family: 'codex', workspaceId: 'codorq-runtime', logicalName: 'codex-codorq-1' }), 'cx-codorq-alpha', 'legacy fallback mapping remains the default Greek mapping')
})

test('real registration keeps existing Greek identity and sticky custom reclaim while new services read reordered pools', async () => {
  const dir = directory(), db = await createTestMemoryDb()
  const options = { namespace: 'work', redactSensitive: false, dataDir: dir, semantic: disabled, policy: 'default' as const, sensitivity: 'private' as const, schedulerDisabled: true, backgroundTimersDisabled: true, startupSweepsDisabled: true }
  const service = new MemoryService(db, options)
  try {
    const ws = 'codorq-runtime'
    await service.upsertWorkspaceAsync({ id: ws, title: 'Names', paths: ['/tmp/names'] })
    const legacy = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'], sessionId: 'legacy' })
    assert.equal(legacy.operatorLabel, 'cl-codorq-alpha')
    saveAgentNamePool(dir, ['sage', 'willow'])
    const custom = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['dev'], sessionId: 'custom' })
    assert.equal(custom.operatorLabel, 'cx-codorq-sage')
    saveAgentNamePool(dir, ['willow', 'cedar'])
    const otherService = new MemoryService(db, { ...options })
    const next = await otherService.registerAgentInstance({ workspaceId: ws, family: 'antigravity', roles: ['qa'], sessionId: 'next' })
    assert.equal(next.operatorLabel, 'ag-codorq-willow')
    assert.equal((await service.getAgentInstanceByIdAsync(legacy.id))!.operatorLabel, legacy.operatorLabel)
    service.unregisterAgentInstance(custom.id, 'rotate')
    const reclaimed = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['dev'], sessionId: 'custom-next', metadata: { warmStartFrom: custom.id } })
    assert.equal(reclaimed.id, custom.id)
    assert.equal(reclaimed.operatorLabel, custom.operatorLabel, 'removed custom name still sticks to its reclaimed identity')
    const explicit = await service.registerAgentInstance({ workspaceId: ws, family: 'opencode', roles: ['dev'], sessionId: 'explicit', metadata: { displayName: 'oc-codorq-1' } })
    assert.equal(explicit.operatorLabel, 'oc-codorq-1')
    saveAgentNamePool(dir, ['cedar', 'sage'])
    const same = await service.registerAgentInstance({ workspaceId: ws, family: 'opencode', roles: ['dev'], sessionId: 'explicit' })
    assert.equal(same.id, explicit.id)
    assert.equal(same.operatorLabel, explicit.operatorLabel)
    saveAgentNamePool(dir, ['alpha', 'willow', 'cedar'])
    const afterLegacy = await service.registerAgentInstance({ workspaceId: ws, family: 'claude', roles: ['dev'], sessionId: 'after-legacy' })
    assert.equal(afterLegacy.operatorLabel, 'cl-codorq-cedar', 'legacy Greek and new custom holders reserve their suffixes across replaced pools')
  } finally { await db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('concurrent real registrations through two services reserve custom and exhausted suffixes across families once', async () => {
  const dir = directory(), db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, dataDir: dir, semantic: disabled, policy: 'default', sensitivity: 'private', schedulerDisabled: true, backgroundTimersDisabled: true, startupSweepsDisabled: true })
  try {
    await service.upsertWorkspaceAsync({ id: 'names', title: 'Names', paths: ['/tmp/names'] })
    saveAgentNamePool(dir, ['sage', 'willow'])
    const services = [service, new MemoryService(db, { namespace: 'work', redactSensitive: false, dataDir: dir, semantic: disabled, policy: 'default', sensitivity: 'private', schedulerDisabled: true, backgroundTimersDisabled: true, startupSweepsDisabled: true })]
    const agents = await Promise.all(Array.from({ length: 8 }, (_, i) => services[i % 2].registerAgentInstance({ workspaceId: 'names', family: ['codex', 'claude', 'antigravity', 'opencode'][i % 4], roles: ['dev'], sessionId: `concurrent-${i}` })))
    const suffixes = agents.map(a => a.operatorLabel!.split('-').pop())
    assert.equal(new Set(suffixes).size, 8)
    assert.deepEqual(suffixes, ['sage', 'willow', '10', '11', '12', '13', '14', '15'])
  } finally { await db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('legacy numeric metadata keeps its already visible Greek name when the pool changes and the session resumes', async () => {
  const dir = directory(), db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', dataDir: dir, semantic: disabled, schedulerDisabled: true, backgroundTimersDisabled: true, startupSweepsDisabled: true })
  try {
    await service.upsertWorkspaceAsync({ id: 'legacy', title: 'Legacy names', paths: ['/tmp/legacy-names'] })
    const before = await service.registerAgentInstance({ workspaceId: 'legacy', family: 'codex', roles: ['dev'], sessionId: 'legacy-numeric' })
    const metadata: Record<string, unknown> = { ...before.metadata, operatorCallsign: 'cx-legacy-1', operatorLabel: 'cx-legacy-1' }
    delete metadata.operatorCallsignLiteral
    db.getAdapter().requireSqlite().prepare('UPDATE agent_instances SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), before.id)
    const visible = (await service.getAgentInstanceByIdAsync(before.id))!.operatorLabel
    assert.equal(visible, 'cx-legacy-alpha')
    saveAgentNamePool(dir, ['willow', 'sage'])
    const resumed = await service.registerAgentInstance({ workspaceId: 'legacy', family: 'codex', roles: ['dev'], sessionId: 'legacy-numeric' })
    assert.equal(resumed.id, before.id)
    assert.equal(resumed.operatorLabel, visible, 'migration must retain the previously resolved display name')
  } finally { await db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('pool replacement leaves task ownership, conversation lineage and trusted pane continuity intact', async () => {
  const dir = directory(), db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', dataDir: dir, semantic: disabled, schedulerDisabled: true, backgroundTimersDisabled: true, startupSweepsDisabled: true, processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader, tmuxRunner: (args) => provider.merge(args, { status: 0, stdout: '', stderr: '' }) })
  const pane = { tmuxSessionName: 'tns-private-names', tmuxWindowIndex: 1, tmuxPaneIndex: 3 }
  try {
    const workspaceId = 'continuity'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Name continuity', paths: ['/tmp/name-continuity'] })
    saveAgentNamePool(dir, ['sage', 'willow'])
    provider.declare({ id: '%900388', session: pane.tmuxSessionName, window: pane.tmuxWindowIndex, index: pane.tmuxPaneIndex, family: 'claude' })
    const before = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev', 'qa'], sessionId: 'before', ...pane, metadata: { conversationId: 'private-conversation', conversationLineage: { root: 'private-root' } } })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: before.id, sessionId: 'before', pid: process.pid, primaryPaneId: '%900388', tmuxSessionName: pane.tmuxSessionName, primaryWindowIndex: pane.tmuxWindowIndex })
    await service.createTerminalBinding({ workspaceId, agentId: before.id, sessionId: 'before', ...pane, tmuxPaneId: '%900388' })
    const conversation = { getAdapter: () => db.getAdapter() }
    await recordConversationMessagesAsync(conversation, { workspaceId, agentId: before.id, displayName: before.operatorLabel, messages: [{ sourceId: 'before-message', role: 'agent', content: 'Before pool replacement', occurredAt: '2026-10-11T10:00:00.000Z', sessionId: 'before' }] })
    const task = service.createTask({ listId: `work::workspace-${workspaceId}`, title: 'Owned task', status: 'draft', metadata: { workspaceId, assignedAgentId: before.id } })
    saveAgentNamePool(dir, ['cedar', 'maple'])
    assert.equal((await service.getAgentInstanceByIdAsync(before.id))!.operatorLabel, before.operatorLabel)
    await assert.rejects(service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'foreign', ...pane }), /already bound/)
    const resumed = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'after', metadata: { sessionStartSource: 'clear' }, ...pane })
    assert.equal(resumed.id, before.id)
    assert.equal(resumed.operatorLabel, 'cl-continui-sage')
    await recordConversationMessagesAsync(conversation, { workspaceId, agentId: resumed.id, displayName: resumed.operatorLabel, messages: [{ sourceId: 'after-message', role: 'agent', content: 'After pool replacement', occurredAt: '2026-10-11T10:01:00.000Z', sessionId: 'after' }] })
    const transcript = await listConversationMessagesAsync(conversation, { workspaceId, agentId: before.id })
    assert.deepEqual(transcript.messages.map(message => message.sessionId), ['before', 'after'])
    assert.deepEqual(transcript.messages.map(message => message.content), ['Before pool replacement', 'After pool replacement'])
    assert.equal((await service.getTaskByIdAsync(task.id))!.metadata?.assignedAgentId, before.id)
    assert.equal((await service.listTerminalBindings(workspaceId)).filter(binding => binding.status === 'live')[0].sessionId, 'before', 'registration alone does not replace the trusted binding')
    // Registration preserves the trusted binding; start the resumed runtime before rebinding it.
    await service.startRuntimeSessionAsync({ workspaceId, agentId: resumed.id, sessionId: 'after', pid: process.pid, primaryPaneId: '%900388', tmuxSessionName: pane.tmuxSessionName, primaryWindowIndex: pane.tmuxWindowIndex })
    await service.createTerminalBinding({ workspaceId, agentId: resumed.id, sessionId: 'after', ...pane, tmuxPaneId: '%900388' })
    const live = (await service.listTerminalBindings(workspaceId)).filter(binding => binding.status === 'live')
    assert.equal(live.length, 1)
    assert.equal(live[0].agentId, before.id)
    assert.equal(live[0].sessionId, 'after')
  } finally { await db.close(); rmSync(dir, { recursive: true, force: true }) }
})
