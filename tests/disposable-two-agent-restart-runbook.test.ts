import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../src/core/service.js'
import { startWebServer } from '../src/web/server.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')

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

async function setup() {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([
    { id: '%900101', session: 'tns-walkthrough-fleet', window: 1, index: 1, family: 'codex' },
    { id: '%900102', session: 'tns-walkthrough-fleet', window: 1, index: 2, family: 'claude' }
  ])
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args: readonly string[]) => provider.merge(args, (() => {
      if (args[0] === 'list-panes') {
        const stdout = [
          '%900101\ttns-walkthrough-fleet\t1\t1\tcx-codorq-lead\t/tmp\tnode',
          '%900102\ttns-walkthrough-fleet\t1\t2\tcl-codorq-worker\t/tmp\tnode',
          '%900201\ttns-walkthrough-fleet\t1\t1\tcx-codorq-lead\t/tmp\tnode',
          '%900202\ttns-walkthrough-fleet\t1\t2\tcl-codorq-worker\t/tmp\tnode'
        ].join('\n') + '\n'
        return { status: 0, stdout, stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    })())
  })
  const workspaceId = `ws-restart-${Math.random().toString(36).slice(2)}`
  await service.upsertWorkspace({ id: workspaceId, title: 'Disposable Restart Test', paths: ['/tmp/disposable-restart'] })
  return { db, service, workspaceId, provider }
}

