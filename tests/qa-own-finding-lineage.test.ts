import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'

// Task e5d57726. An independently assigned QA agent that is itself a rotation successor filed its
// QA finding, then qa_result_add refused it: "predecessor <the same QA agent> authored or reviewed
// this task". The replacement-lineage history check read the acting agent's own finding as a
// predecessor's review. Its own events are the same-ID stage guards' business; the history check
// covers only the identities it replaced.

async function withService(dbEngine: 'sqlite' | 'postgres', run: (service: MemoryService) => Promise<void>) {
  const db = await createTestMemoryDb({ dbEngine })
  try {
    await run(new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true }))
  } finally {
    await db.close()
  }
}

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`${dbEngine}: a rotated QA agent records its result after filing its own QA finding; conflicting predecessors stay refused`, () => withService(dbEngine, async (service) => {
    const workspaceId = `qa-finding-${dbEngine}-${randomUUID().slice(0, 8)}`
    const listId = `work::workspace-${workspaceId}`
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'QA finding lineage fixture', paths: [`/tmp/${workspaceId}`] })
    const register = async (roles: string[]) => {
      const agent = await service.registerAgentInstance({ workspaceId, family: 'human', roles: roles as any })
      await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `fixture-${agent.id}` })
      return agent
    }
    const implementer = await register(['dev', 'qa'])
    const reviewer = await register(['reviewer', 'qa'])
    const qaBefore = await register(['qa'])
    const qa = await register(['qa'])
    // The QA identity is a rotation successor whose predecessor never touched the task.
    await service.unregisterAgentInstanceAsync(qaBefore.id, 'rotate', qa.id)

    const task = await service.createTaskAsync({ listId, title: 'Candidate under QA', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: implementer.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })

    await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: qa.id, severity: 'high', category: 'bug',
      title: 'QA defect', detail: 'Found while executing the test plan', blocking: true })
    const fail = await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'fail', executedChecks: ['test plan'] })
    assert.equal(fail.outcome, 'fail', 'the QA agent records the outcome its own finding supports')

    // The same-ID guards still exclude the task's own implementer and reviewer.
    await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: implementer.id, outcome: 'pass', executedChecks: ['self'] }), /own implementation/)
    await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: reviewer.id, outcome: 'pass', executedChecks: ['self'] }), /self-QA a review/)

    // A rotation successor that implemented a task itself still cannot QA it: dropping its own
    // events from the history check leaves the same-ID guards in charge.
    const devBefore = await register(['dev', 'qa'])
    const devQa = await register(['dev', 'qa'])
    await service.unregisterAgentInstanceAsync(devBefore.id, 'rotate', devQa.id)
    const own = await service.createTaskAsync({ listId, title: 'Own implementation', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: devQa.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] } })
    await service.updateTaskAsync({ id: own.id, status: 'in_progress', actorAgentId: devQa.id })
    await service.updateTaskAsync({ id: own.id, status: 'ready_for_review', actorAgentId: devQa.id })
    await service.updateTaskAsync({ id: own.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: own.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await assert.rejects(service.updateTaskAsync({ id: own.id, status: 'qa_in_progress', actorAgentId: devQa.id }), /own implementation/)
    await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: own.id, agentId: devQa.id, outcome: 'pass', executedChecks: ['self'] }), /own implementation/)

    // A successor of the reviewer still inherits the reviewer's conflict.
    const reviewerSuccessor = await register(['reviewer', 'qa'])
    await service.unregisterAgentInstanceAsync(reviewer.id, 'rotate', reviewerSuccessor.id)
    await assert.rejects(service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: reviewerSuccessor.id, outcome: 'pass', executedChecks: ['lineage'] }),
      /lineage|Distinct/)
  }))

  test(`${dbEngine}: a rotated QA agent records a PASS after its own blocking finding, and tested still waits for that finding`, () => withService(dbEngine, async (service) => {
    const repo = mkdtempSync(join(tmpdir(), 'qa-finding-repo-'))
    try {
      execFileSync('git', ['init', '-q', '-b', 'feat/qa-finding'], { cwd: repo })
      writeFileSync(join(repo, 'file.txt'), 'candidate\n')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'candidate'], { cwd: repo })
      const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim()
      const workspaceId = `qa-pass-${dbEngine}-${randomUUID().slice(0, 8)}`
      const listId = `work::workspace-${workspaceId}`
      await service.upsertWorkspaceAsync({ id: workspaceId, title: 'QA finding lineage fixture', paths: [repo] })
      const register = async (roles: string[]) => {
        const agent = await service.registerAgentInstance({ workspaceId, family: 'human', roles: roles as any })
        await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `fixture-${agent.id}` })
        return agent
      }
      const implementer = await register(['dev'])
      const reviewer = await register(['reviewer'])
      const qaBefore = await register(['qa'])
      const qa = await register(['qa'])
      await service.unregisterAgentInstanceAsync(qaBefore.id, 'rotate', qa.id)

      const task = await service.createTaskAsync({ listId, title: 'Git candidate under QA', status: 'ready', actorAgent: 'human',
        metadata: { workspaceId, requiredRoles: ['dev'], assignedAgentId: implementer.id, acceptanceCriteria: ['AC'], testPlan: ['TP'],
          completionPolicy: 'git', evidence: { branch: 'feat/qa-finding', commit } } })
      await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
      await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
      await service.updateTaskAsync({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
      await service.updateTaskAsync({ id: task.id, status: 'qa_in_progress', actorAgentId: qa.id })

      const finding = await service.createReviewFindingAsync({ workspaceId, taskId: task.id, authorAgentId: qa.id, severity: 'medium', category: 'test_gap',
        title: 'QA note', detail: 'Filed during the QA round', blocking: true })
      const pass = await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['test plan'], candidateCommit: commit })
      assert.equal(pass.outcome, 'pass', 'the QA agent records a PASS after filing its own finding')

      // The open blocking finding still gates completion.
      await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id }), /blocking review findings remain open/)

      await service.updateReviewFindingAsync({ id: finding.id, actorAgentId: qa.id, status: 'accepted', blocking: false })
      assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'qa_in_progress')
      await service.addQaResultAsync({ workspaceId, taskId: task.id, agentId: qa.id, outcome: 'pass', executedChecks: ['after finding'], candidateCommit: commit })
      assert.equal((await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })).status, 'tested')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  }))
}
