import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'

// Task e6d54449. Live row 7fa1c0fe sits in its workspace's list (work::workspace-codorq-runtime) but
// carries no metadata.workspaceId, so the current lead's hierarchy-only reparent (c37936c0) still
// failed on its legacy Git QA round: lead governance read the workspace from metadata alone. It now
// resolves the workspace from the task's own list when metadata has none. A list naming another
// workspace, a non-lead or another lead, and any write beyond the hierarchy keys stay strict.

const legacyCandidate = { completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'fix/legacy' } }

async function setup(engine: 'sqlite' | 'postgres') {
  const db = await createTestMemoryDb(engine === 'postgres'
    ? { dbEngine: engine, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } }
    : {})
  const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true })
  const [wsA, wsB] = [`ws-legacy-scope-a-${randomUUID()}`, `ws-legacy-scope-b-${randomUUID()}`]
  for (const id of [wsA, wsB]) await service.upsertWorkspaceAsync({ id, title: id, paths: [`/tmp/${id}`] })
  const register = (workspaceId: string, family: 'claude' | 'codex', roles: string[]) =>
    service.registerAgentInstance({ workspaceId, family, roles, metadata: { nonTerminal: true } })
  const lead = await register(wsA, 'codex', ['lead'])
  const otherLead = await register(wsA, 'claude', ['lead'])
  const qa = await register(wsA, 'claude', ['qa'])
  const leadB = await register(wsB, 'codex', ['lead'])
  for (const agent of [lead, otherLead, qa, leadB]) {
    await service.startRuntimeSessionAsync({ workspaceId: agent.workspaceId, agentId: agent.id, sessionId: `sess-${agent.id}` })
  }
  await service.setWorkspaceLeadAsync({ workspaceId: wsA, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsB, agentId: leadB.id, actorAgentId: leadB.id, trigger: 'manual', leadState: 'locked' })

  const create = (workspaceId: string, title: string, metadata: Record<string, unknown>) => service.createTaskAsync({
    listId: `work::workspace-${workspaceId}`, title, status: 'ready', actorAgent: 'claude',
    metadata: { workspaceId, acceptanceCriteria: ['ok'], testPlan: ['ok'], ...metadata }
  })
  // Fixture rows reproduce the legacy shape the API no longer creates: a Git QA round with no
  // review-approved snapshot and no metadata.workspaceId, in its workspace's own list.
  const makeLegacy = async (id: string) => {
    const read = async () => engine === 'postgres'
      ? (await db.getAdapter().requirePostgres().query<{ metadata_json: string }>('SELECT metadata_json FROM tasks WHERE id = $1', [id])).rows[0]
      : db.raw().prepare('SELECT metadata_json FROM tasks WHERE id = ?').get(id) as { metadata_json: string }
    const metadata = JSON.parse((await read()).metadata_json)
    delete metadata.workspaceId
    delete metadata.reviewedCandidate
    if (engine === 'postgres') {
      await db.getAdapter().requirePostgres().query('UPDATE tasks SET status = $1, metadata_json = $2 WHERE id = $3', ['ready_for_qa', JSON.stringify(metadata), id])
    } else {
      db.raw().prepare('UPDATE tasks SET status = ?, metadata_json = ? WHERE id = ?').run('ready_for_qa', JSON.stringify(metadata), id)
    }
    for (const ws of [wsA, wsB]) (service as any).invalidateCaches(ws)
  }
  const hierarchy = (parent: string) => ({ parentTaskId: parent, summaryTaskId: parent })
  const oldParent = await create(wsA, 'Old 0.5 root', { isSummaryTask: true, requiredRoles: ['dev'] })
  const triage = await create(wsA, '1.0 carry triage', { isSummaryTask: true, requiredRoles: ['dev'] })
  const legacy = async (workspaceId: string, title: string) => {
    const parent = workspaceId === wsA ? oldParent.id : (await create(wsB, 'B root', { isSummaryTask: true, requiredRoles: ['dev'] })).id
    const task = await create(workspaceId, title, { requiredRoles: ['qa'], ...legacyCandidate, ...hierarchy(parent) })
    await makeLegacy(task.id)
    const before = await service.getTaskByIdAsync(task.id)
    assert.equal(before?.status, 'ready_for_qa')
    assert.equal(before?.metadata?.workspaceId, undefined, 'precondition: the legacy row has no metadata.workspaceId')
    assert.equal(before?.metadata?.reviewedCandidate, undefined, 'precondition: no review-approved snapshot')
    return task
  }
  return { db, service, wsA, wsB, lead, otherLead, qa, leadB, hierarchy, oldParent, triage, legacy }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`[${engine}] the current lead reparents a legacy row whose workspace is known only from its list (7fa1c0fe)`, async () => {
    const fx = await setup(engine)
    try {
      const writes = [
        ['async', (id: string) => fx.service.updateTaskAsync({ id, actorAgentId: fx.lead.id, metadata: fx.hierarchy(fx.triage.id) })],
        ...(engine === 'sqlite' ? [['sync', async (id: string) => fx.service.updateTask({ id, actorAgentId: fx.lead.id, metadata: fx.hierarchy(fx.triage.id) })]] as const : [])
      ] as const
      for (const [path, write] of writes) {
        const task = await fx.legacy(fx.wsA, `Legacy 7fa-shaped row (${path})`)
        await write(task.id)
        const after = await fx.service.getTaskByIdAsync(task.id)
        assert.equal(after?.metadata?.parentTaskId, fx.triage.id, `${path}: membership moved`)
        assert.equal(after?.metadata?.summaryTaskId, fx.triage.id, `${path}: membership moved`)
        assert.equal(after?.status, 'ready_for_qa', `${path}: stage unchanged`)
        assert.equal(after?.metadata?.reviewedCandidate, undefined, `${path}: no approval is backfilled`)
        assert.deepEqual(after?.metadata?.evidence, legacyCandidate.evidence, `${path}: evidence unchanged`)
      }
    } finally {
      await fx.db.close()
    }
  })

  test(`[${engine}] list-derived lead authority refuses other leads, workers, other workspaces and wider writes`, async () => {
    const fx = await setup(engine)
    try {
      const row = await fx.legacy(fx.wsA, 'Legacy row in workspace A')
      const foreign = await fx.legacy(fx.wsB, 'Legacy row in workspace B')
      const refuse = (id: string, actorAgentId: string, extra: Record<string, unknown> = {}, label = '') =>
        assert.rejects(fx.service.updateTaskAsync({ id, actorAgentId, metadata: { ...fx.hierarchy(fx.triage.id), ...extra } }),
          /review-approved candidate is incomplete/, label)

      await refuse(row.id, fx.qa.id, {}, 'a worker gains no lead authority from the list')
      await refuse(row.id, fx.otherLead.id, {}, 'a lead-role agent that is not the workspace lead gains none')
      await refuse(row.id, fx.lead.id, { handoff: 'moved' }, 'a reparent that also changes other metadata stays strict')
      await assert.rejects(fx.service.updateTaskAsync({ id: row.id, actorAgentId: fx.lead.id, status: 'qa_in_progress', metadata: fx.hierarchy(fx.triage.id) }),
        /review-approved candidate is incomplete/, 'a stage change stays guarded')
      await refuse(foreign.id, fx.lead.id, {}, "workspace A's lead has no authority over a row listed in workspace B")

      for (const id of [row.id, foreign.id]) {
        const untouched = await fx.service.getTaskByIdAsync(id)
        assert.notEqual(untouched?.metadata?.parentTaskId, fx.triage.id, 'refused writes left membership unchanged')
        assert.equal(untouched?.metadata?.reviewedCandidate, undefined, 'no approval is backfilled')
        assert.equal(untouched?.status, 'ready_for_qa')
      }
    } finally {
      await fx.db.close()
    }
  })
}
