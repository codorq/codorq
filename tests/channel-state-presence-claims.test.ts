import { providerPane } from './support/provider-pane.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { isPresenceClaimFileName } from '../src/core/channel-state-files.js'
import { isPresenceClaimFileName as isPresenceClaimFileNameMjs } from '../scripts/lib/channel-state-prune.mjs'
import { createTestMemoryDb } from './support/memory-db.js'

// Task b45211a8, live on 9c39418f: claude-model-sync wrote claude-model-<session>.json into
// channel-state, the scanner read every *.json there as a presence claim, and the scheduler saw two
// claims for each synced Claude agent, so every one became duplicate_identity and non-dispatchable.

const WS = 'ws-presence-claims'
const SESSION = 'f61bc46e-e575-471e-85e8-5226aa435f15'
const PANE = '%912001'

async function withStateDir(fn: (input: { service: MemoryService; stateDir: string; agentId: string }) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'codorq-presence-claims-'))
  const stateDir = join(root, 'channel-state')
  mkdirSync(stateDir)
  const previous = process.env.CODORQ_CHANNEL_STATE_DIR
  process.env.CODORQ_CHANNEL_STATE_DIR = stateDir
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const service = new MemoryService(db, { namespace: 'work', dataDir: root, ...providerPane(PANE, 'claude', 'tns-presence-claims') } as any)
  try {
    await service.upsertWorkspaceAsync({ id: WS, title: WS, paths: ['/tmp/ws-presence-claims'] })
    const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'claude', roles: ['dev'], sessionId: SESSION })
    await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId: SESSION, primaryPaneId: PANE, tmuxSessionName: 'tns-presence-claims', primaryWindowIndex: 0 })
    writeFileSync(join(stateDir, `claude-${SESSION}.json`), JSON.stringify({ registrationId: 'reg-1', agent: 'claude', agentId: agent.id, sessionId: SESSION, tmuxPane: PANE, workspaceId: WS }))
    writeFileSync(join(stateDir, `claude-model-${SESSION}.json`), JSON.stringify({ model: 'claude-opus-5-5', agentId: agent.id, appliedAt: new Date().toISOString() }))
    writeFileSync(join(stateDir, `claude-${SESSION}.heartbeat.live.json`), JSON.stringify({ pid: process.pid, role: 'heartbeat', registrationId: 'reg-1' }))
    writeFileSync(join(stateDir, 'binding-diagnostics.json'), JSON.stringify({ entries: [] }))
    await fn({ service, stateDir, agentId: agent.id })
  } finally {
    if (previous === undefined) delete process.env.CODORQ_CHANNEL_STATE_DIR
    else process.env.CODORQ_CHANNEL_STATE_DIR = previous
    await db.close()
    rmSync(root, { recursive: true, force: true })
  }
}

test('only presence records are channel-state claims, so a model-sync marker cannot duplicate an identity', async () => {
  await withStateDir(async ({ service, agentId }) => {
    const claims = (service as any).getActiveChannelStateFiles() as Array<{ name: string; agentId: string }>
    assert.deepEqual(claims.map((claim) => claim.name), [`claude-${SESSION}.json`])

    const { diagnostics } = await service.getDispatchableAgentsAsync(WS)
    const mine = diagnostics.filter((diagnostic: any) => diagnostic.agentId === agentId)
    assert.equal(mine.some((diagnostic: any) => diagnostic.reason === 'duplicate_identity'), false, JSON.stringify(mine))
  })
})

test('the script-side predicate matches the service predicate', () => {
  const names = [`claude-${SESSION}.json`, `codex-${SESSION}.json`, `claude-model-${SESSION}.json`, `claude-${SESSION}.inbox-poller.live.json`, 'binding-diagnostics.json', 'notes.txt']
  assert.deepEqual(names.map(isPresenceClaimFileName), [true, true, false, false, false, false])
  assert.deepEqual(names.map(isPresenceClaimFileNameMjs), names.map(isPresenceClaimFileName))
})
