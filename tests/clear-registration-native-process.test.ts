// Task 6ca9242e: after /clear, Claude keeps its process (launched with --resume <old id>) and only
// the hook session id rotates. Registration for that fresh conversation must bind once through
// verified pane/process/family evidence instead of refusing because the process argv still names
// the pre-clear conversation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const PANE = { tmuxSessionName: 'tns-clear-native', tmuxWindowIndex: 1, tmuxPaneIndex: 5 }
const PANE_ID = '%900505'
const PANE_PID = 900510
const NATIVE_BEFORE_CLEAR = '7d4225d8-0000-4000-8000-000000000001'
const HOOK_AFTER_CLEAR = '77d15d02-0000-4000-8000-000000000002'

function fixtureTmuxRunner(args: readonly string[]) {
  if (args[0] === 'list-panes' && args.includes(IDENTITY_PANE_FORMAT)) {
    return { status: 0, stdout: `${PANE_ID}|1|5|${PANE_PID}|0|${PANE.tmuxSessionName}\n`, stderr: '' }
  }
  if (args[0] === 'list-panes') {
    return { status: 0, stdout: `${PANE_ID}\t${PANE.tmuxSessionName}\t1\t5\tpane\t/tmp/ws\tclaude\t${PANE_PID}\t0\n`, stderr: '' }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: `${PANE_PID}\n`, stderr: '' }
  if (args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: '/tmp/codorq-clear-native.sock\n', stderr: '' }
  if (args[0] === 'list-sessions') return { status: 0, stdout: `${Math.floor(Date.now() / 1000) - 60}\n`, stderr: '' }
  return { status: 0, stdout: '', stderr: '' }
}

type ProcessRow = { pid: number; ppid: number; command: string }

// The provider is a real live process (this runner's parent) and the registering CLI (this test
// process) runs inside it, as the SessionStart hook's agent-register does.
const PROVIDER_PID = process.ppid
const CALLER_PID = process.pid
const resumedClaude = `claude --resume ${NATIVE_BEFORE_CLEAR}`
const insideProvider = (command = resumedClaude): ProcessRow[] => [
  { pid: PROVIDER_PID, ppid: PANE_PID, command },
  { pid: CALLER_PID, ppid: PROVIDER_PID, command: 'node dist/index.js agent-register' },
  { pid: PANE_PID, ppid: 1, command: 'zsh' }
]

async function newService(rows: ProcessRow[]) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    tmuxRunner: fixtureTmuxRunner,
    processLister: () => rows,
    processStartTimeReader: () => new Date(1792010000000).toISOString()
  })
  return { db, service }
}

// Mirrors the agent-register CLI that the SessionStart hook runs after /clear: register, then
// start the runtime session for the hook's new conversation id.
async function registerLikeHook(service: MemoryService, workspaceId: string, options: { callerPid?: number } = { callerPid: CALLER_PID }) {
  service.upsertWorkspace({ id: workspaceId, title: 'Clear native process', paths: [`/tmp/${workspaceId}`] })
  const agent = await service.registerAgentInstance({
    workspaceId,
    family: 'claude',
    roles: ['dev'],
    sessionId: HOOK_AFTER_CLEAR,
    metadata: { sessionStartSource: 'clear' },
    primaryPaneId: PANE_ID,
    ...PANE
  })
  const start = () => service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agent.id,
    sessionId: agent.sessionId || HOOK_AFTER_CLEAR,
    nativeSessionId: HOOK_AFTER_CLEAR,
    primaryPaneId: PANE_ID,
    tmuxSessionName: PANE.tmuxSessionName,
    primaryWindowIndex: PANE.tmuxWindowIndex
  }, { route: 'agent' }, options)
  return { agent, start }
}

const REFUSAL = /Provider family\/session process provenance does not match the pane; nothing was rebound/

test('after /clear the hook conversation binds once to the resumed process the caller runs inside', async () => {
  const { db, service } = await newService(insideProvider())
  try {
    const { agent, start } = await registerLikeHook(service, 'ws-clear-native')
    const session = await start()
    assert.equal(session.sessionId, HOOK_AFTER_CLEAR)
    assert.equal(session.nativeSessionId, HOOK_AFTER_CLEAR, 'the new conversation is recorded, not the stale argv id')
    assert.equal(session.providerProcessSessionId, NATIVE_BEFORE_CLEAR, 'the launch argv id stays as provider process evidence')
    assert.equal(session.pid, PROVIDER_PID)
    assert.equal(session.primaryPaneId, PANE_ID)
    const agents = await service.listActiveAgentInstancesAsync('ws-clear-native')
    assert.deepEqual(agents.map((row) => row.id), [agent.id], 'one identity, no duplicate')
  } finally {
    db.close()
  }
})

test('without the in-process caller capability the stale argv id still refuses the bind', async () => {
  const { db, service } = await newService(insideProvider())
  try {
    const { start } = await registerLikeHook(service, 'ws-clear-no-caller', {})
    await assert.rejects(start(), REFUSAL)
  } finally {
    db.close()
  }
})

test('a caller outside the pane owner process cannot bind a different conversation to it', async () => {
  const { db, service } = await newService([
    { pid: PROVIDER_PID, ppid: PANE_PID, command: resumedClaude },
    { pid: CALLER_PID, ppid: PANE_PID, command: 'node dist/index.js agent-register' },
    { pid: PANE_PID, ppid: 1, command: 'zsh' }
  ])
  try {
    const { start } = await registerLikeHook(service, 'ws-clear-sibling')
    await assert.rejects(start(), REFUSAL)
  } finally {
    db.close()
  }
})

test('the caller capability never crosses provider families', async () => {
  const { db, service } = await newService(insideProvider(`codex resume ${NATIVE_BEFORE_CLEAR}`))
  try {
    service.upsertWorkspace({ id: 'ws-clear-family', title: 'Family', paths: ['/tmp/ws-clear-family'] })
    await assert.rejects(registerLikeHook(service, 'ws-clear-family').then(({ start }) => start()), /provenance/)
  } finally {
    db.close()
  }
})

test('two provider processes in the pane leave no single owner to bind', async () => {
  const { db, service } = await newService([
    ...insideProvider(),
    { pid: 900599, ppid: PANE_PID, command: 'claude --resume someone-else' }
  ])
  try {
    await assert.rejects(registerLikeHook(service, 'ws-clear-two-owners').then(({ start }) => start()), /provenance/)
  } finally {
    db.close()
  }
})

test('the caller capability is Claude-only: a resumed Codex owner still needs its exact native id', async () => {
  const { db, service } = await newService(insideProvider(`codex resume ${NATIVE_BEFORE_CLEAR}`))
  try {
    const workspaceId = 'ws-clear-codex-same-family'
    service.upsertWorkspace({ id: workspaceId, title: 'Codex same family', paths: [`/tmp/${workspaceId}`] })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['dev'],
      sessionId: HOOK_AFTER_CLEAR,
      metadata: { sessionStartSource: 'clear' },
      primaryPaneId: PANE_ID,
      ...PANE
    })
    await assert.rejects(service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: agent.sessionId || HOOK_AFTER_CLEAR,
      nativeSessionId: HOOK_AFTER_CLEAR,
      primaryPaneId: PANE_ID,
      tmuxSessionName: PANE.tmuxSessionName,
      primaryWindowIndex: PANE.tmuxWindowIndex
    }, { route: 'agent' }, { callerPid: CALLER_PID }), REFUSAL)
  } finally {
    db.close()
  }
})
