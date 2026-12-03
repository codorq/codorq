// Task 8dca9687. The registration guarantee the agent-register CLI relies on for an Antigravity
// conversation rotation: with the pane named, a new conversation in the same live agy client keeps
// the pane's identity instead of becoming a second transport. The CLI path itself is covered by
// tests/antigravity-rotation-cli.test.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22,
  maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}

const PANE = { tmuxSessionName: 'tns-agy-rotation', tmuxWindowIndex: 1, tmuxPaneIndex: 7 }
const PANE_ID = '%900707'
const PANE_PID = 900710
const FIRST_CONVERSATION = '1f452a92-0000-4000-8000-000000000001'
const NEXT_CONVERSATION = '723891a1-0000-4000-8000-000000000002'

function fixtureTmuxRunner(args: readonly string[]) {
  if (args[0] === 'list-panes' && args.includes(IDENTITY_PANE_FORMAT)) {
    return { status: 0, stdout: `${PANE_ID}|1|7|${PANE_PID}|0|${PANE.tmuxSessionName}\n`, stderr: '' }
  }
  if (args[0] === 'list-panes') {
    return { status: 0, stdout: `${PANE_ID}\t${PANE.tmuxSessionName}\t1\t7\tpane\t/tmp/ws\tagy\t${PANE_PID}\t0\n`, stderr: '' }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: `${PANE_PID}\n`, stderr: '' }
  if (args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: '/tmp/codorq-agy-rotation.sock\n', stderr: '' }
  if (args[0] === 'list-sessions') return { status: 0, stdout: `${Math.floor(Date.now() / 1000) - 60}\n`, stderr: '' }
  return { status: 0, stdout: '', stderr: '' }
}

// The agy client is a real live process (this runner's parent); the hook CLI runs inside it.
const CLIENT_PID = process.ppid
const rows = [
  { pid: CLIENT_PID, ppid: PANE_PID, command: 'agy' },
  { pid: process.pid, ppid: CLIENT_PID, command: 'node dist/index.js agent-register' },
  { pid: PANE_PID, ppid: 1, command: 'zsh' }
]

async function newService() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled,
    tmuxRunner: fixtureTmuxRunner,
    processLister: () => rows,
    processStartTimeReader: () => new Date(1792010000000).toISOString()
  })
  return { db, service }
}

// What the presence stage's agent-register CLI does for one conversation: register, then start
// the runtime session for that conversation id.
async function registerConversation(service: MemoryService, workspaceId: string, conversationId: string, warmStartFrom?: string) {
  const agent = await service.registerAgentInstance({
    workspaceId, family: 'antigravity', roles: ['dev'], sessionId: conversationId,
    metadata: warmStartFrom ? { warmStartFrom } : {},
    primaryPaneId: PANE_ID, ...PANE
  })
  await service.startRuntimeSessionAsync({
    workspaceId, agentId: agent.id, sessionId: agent.sessionId || conversationId, nativeSessionId: conversationId,
    primaryPaneId: PANE_ID, tmuxSessionName: PANE.tmuxSessionName, primaryWindowIndex: PANE.tmuxWindowIndex
  }, { route: 'agent' })
  return agent
}

test('a new conversation in the same live Antigravity client keeps the pane identity', async () => {
  const { db, service } = await newService()
  try {
    service.upsertWorkspace({ id: 'ws-agy-rotation', title: 'Antigravity rotation', paths: ['/tmp/ws-agy-rotation'] })
    const first = await registerConversation(service, 'ws-agy-rotation', FIRST_CONVERSATION)
    const next = await registerConversation(service, 'ws-agy-rotation', NEXT_CONVERSATION, first.id)
    assert.equal(next.id, first.id, 'the same occupant keeps its identity')
    const agents = await service.listActiveAgentInstancesAsync('ws-agy-rotation')
    assert.deepEqual(agents.map(row => row.id), [first.id], 'no duplicate identity')
  } finally {
    db.close()
  }
})
