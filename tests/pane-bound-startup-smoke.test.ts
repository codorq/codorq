import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { setTimeout } from 'node:timers/promises'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { formatPaneTitle } from '../src/terminal/tmux-orchestrator.js'

// Opt-in: a private tmux server and isolated database; never the operator's runtime.
for (const shellRoot of [false, true]) test(`real tmux (${shellRoot ? 'shell -> CLI -> caller' : 'exec CLI'}): canonical startup survives reaping and rejects a second pane owner`, {
  skip: process.env.CODORQ_TEST_REAL_TMUX !== '1', timeout: 15000
}, async () => {
  const socket = `codorq-startup-test-${process.pid}`
  const sessionName = `tns-startup-${process.pid}`
  const run = (args: readonly string[]) => {
    const result = spawnSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', timeout: 3000 })
    return { status: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' }
  }
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), tmuxRunner: run })
  try {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const cliCode = `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setTimeout(() => {}, 1500)']); console.log('PIDS='+process.pid+','+child.pid); setInterval(() => {}, 1000)`
    const command = shellRoot
      ? ['sh', '-c', `${quote(process.execPath)} -e ${quote(cliCode)} & wait`]
      : [process.execPath, '-e', 'setInterval(() => {}, 1000)']
    const started = run(['new-session', '-d', '-s', sessionName, '-P', '-F', '#{pane_id}', ...command])
    assert.equal(started.status, 0, started.stderr)
    const pane = started.stdout.trim()
    const panePid = Number(run(['display-message', '-p', '-t', pane, '#{pane_pid}']).stdout.trim())
    let canonicalPid = panePid
    let callerPid = 2147483647
    if (shellRoot) {
      let pids: RegExpMatchArray | null = null
      for (let attempt = 0; attempt < 30 && !pids; attempt++) {
        pids = run(['capture-pane', '-p', '-t', pane]).stdout.match(/PIDS=(\d+),(\d+)/)
        if (!pids) await setTimeout(50)
      }
      assert.ok(pids, 'CLI must publish its own and transient caller PID')
      canonicalPid = Number(pids[1])
      callerPid = Number(pids[2])
      assert.notEqual(canonicalPid, panePid, 'root must remain a shell')
    }
    const workspaceId = 'real-pane-startup'
    service.upsertWorkspace({ id: workspaceId, title: 'Real pane startup smoke', paths: ['/tmp/real-pane-startup'] })
    const prebound = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: 'prebound' })
    const bound = await service.startRuntimeSessionAsync({ workspaceId, agentId: prebound.id, sessionId: 'prebound', primaryPaneId: pane, pid: callerPid })
    assert.equal(bound.pid, canonicalPid)
    const heartbeat = await service.heartbeatRuntimeSessionAsync({ agentId: prebound.id, sessionId: 'prebound', pid: callerPid })
    assert.equal(heartbeat.pid, canonicalPid, 'heartbeat cannot restore transient caller PID')
    const recovered = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], primaryPaneId: pane, sessionId: 'manual-c-thread' })
    assert.equal(recovered.id, prebound.id)
    assert.equal(recovered.displayName, prebound.displayName)
    const title = formatPaneTitle({ displayName: recovered.displayName, role: 'dev' })
    assert.equal(run(['select-pane', '-t', pane, '-T', title]).status, 0)
    assert.equal(run(['display-message', '-p', '-t', pane, '#{pane_title}']).stdout.trim(), title)
    const work = await service.workspaceMyWork(workspaceId, recovered.id)
    assert.equal(work.ok, true, JSON.stringify(work))
    await setTimeout(shellRoot ? 1700 : 1200)
    if (shellRoot) assert.throws(() => process.kill(callerPid, 0), 'caller exits while the CLI stays alive')
    await service.expireStaleAgents(workspaceId)
    assert.equal((await service.workspaceMyWork(workspaceId, recovered.id)).ok, true)
    const intruder = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'intruder' })
    await assert.rejects(service.startRuntimeSessionAsync({ workspaceId, agentId: intruder.id, sessionId: 'intruder', primaryPaneId: pane }), /already bound/)
    assert.equal((await service.listTerminalBindings(workspaceId)).filter((binding) => binding.status === 'live').length, 1)
  } finally {
    run(['kill-server'])
    await db.close()
  }
})
