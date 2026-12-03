import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

const NATIVE = 'd3ac2d5f-a1fb-4273-953c-ac3cd23e6bb1'
const RUNTIME = '7a150d95-b7d2-4e80-97ab-07f90d75e519'
const PANE = '%900771'
const ROOT_PID = 900770
const CALLER_PID = 900772

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'claude-capture-proof-'))
  const db = await createTestMemoryDb()
  const controls = { dead: false, unavailable: false, nativeFlag: true, callerInClient: true }
  const calls: string[][] = []
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', dataDir: root,
    tmuxRunner: args => {
      calls.push([...args])
      const stdout = args.includes('#{pane_pid}') ? String(ROOT_PID) : args.includes('#{pane_dead}') ? (controls.dead ? '1' : '0') :
        args.includes('#{pane_current_command}') ? 'claude' : `${PANE}\ttns-fixture\t0\t1\tprivate\t${root}\tclaude\t${ROOT_PID}\t${controls.dead ? '1' : '0'}`
      return { status: 0, stdout, stderr: '' }
    },
    processLister: () => {
      if (controls.unavailable) throw new Error('owned fixture cannot inspect processes')
      return [{ pid: ROOT_PID, ppid: 1, command: 'zsh' },
        { pid: process.pid, ppid: ROOT_PID, command: 'claude' + (controls.nativeFlag ? ` --resume ${NATIVE}` : '') },
        { pid: CALLER_PID, ppid: controls.callerInClient ? process.pid : ROOT_PID, command: 'node conversation-capture' }]
    }
  }))
  await service.upsertWorkspaceAsync({ id: 'capture-proof', title: 'Proof', paths: [join(root, 'subrepo')], primaryPath: root })
  const agent = await service.registerAgentInstance({ workspaceId: 'capture-proof', family: 'claude', roles: ['lead'], sessionId: RUNTIME, claimLeadIfMissing: true })
  await service.startRuntimeSessionAsync({ workspaceId: 'capture-proof', agentId: agent.id, sessionId: RUNTIME, pid: process.pid,
    primaryPaneId: PANE, tmuxSessionName: 'tns-fixture', primaryWindowIndex: 0 })
  await service.createTerminalBinding({ workspaceId: 'capture-proof', agentId: agent.id, sessionId: RUNTIME,
    tmuxSessionName: 'tns-fixture', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: PANE })
  const input = { nativeSessionId: NATIVE, projectPath: root, callerPid: CALLER_PID, tmuxPaneId: PANE }
  const snapshot = () => JSON.stringify({ agents: db.raw().prepare('SELECT * FROM agent_instances').all(), sessions: db.raw().prepare('SELECT * FROM sessions').all(), bindings: db.raw().prepare('SELECT * FROM terminal_bindings').all() })
  const close = async () => { await service.close(); rmSync(root, { recursive: true, force: true }) }
  calls.length = 0
  return { service, db, root, agent, input, snapshot, controls, calls, close }
}

test('env-less resumed Claude lead uses its existing process-proven identity without presence or heartbeat writes', async () => {
  const s = await fixture()
  try {
    const before = s.snapshot()
    const result = await s.service.resolveClaudeCaptureIdentityAsync(s.input)
    assert.deepEqual(result, { ok: true, agentId: s.agent.id, workspaceId: 'capture-proof', sessionId: RUNTIME })
    assert.equal(s.snapshot(), before)
    assert.ok(s.calls.every(call => ['display-message', 'list-panes'].includes(call[0])), 'no terminal input or mutation')
    assert.equal((await s.service.resolveClaudeCaptureIdentityAsync({ ...s.input, projectPath: join(s.root, 'subrepo/src') })).ok, true)
  } finally { await s.close() }
})

for (const scenario of ['dead pane', 'unreadable processes', 'unverified native session', 'outside client', 'stale agent hint', 'foreign workspace', 'missing pid', 'inactive session', 'replaced binding', 'foreign claim'] as const) {
  test(`Claude capture refuses ${scenario} without borrowing a focused pane or changing identity`, async () => {
    const s = await fixture()
    const originalStateDir = process.env.CODORQ_CHANNEL_STATE_DIR
    try {
      const input = { ...s.input }
      if (scenario === 'dead pane') s.controls.dead = true
      if (scenario === 'unreadable processes') s.controls.unavailable = true
      if (scenario === 'unverified native session') s.controls.nativeFlag = false
      if (scenario === 'outside client') s.controls.callerInClient = false
      if (scenario === 'stale agent hint') Object.assign(input, { expectedAgentId: 'other-agent' })
      if (scenario === 'foreign workspace') input.projectPath = s.root + '-sibling'
      if (scenario === 'missing pid') s.db.raw().prepare('UPDATE sessions SET pid = NULL WHERE id = ?').run(RUNTIME)
      if (scenario === 'inactive session') s.db.raw().prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(RUNTIME)
      if (scenario === 'replaced binding') s.db.raw().prepare("UPDATE terminal_bindings SET status = 'replaced' WHERE agent_id = ?").run(s.agent.id)
      if (scenario === 'foreign claim') {
        process.env.CODORQ_CHANNEL_STATE_DIR = join(s.root, 'channel-state')
        mkdirSync(join(s.root, 'channel-state'))
        writeFileSync(join(s.root, 'channel-state/claude-foreign.json'), JSON.stringify({ agentId: 'foreign-agent', sessionId: 'foreign', workspaceId: 'capture-proof', tmuxPane: PANE }))
      }
      const before = s.snapshot()
      assert.equal((await s.service.resolveClaudeCaptureIdentityAsync(input)).ok, false)
      assert.equal(s.snapshot(), before)
    } finally {
      if (originalStateDir === undefined) delete process.env.CODORQ_CHANNEL_STATE_DIR
      else process.env.CODORQ_CHANNEL_STATE_DIR = originalStateDir
      await s.close()
    }
  })
}

test('Claude capture refuses a binding that rotates during read-only verification', async () => {
  const s = await fixture()
  try {
    const original = s.service.getTerminalBinding.bind(s.service)
    s.service.getTerminalBinding = async (...args) => {
      const binding = await original(...args)
      return binding ? { ...binding, tmuxPaneId: '%900999' } : binding
    }
    assert.deepEqual(await s.service.resolveClaudeCaptureIdentityAsync(s.input), { ok: false, reason: 'capture_binding_changed' })
  } finally { await s.close() }
})
