import { spawnSync } from 'node:child_process'
import { writeFileSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from '../tests/support/memory-db.js'
import { resolveTmuxBinaryPath } from '../src/terminal/tmux-orchestrator.js'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const pid = process.pid
const sock = `/tmp/codorq-walkthrough-${pid}.sock`
const wrapper = `/tmp/tmux-wrap-${pid}.sh`

const tmuxBin = resolveTmuxBinaryPath()

function writeWrapper() {
  writeFileSync(wrapper, `#!/bin/bash\nexec "${tmuxBin}" -S "${sock}" "$@"\n`, { mode: 0o755 })
}

const semanticDisabled = {
  enabled: false,
  provider: 'local-hash' as const,
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

export async function runDisposableTmuxWalkthrough() {
  const log: string[] = []
  const record = (msg: string) => {
    console.log(msg)
    log.push(msg)
  }

  record('=== Starting Disposable Two-Agent Tmux Restart Walkthrough ===')
  record(`PID: ${pid}`)
  record(`Dedicated Isolated Socket: ${sock}`)

  writeWrapper()
  process.env.CODORQ_TMUX_BIN = wrapper

  try {
    // 1. Create Phase 1 isolated tmux session with 2 panes
    record('\n--- 1. Spawning Phase 1 Isolated Tmux Fleet ---')
    let res = spawnSync(wrapper, ['new-session', '-d', '-s', 'walkthrough-fleet', '-n', 'fleet', 'cat'])
    assert.equal(res.status, 0, `Failed to create tmux session: ${res.stderr?.toString()}`)
    res = spawnSync(wrapper, ['split-window', '-t', 'walkthrough-fleet', '-h', 'cat'])
    assert.equal(res.status, 0, `Failed to split window: ${res.stderr?.toString()}`)

    const listPanes1 = spawnSync(wrapper, ['list-panes', '-s', '-F', '#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}'])
    const paneLines1 = listPanes1.stdout.toString().trim().split('\n')
    record(`Phase 1 Panes found:\n${paneLines1.map(l => '  ' + l).join('\n')}`)
    const pane1Lead = paneLines1[0].split('\t')[0]
    const pane1Worker = paneLines1[1].split('\t')[0]
    record(`Assigned Phase 1 Lead Pane: ${pane1Lead}, Worker Pane: ${pane1Worker}`)

    // 2. Initialize disposable SQLite DB and MemoryService
    record('\n--- 2. Setting up Codorq Runtime State ---')
    const db = await createTestMemoryDb()
    const service = new MemoryService(db, {
      redactSensitive: false,
      namespace: 'work',
      policy: 'default',
      sensitivity: 'private',
      semantic: semanticDisabled
    })
    const workspaceId = `disposable-walkthrough-${pid}`
    await service.upsertWorkspace({ id: workspaceId, title: 'Disposable Walkthrough Workspace', paths: ['/tmp/disposable-walkthrough'] })
    record(`Created workspace: ${workspaceId}`)

    // 3. Register lead and worker
    record('\n--- 3. Registering Agents on Real Tmux Panes ---')
    const lead = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['lead', 'reviewer'],
      claimLeadIfMissing: true,
      metadata: { nonTerminal: false },
      primaryPaneId: pane1Lead
    })
    const leadSessionId = `sess-lead-${lead.id}`
    const leadSession = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: lead.id,
      sessionId: leadSessionId,
      primaryPaneId: pane1Lead
    })
    record(`Lead registered: id=${lead.id}, sessionId=${leadSession.sessionId}, pane=${leadSession.primaryPaneId}`)
    assert.equal(leadSession.primaryPaneId, pane1Lead)

    const worker = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      metadata: { nonTerminal: false },
      primaryPaneId: pane1Worker
    })
    const workerSessionId = `sess-worker-${worker.id}`
    const workerSession = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: worker.id,
      sessionId: workerSessionId,
      primaryPaneId: pane1Worker
    })
    record(`Worker registered: id=${worker.id}, sessionId=${workerSession.sessionId}, pane=${workerSession.primaryPaneId}`)
    assert.equal(workerSession.primaryPaneId, pane1Worker)

    // 4. Create and assign in-progress task to worker
    record('\n--- 4. Creating and Dispatching In-flight Task ---')
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Active task across planned restart',
      status: 'ready',
      actorAgentId: worker.id,
      metadata: {
        workspaceId,
        assignedAgentId: worker.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['safe recovery without task loss'],
        testPlan: ['verify assignment preserved']
      }
    })
    const inProgressTask = service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: worker.id })
    record(`Task created & assigned: id=${inProgressTask.id}, status=${inProgressTask.status}, assignee=${inProgressTask.metadata?.assignedAgentId}`)

    // Verify idle report before shutdown
    const idleBefore = await service.workspaceIdleReport(workspaceId)
    record(`Pre-shutdown idle report: busyAgents=[${idleBefore.busyAgents?.map((a: any) => a.id).join(', ')}], idleAgents=[${idleBefore.idleAgents?.map((a: any) => a.id).join(', ')}]`)
    assert.equal(idleBefore.busyAgents?.length, 1)
    assert.equal(idleBefore.busyAgents?.[0]?.id, worker.id)

    // 5. Pre-shutdown drain & checkpoints
    record('\n--- 5. Draining Workspace and Capturing Checkpoints ---')
    await service.setWorkspaceStatusAsync(workspaceId, 'draining')
    const wsDraining = await service.findWorkspaceAsync(workspaceId)
    record(`Workspace status updated to: ${wsDraining?.status}`)
    assert.equal(wsDraining?.status, 'draining')

    await service.captureCheckpoint({
      workspaceId,
      trigger: 'operator',
      actorAgentId: lead.id,
      nextSteps: ['lead pre-restart checkpoint']
    })
    await service.captureCheckpoint({
      workspaceId,
      trigger: 'operator',
      actorAgentId: worker.id,
      activeTaskId: inProgressTask.id,
      nextSteps: ['worker pre-restart checkpoint']
    })
    record('Checkpoints captured for lead and worker')

    // 6. Simulate Host Shutdown / Reboot: Kill Phase 1 Tmux Server
    record('\n--- 6. Simulating Host Shutdown (Killing Phase 1 Tmux Server) ---')
    spawnSync(wrapper, ['kill-server'])
    record('Phase 1 tmux server killed')

    // Mark sessions and bindings as lapsed/stale
    const pastTimestamp = new Date(Date.now() - 15 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ?').run(pastTimestamp, pastTimestamp)
    db.raw().prepare('UPDATE terminal_bindings SET status = ?, updated_at = ?').run('stale', pastTimestamp)

    // 7. Simulate Host Reboot: Start Phase 2 Tmux Server with New Panes
    record('\n--- 7. Simulating Host Reboot (Starting Phase 2 Tmux Server) ---')
    res = spawnSync(wrapper, ['new-session', '-d', '-s', 'walkthrough-fleet-v2', '-n', 'fleet', 'cat'])
    assert.equal(res.status, 0, `Failed to create rebooted tmux session: ${res.stderr?.toString()}`)
    res = spawnSync(wrapper, ['split-window', '-t', 'walkthrough-fleet-v2', '-h', 'cat'])
    assert.equal(res.status, 0, `Failed to split rebooted window: ${res.stderr?.toString()}`)

    const listPanes2 = spawnSync(wrapper, ['list-panes', '-s', '-F', '#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}'])
    const paneLines2 = listPanes2.stdout.toString().trim().split('\n')
    record(`Phase 2 Panes found:\n${paneLines2.map(l => '  ' + l).join('\n')}`)
    const pane2Lead = paneLines2[0].split('\t')[0]
    const pane2Worker = paneLines2[1].split('\t')[0]
    record(`Assigned Phase 2 Pane Lead: ${pane2Lead}, Worker: ${pane2Worker}`)

    // 8. Rebind Lead Pane First
    record('\n--- 8. Rebinding Lead Pane via session_start ---')
    const leadRecovered = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: lead.id,
      sessionId: leadSessionId,
      primaryPaneId: pane2Lead
    })
    record(`Lead recovered: id=${lead.id}, newPane=${leadRecovered.primaryPaneId}, status=${leadRecovered.status}`)
    assert.equal(leadRecovered.primaryPaneId, pane2Lead)
    const wsLead = await service.findWorkspaceAsync(workspaceId)
    assert.equal(wsLead?.leadAgentId, lead.id)
    record(`Lead ownership confirmed: ${wsLead?.leadAgentId}`)

    // 9. Rebind Worker Pane
    record('\n--- 9. Rebinding Worker Pane via session_start ---')
    const workerRecovered = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: worker.id,
      sessionId: workerSessionId,
      primaryPaneId: pane2Worker
    })
    record(`Worker recovered: id=${worker.id}, newPane=${workerRecovered.primaryPaneId}, status=${workerRecovered.status}`)
    assert.equal(workerRecovered.primaryPaneId, pane2Worker)

    // Verify task assignment preserved
    const taskAfter = await service.getTaskByIdAsync(inProgressTask.id)
    record(`Task verification: id=${taskAfter?.id}, status=${taskAfter?.status}, assignedAgentId=${taskAfter?.metadata?.assignedAgentId}`)
    assert.equal(taskAfter?.metadata?.assignedAgentId, worker.id)
    assert.equal(taskAfter?.status, 'in_progress')

    // 10. Negative Control: Rogue worker cannot hijack lead identity
    record('\n--- 10. Negative Control: Rogue Reclaim Rejection ---')
    const rogue = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      metadata: { warmStartFrom: lead.id, nonTerminal: false }
    })
    record(`Rogue takeover result: requested warmStartFrom=${lead.id}, granted id=${rogue.id}`)
    assert.notEqual(rogue.id, lead.id, 'Rogue agent must not hijack lead identity while lead is active')

    // 11. Resume routing and verify fleet health
    record('\n--- 11. Restoring Workspace to Active and Verifying Fleet Health ---')
    await service.setWorkspaceStatusAsync(workspaceId, 'active')
    const wsActive = await service.findWorkspaceAsync(workspaceId)
    assert.equal(wsActive?.status, 'active')

    const idleAfter = await service.workspaceIdleReport(workspaceId)
    record(`Post-recovery idle report: busyAgents=[${idleAfter.busyAgents?.map((a: any) => a.id).join(', ')}], idleAgents=[${idleAfter.idleAgents?.map((a: any) => a.id).join(', ')}]`)
    assert.equal(idleAfter.busyAgents?.length, 1)
    assert.equal(idleAfter.busyAgents?.[0]?.id, worker.id)
    assert.equal(idleAfter.idleAgents?.length, 1)
    assert.equal(idleAfter.idleAgents?.[0]?.id, lead.id)

    // Cleanup phase 2 tmux server
    spawnSync(wrapper, ['kill-server'])
    await db.close()

    record('\n=== Walkthrough Completed Successfully ===')
    return { ok: true, log }
  } finally {
    // Cleanup wrappers and sockets
    try { spawnSync(wrapper, ['kill-server']) } catch {}
    if (existsSync(sock)) try { unlinkSync(sock) } catch {}
    if (existsSync(wrapper)) try { unlinkSync(wrapper) } catch {}
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runDisposableTmuxWalkthrough().then(res => {
    console.log(`\nWalkthrough result: ${res.ok ? 'PASS' : 'FAIL'}`)
    process.exit(res.ok ? 0 : 1)
  }).catch(err => {
    console.error('Walkthrough error:', err)
    process.exit(1)
  })
}
