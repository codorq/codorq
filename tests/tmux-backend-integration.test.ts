import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  SessionController,
  SessionStartInput,
  TmuxBackend,
  buildTmuxSessionName
} from '../src/execution/session-controller.js'

const tmuxAvailable = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0
const SKIP = { skip: tmuxAvailable ? false : 'tmux not available on this host' }

const SLUG = 'codorqtest'

function uniqueSessionId(): string {
  return `it-${randomUUID().slice(0, 8)}`
}

function killTmuxSession(name: string): void {
  spawnSync('tmux', ['kill-session', '-t', name], { stdio: 'ignore' })
}

function tmuxHasSession(name: string): boolean {
  return spawnSync('tmux', ['has-session', '-t', name], { stdio: 'ignore' }).status === 0
}

function startInput(overrides: Partial<SessionStartInput> = {}): SessionStartInput {
  const sessionId = overrides.sessionId ?? uniqueSessionId()
  return {
    workspaceId: 'ws-it',
    workspaceSlug: SLUG,
    agentId: 'agent-it',
    sessionId,
    hostId: hostname(),
    cwd: '/tmp',
    command: 'sh',
    args: ['-c', 'while true; do sleep 1; done'],
    env: {},
    ...overrides
  }
}

test('TmuxBackend.start creates a real tmux session and end kills it', SKIP, async () => {
  const backend = new TmuxBackend()
  const input = startInput()
  const expectedName = buildTmuxSessionName(input.workspaceSlug, input.sessionId)
  try {
    const meta = await backend.start(input)
    assert.equal(meta.backend, 'tmux')
    assert.equal(meta.sessionId, input.sessionId)
    assert.equal(meta.tmuxSessionName, expectedName, 'tmuxSessionName must match deterministic format')
    assert.ok(tmuxHasSession(expectedName), 'tmux session must exist after start')

    await backend.end(input.sessionId, input.workspaceSlug)
    assert.ok(!tmuxHasSession(expectedName), 'tmux session must be gone after end')
  } finally {
    killTmuxSession(expectedName)
  }
})

test('TmuxBackend.start is idempotent: second start does not create a duplicate', SKIP, async () => {
  const backend = new TmuxBackend()
  const input = startInput()
  const expectedName = buildTmuxSessionName(input.workspaceSlug, input.sessionId)
  try {
    await backend.start(input)
    assert.ok(tmuxHasSession(expectedName))

    const second = await backend.start(input)
    assert.equal(second.tmuxSessionName, expectedName)

    const list = spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { stdio: ['ignore', 'pipe', 'ignore'] })
    const count = (list.stdout?.toString() ?? '')
      .trim()
      .split('\n')
      .filter((n) => n === expectedName).length
    assert.equal(count, 1, 'idempotent start must not produce a second tmux session')
  } finally {
    killTmuxSession(expectedName)
  }
})

test('TmuxBackend.attachOrRebind reports primary pane metadata for a live session', SKIP, async () => {
  const backend = new TmuxBackend()
  const input = startInput()
  const expectedName = buildTmuxSessionName(input.workspaceSlug, input.sessionId)
  try {
    await backend.start(input)
    const meta = await backend.attachOrRebind(input.sessionId, input.workspaceSlug)
    assert.equal(meta.tmuxSessionName, expectedName)
    assert.equal(typeof meta.primaryWindowIndex, 'number')
    assert.ok(meta.primaryPaneId?.startsWith('%'), `expected pane id like %N, got ${meta.primaryPaneId}`)
  } finally {
    killTmuxSession(expectedName)
  }
})

test('TmuxBackend.attachOrRebind throws when the tmux session is missing', SKIP, async () => {
  const backend = new TmuxBackend()
  const sessionId = uniqueSessionId()
  await assert.rejects(
    () => backend.attachOrRebind(sessionId, SLUG),
    /Tmux session not found or unreachable/
  )
})

