import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// Task fc02429e: two guard gaps around independent decisions.
// 1. A finding decision (status, blocking, severity, category) by the task's own implementer was
//    refused only for a rotated identity; the unrotated implementer could resolve the reviewer's finding.
// 2. blocked -> tested, the QA recovery of task 716c7a77, skipped the replacement-lineage QA check
//    that qa_failed -> tested runs for the same actor.

async function withService(dbEngine: 'sqlite' | 'postgres', run: (service: MemoryService) => Promise<void>) {
  const db = await createTestMemoryDb({ dbEngine })
  try {
    await run(new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true }))
  } finally {
    await db.close()
  }
}

async function workspace(service: MemoryService, dbEngine: string, paths: string[] = []) {
  const workspaceId = `gaps-${dbEngine}-${randomUUID().slice(0, 8)}`
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Independence gaps fixture', paths: paths.length ? paths : [`/tmp/${workspaceId}`] })
  const register = async (roles: string[]) => {
    const agent = await service.registerAgentInstance({ workspaceId, family: 'human', roles: roles as any })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `fixture-${agent.id}` })
    return agent
  }
  return { workspaceId, listId: `work::workspace-${workspaceId}`, register }
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: only an independent agent decides a review finding on a task, never its implementer`, () => withService(dbEngine, async (service) => {
    const { workspaceId, listId, register } = await workspace(service, dbEngine)
    const lead = await register(['lead'])
    const reviewer = await register(['reviewer'])
    const implementer = await register(['dev', 'reviewer'])
    const task = await service.createTaskAsync({ listId, title: 'Implementation under review', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: implementer.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const finding = await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: reviewer.id, severity: 'high', category: 'bug', title: 'Real defect', detail: 'Needs a fix', blocking: true })
    const note = await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: reviewer.id, severity: 'low', category: 'docs', title: 'Lead decision', detail: 'Lead may settle it', blocking: true })
    await service.updateTaskAsync({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id, metadata: { assignedAgentId: implementer.id } })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })

    for (const decision of [{ status: 'fixed' as const }, { status: 'rejected' as const }, { blocking: false }, { severity: 'low' as const }, { category: 'docs' as const }]) {
      await assert.rejects(service.updateReviewFindingAsync({ id: finding.id, actorAgentId: implementer.id, ...decision }), /own implementation|independent/i, JSON.stringify(decision))
    }
    const unchanged = (await service.listReviewFindingsAsync(workspaceId, { taskId: task.id })).find((row) => row.id === finding.id)!
    assert.deepEqual([unchanged.status, unchanged.blocking, unchanged.severity, unchanged.category], ['open', true, 'high', 'bug'], 'refused decisions change nothing')

    // The implementer still records fix evidence; the reviewer and the lead still decide.
    const appended = await service.updateReviewFindingAsync({ id: finding.id, actorAgentId: implementer.id, detail: 'Needs a fix. Fixed in the next commit; verification is the reviewer job.' })
    assert.match(appended.detail, /verification is the reviewer/)
    assert.equal((await service.updateReviewFindingAsync({ id: finding.id, actorAgentId: reviewer.id, status: 'fixed' })).status, 'fixed')
    assert.equal((await service.updateReviewFindingAsync({ id: note.id, actorAgentId: lead.id, status: 'accepted', blocking: false })).status, 'accepted')

    // A finding the implementer filed on its own task stays its own to settle.
    const ownNote = await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: implementer.id, severity: 'low', category: 'docs', title: 'Own follow-up', detail: 'Implementer note', blocking: false })
    assert.equal((await service.updateReviewFindingAsync({ id: ownNote.id, actorAgentId: implementer.id, status: 'accepted' })).status, 'accepted')
  }))

  test(`${dbEngine}: blocked -> tested runs the same replacement-lineage QA check as qa_failed -> tested`, () => withService(dbEngine, async (service) => {
    const repo = mkdtempSync(join(tmpdir(), 'gaps-repo-'))
    try {
      execFileSync('git', ['init', '-q', '-b', 'feat/gaps'], { cwd: repo })
      writeFileSync(join(repo, 'file.txt'), 'candidate\n')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'candidate'], { cwd: repo })
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim()
      const { workspaceId, listId, register } = await workspace(service, dbEngine, [repo])
      // A lead identity that implemented the task, rotated to a replacement that still holds the lead role.
      const lead = await register(['lead', 'dev'])
      const reviewer = await register(['reviewer'])
      const qa = await register(['qa'])
      const held = async (title: string) => {
        const task = await service.createTaskAsync({ listId, title, status: 'ready', actorAgentId: lead.id,
          metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: lead.id, acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { branch: 'feat/gaps', commit } } })
        await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: lead.id })
        await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: lead.id })
        await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
        await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
        await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })
        await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'fail', executedChecks: ['browser unavailable'] })
        await service.updateTaskAsync({ id: task.id, status: 'qa_failed', actorAgentId: qa.id })
        return task.id
      }
      const failedOnly = await held('Addendum after a failure')
      const blocked = await held('Recovery after a hold')
      await service.updateTaskAsync({ id: blocked, status: 'blocked', actorAgentId: lead.id })

      const replacement = await register(['lead', 'dev'])
      await service.unregisterAgentInstanceAsync(lead.id, 'rotate', replacement.id)
      // A PASS must be recorded strictly after the failure it answers (and after the rotation's
      // assignment recovery, which re-stamps the qa_failed stage).
      await new Promise((resolve) => setTimeout(resolve, 10))
      for (const id of [failedOnly, blocked]) await service.addQaResultAsync({ workspaceId, taskId: id, agentId: qa.id, outcome: 'pass', executedChecks: ['served browser'], candidateCommit: commit })
      // The implementer's replacement cannot sign off its own work by either path.
      await assert.rejects(service.updateTaskAsync({ id: failedOnly, status: 'tested', actorAgentId: replacement.id }), /lineage|own implementation/)
      await assert.rejects(service.updateTaskAsync({ id: blocked, status: 'tested', actorAgentId: replacement.id }), /lineage|own implementation/)
      assert.equal((await service.getTaskByIdAsync(blocked))?.status, 'blocked')

      // The QA agent of the independent PASS still recovers it.
      assert.equal((await service.updateTaskAsync({ id: blocked, status: 'tested', actorAgentId: qa.id })).status, 'tested')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  }))
}