test('planned restart runbook: two-agent lifecycle walk, rebind, task preservation, and negative controls', async () => {
  const { db, service, workspaceId, provider } = await setup()
  try {
    // 1. Register roster while active: 1 lead (codex), 1 worker (claude)
    const lead = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['lead', 'reviewer'],
      claimLeadIfMissing: true,
      metadata: { nonTerminal: true }
    })
    const leadSessionId = `sess-lead-${lead.id}`
    const leadSession = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: lead.id,
      sessionId: leadSessionId,
      primaryPaneId: '%900101'
    })
    assert.equal(leadSession.primaryPaneId, '%900101')
    assert.equal(leadSession.sessionId, leadSessionId)

    const worker = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      metadata: { nonTerminal: true }
    })
    const workerSessionId = `sess-worker-${worker.id}`
    const workerSession = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: worker.id,
      sessionId: workerSessionId,
      primaryPaneId: '%900102'
    })
    assert.equal(workerSession.primaryPaneId, '%900102')
    assert.equal(workerSession.sessionId, workerSessionId)

    // Verify HTTP endpoints for session lookup before shutdown:
    // GET /api/workspaces/sessions?workspaceId=<wsId> and GET /api/workspaces/agents?namespace=work
    const webServer = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
    try {
      const resSessions = await fetch(`http://${webServer.host}:${webServer.port}/api/workspaces/sessions?workspaceId=${workspaceId}`)
      assert.equal(resSessions.status, 200)
      const dataSessions = await resSessions.json() as { ok: boolean; sessions: Array<{ agentId: string; sessionId?: string; isLead?: boolean }> }
      assert.equal(dataSessions.ok, true)
      assert.ok(Array.isArray(dataSessions.sessions))
      const leadEntry = dataSessions.sessions.find((s) => s.agentId === lead.id)
      const workerEntry = dataSessions.sessions.find((s) => s.agentId === worker.id)
      assert.equal(leadEntry?.sessionId, leadSessionId)
      assert.equal(workerEntry?.sessionId, workerSessionId)
      assert.equal(leadEntry?.isLead, true)

      const resAgents = await fetch(`http://${webServer.host}:${webServer.port}/api/workspaces/agents?namespace=work`)
      assert.equal(resAgents.status, 200)
      const dataAgents = await resAgents.json() as { ok: boolean; agents: Array<{ id: string; sessionId?: string }> }
      assert.equal(dataAgents.ok, true)
      assert.ok(Array.isArray(dataAgents.agents))
      const leadAgent = dataAgents.agents.find((a) => a.id === lead.id)
      const workerAgent = dataAgents.agents.find((a) => a.id === worker.id)
      assert.equal(leadAgent?.sessionId, leadSessionId)
      assert.equal(workerAgent?.sessionId, workerSessionId)
    } finally {
      await webServer.close()
    }

    // 2. Assign in-progress task to worker
    const createdTask = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'In-flight task during planned restart',
      status: 'ready',
      actorAgentId: worker.id,
      metadata: {
        workspaceId,
        assignedAgentId: worker.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['safe recovery'],
        testPlan: ['rebind verification']
      }
    })
    const task = service.updateTask({ id: createdTask.id, status: 'in_progress', actorAgentId: worker.id })
    assert.equal(task.metadata?.assignedAgentId, worker.id)
    assert.equal(task.status, 'in_progress')

    // Verify active fleet state before shutdown: worker is busy, lead is idle
    const idleReportActive = await service.workspaceIdleReport(workspaceId)
    assert.ok(idleReportActive.busyAgents?.some((a) => a.id === worker.id))
    assert.ok(idleReportActive.idleAgents?.some((a) => a.id === lead.id))

    // 3. Pre-shutdown: drain workspace to halt new dispatch
    await service.setWorkspaceStatusAsync(workspaceId, 'draining')
    const wsDraining = await service.findWorkspaceAsync(workspaceId)
    assert.equal(wsDraining?.status, 'draining')

    // Checkpoints and maintenance mode verification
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
      activeTaskId: task.id,
      nextSteps: ['worker pre-restart checkpoint']
    })

    const idleReportDraining = await service.workspaceIdleReport(workspaceId)
    assert.equal(idleReportDraining.maintenanceMode?.status, 'draining')
    assert.ok(idleReportDraining.nonDispatchableDiagnostics?.some((d) => d.agentId === worker.id && d.reason === 'paused'))
    assert.ok(idleReportDraining.nonDispatchableDiagnostics?.some((d) => d.agentId === lead.id && d.reason === 'paused'))

    // Simulate host shutdown & reboot: session heartbeats lapse past LIVE_AGENT_REBIND_TTL_MS
    const pastTimestamp = new Date(Date.now() - 15 * 60 * 1000).toISOString()
    db.raw().prepare('UPDATE sessions SET last_heartbeat_at = ?, updated_at = ?').run(pastTimestamp, pastTimestamp)
    db.raw().prepare('UPDATE terminal_bindings SET status = ?, updated_at = ?').run('stale', pastTimestamp)

    // 4. Post-restart recovery: New panes are %900201 (lead) and %900202 (worker)
    provider.retire('%900101')
    provider.retire('%900102')
    provider.declare({ id: '%900201', session: 'tns-walkthrough-fleet', window: 1, index: 1, family: 'codex' })
    provider.declare({ id: '%900202', session: 'tns-walkthrough-fleet', window: 1, index: 2, family: 'claude' })
    // Step 4 of runbook: Lead pane recovers first
    const leadRecovered = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: lead.id,
      sessionId: leadSessionId,
      primaryPaneId: '%900201'
    })
    assert.equal(leadRecovered.primaryPaneId, '%900201')
    const wsLead = await service.findWorkspaceAsync(workspaceId)
    assert.equal(wsLead?.leadAgentId, lead.id)

    // Step 5 of runbook: Worker pane recovers from inside worker pane
    // Case A: direct session_start recovery with known session id and new pane
    const workerRecovered = await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: worker.id,
      sessionId: workerSessionId,
      primaryPaneId: '%900202'
    })
    assert.equal(workerRecovered.primaryPaneId, '%900202')

    // Verify task is still assigned to worker
    const taskAfterRebind = await service.getTaskByIdAsync(task.id)
    assert.equal(taskAfterRebind?.metadata?.assignedAgentId, worker.id)
    assert.equal(taskAfterRebind?.status, 'in_progress')

    // Case B: Stranded pane recovery where session had expired - re-register with warmStartFrom
    const strandedWorker = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer'],
      metadata: { warmStartFrom: worker.id, nonTerminal: true },
      primaryPaneId: '%900202'
    })
    assert.equal(strandedWorker.id, worker.id)

    // 5. Negative control: worker pane must not take over lead identity
    const rogueTakeover = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev'],
      metadata: { warmStartFrom: lead.id, nonTerminal: true }
    })
    // Cannot silently take over lead identity while lead is live
    assert.notEqual(rogueTakeover.id, lead.id)

    // 6. Post-recovery fleet check & resume routing
    await service.setWorkspaceStatusAsync(workspaceId, 'active')
    const wsActive = await service.findWorkspaceAsync(workspaceId)
    assert.equal(wsActive?.status, 'active')

    const idleReportAfter = await service.workspaceIdleReport(workspaceId)
    assert.ok(idleReportAfter.busyAgents?.some((a) => a.id === worker.id))
    assert.ok(idleReportAfter.idleAgents?.some((a) => a.id === lead.id))
  } finally {
    await db.close()
  }
})