test('TmuxBackend.verify reflects live then dead', SKIP, async () => {
  const backend = new TmuxBackend()
  const input = startInput()
  const expectedName = buildTmuxSessionName(input.workspaceSlug, input.sessionId)
  try {
    await backend.start(input)
    assert.equal(await backend.verify(input.sessionId, input.workspaceSlug), true)
    await backend.end(input.sessionId, input.workspaceSlug)
    assert.equal(await backend.verify(input.sessionId, input.workspaceSlug), false)
  } finally {
    killTmuxSession(expectedName)
  }
})

test('TmuxBackend.end is idempotent on a missing session', SKIP, async () => {
  const backend = new TmuxBackend()
  const sessionId = uniqueSessionId()
  await backend.end(sessionId, SLUG)
  await backend.end(sessionId, SLUG)
})

test('TmuxBackend.detach is idempotent on a missing session', SKIP, async () => {
  const backend = new TmuxBackend()
  const sessionId = uniqueSessionId()
  await backend.detach(sessionId, SLUG)
})

test('TmuxBackend.reapOrphans preserves legacy session whose env was never stamped', SKIP, async () => {
  const backend = new TmuxBackend()
  const input = startInput()
  const expectedName = buildTmuxSessionName(input.workspaceSlug, input.sessionId)
  try {
    await backend.start(input)
    assert.ok(tmuxHasSession(expectedName))

    spawnSync('tmux', ['set-environment', '-t', expectedName, '-u', 'CODORQ_SESSION_ID'], { stdio: 'ignore' })

    const result = backend.reapOrphans([
      { sessionId: input.sessionId, workspaceSlug: input.workspaceSlug }
    ])

    assert.ok(tmuxHasSession(expectedName), 'reaper must not kill legacy session whose name matches a known record')
    assert.deepEqual(result.killedTmuxSessions, [], 'no tmux sessions should have been killed')
    assert.deepEqual(result.missingTmuxForRecord, [], 'name match must satisfy known-record presence')
  } finally {
    killTmuxSession(expectedName)
  }
})

test('TmuxBackend.reapOrphans kills codorq-prefixed sessions unknown to the controller', SKIP, async () => {
  const backend = new TmuxBackend()
  const orphanInput = startInput()
  const orphanName = buildTmuxSessionName(orphanInput.workspaceSlug, orphanInput.sessionId)
  try {
    await backend.start(orphanInput)
    assert.ok(tmuxHasSession(orphanName))

    const result = backend.reapOrphans([])

    assert.ok(!tmuxHasSession(orphanName), 'unknown codorq tmux session must be killed')
    assert.ok(result.killedTmuxSessions.includes(orphanName))
  } finally {
    killTmuxSession(orphanName)
  }
})

test('SessionController + TmuxBackend: full lifecycle against real tmux', SKIP, async () => {
  const controller = new SessionController(new TmuxBackend())
  const input = startInput()
  const expectedName = buildTmuxSessionName(input.workspaceSlug, input.sessionId)
  try {
    const started = await controller.start(input)
    assert.equal(started.state, 'active')
    assert.equal(started.tmuxSessionName, expectedName)
    assert.ok(tmuxHasSession(expectedName))

    const detached = await controller.detach(input.sessionId)
    assert.equal(detached.state, 'detached')
    assert.ok(tmuxHasSession(expectedName), 'detach must not kill the tmux session')

    const reattached = await controller.attachOrRebind(input.sessionId)
    assert.equal(reattached.state, 'active')
    assert.equal(reattached.tmuxSessionName, expectedName)
    assert.equal(reattached.agentId, input.agentId, 'controller must preserve agentId across rebind')
    assert.equal(reattached.createdAt, started.createdAt, 'controller must preserve createdAt across rebind')

    await controller.end(input.sessionId)
    assert.equal(controller.get(input.sessionId), undefined)
    assert.ok(!tmuxHasSession(expectedName), 'end must kill the tmux session')
  } finally {
    killTmuxSession(expectedName)
  }
})