test('runbook documentation contract: verifies shipped UI locations and valid tool schemas', () => {
  const manual = readFileSync(join(repoRoot, 'docs/user/USER_MANUAL.md'), 'utf-8')

  // Asserts actual shipped Cockpit UI navigation for session lookup
  assert.match(manual, /Workspaces[\s\S]*Terminal Sessions/)
  assert.match(manual, /Agents[\s\S]*Agent Inspector[\s\S]*Terminal Binding/)

  // Asserts source-verified HTTP endpoints for session lookup
  assert.match(manual, /GET \/api\/workspaces\/sessions\?workspaceId=/)
  assert.match(manual, /GET \/api\/workspaces\/agents\?namespace=work/)

  // Asserts distinction between full un-truncated sessionId and 8-character prefix badge
  assert.match(manual, /8-character session prefix|8-character prefix/i)

  // Asserts absence of invented/fictitious UI locations or nonexistent tool outputs/routes
  assert.doesNotMatch(manual, /Admin\s*→\s*Sessions/)
  assert.doesNotMatch(manual, /Observability\s*→\s*Fleet Presence/)
  assert.doesNotMatch(manual, /workspace_idle_report.*runtime session id/)
  assert.doesNotMatch(manual, /GET \/api\/workspaces\b[^\/]/)
  assert.doesNotMatch(manual, /GET \/api\/agents\b/)

  const restart = manual.split('#### After startup')[1]?.split('\n## Good Operating Practice')[0] ?? ''
  assert.match(restart, /installed family\s+skill and the existing Codorq runtime session id/)
  assert.match(restart, /TOOLS_REFERENCE\.md#identity_adopt/)
  assert.match(restart, /Only the explicit\s+`identity_continuity_unrecoverable` result permits one replacement registration/)
  assert.doesNotMatch(restart, /\/\/ (?:agent_register|session_start)|"priorAgentId"/)

  // Asserts exact MCP receipt properties documented for session lookup
  assert.match(manual, /session_start` \(`session\.sessionId`\)/)
  assert.match(manual, /agent_register` \(top-level `sessionId`\)/)
  assert.doesNotMatch(manual, /session\.id/)
  assert.doesNotMatch(manual, /agent\.sessionId/)

  // Source-linked MCP receipt shape assertions:
  const serverSrc = readFileSync(join(repoRoot, 'src/mcp/server.ts'), 'utf-8')
  assert.match(serverSrc, /sessionId:\s*session\.sessionId/)
  assert.match(serverSrc, /sessionId:\s*registeredSession\?\.sessionId\s*\|\|\s*agent\.sessionId/)

  // Source-linked UI contract assertions:
  // WorkspacesTab renders full un-truncated session.sessionId
  const workspacesTabSrc = readFileSync(join(repoRoot, 'web/src/WorkspacesTab.tsx'), 'utf-8')
  assert.match(workspacesTabSrc, /\{session\.sessionId\s*\|\|\s*'No linked session yet'\}/)

  // AgentRosterRow renders the 8-character prefix badge
  const agentRosterRowSrc = readFileSync(join(repoRoot, 'web/src/agents/AgentRosterRow.tsx'), 'utf-8')
  assert.match(agentRosterRowSrc, /binding\.sessionId\.slice\(0,\s*8\)/)

  // AgentInspectorPanel renders the full session id in the Terminal Binding input
  const agentInspectorSrc = readFileSync(join(repoRoot, 'web/src/agents/AgentInspectorPanel.tsx'), 'utf-8')
  assert.match(agentInspectorSrc, /<input value=\{bindingDraft\.sessionId\}/)
})
