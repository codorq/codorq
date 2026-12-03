process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { withSetup, type Ctx } from './support/delivery-completion-fixture.js'

// Task 53d0b213: a Git QA PASS names the commit it executed, and the tested transition never stamps
// the review-approved candidate A as accepted from a PASS that executed another commit B or named none.

async function gitTaskInQaWithoutResult(ctx: Ctx) {
  return ctx.taskInQa({ completionPolicy: 'git', evidence: { branch: 'feat/delivery', commit: ctx.delivery.commit } }, undefined, 'Candidate binding task', null)
}

for (const { engine, sync } of [{ engine: 'sqlite', sync: true }, { engine: 'sqlite', sync: false }, { engine: 'postgres', sync: false }] as const) {
  const label = `${engine} ${sync ? 'sync' : 'async'}`
  const toTested = (ctx: Ctx, id: string) => sync
    ? Promise.resolve().then(() => ctx.service.updateTask({ id, status: 'tested', actorAgentId: ctx.qa.id }))
    : ctx.service.updateTaskAsync({ id, status: 'tested', actorAgentId: ctx.qa.id })

  test(`${label}: a PASS that executed another commit cannot accept the reviewed candidate`, (t) => withSetup(t, engine, async (ctx) => {
    const task = await gitTaskInQaWithoutResult(ctx)
    const executedElsewhere = await ctx.service.addQaResultAsync({
      workspaceId: ctx.ws, taskId: task.id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['suite on main'], candidateCommit: ctx.delivery.base
    })
    assert.equal(executedElsewhere.candidateCommit, ctx.delivery.base, 'the receipt keeps the commit that actually ran')
    await assert.rejects(toTested(ctx, task.id), new RegExp(`executed ${ctx.delivery.base}, not the review-approved candidate ${ctx.delivery.commit}`))
    const after = await ctx.service.getTaskByIdAsync(task.id)
    assert.equal(after?.status, 'qa_in_progress', 'the refused PASS changed nothing')
    assert.equal(after?.metadata?.acceptedCandidate, undefined, 'no acceptance was stamped')
  }))

  test(`${label}: a PASS that declares the reviewed candidate is accepted as declared`, (t) => withSetup(t, engine, async (ctx) => {
    const task = await gitTaskInQaWithoutResult(ctx)
    const result = await ctx.service.addQaResultAsync({
      workspaceId: ctx.ws, taskId: task.id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['exact candidate'], candidateCommit: ctx.delivery.commit.toUpperCase()
    })
    assert.equal(result.candidateCommit, ctx.delivery.commit, 'stored in canonical lowercase')
    const tested = await toTested(ctx, task.id)
    const accepted = tested.metadata?.acceptedCandidate as Record<string, unknown>
    assert.equal(accepted.commit, ctx.delivery.commit)
    assert.equal(accepted.qaResultId, result.id)
  }))

  test(`${label}: a PASS that names no executed commit is kept but cannot accept the candidate`, (t) => withSetup(t, engine, async (ctx) => {
    const task = await gitTaskInQaWithoutResult(ctx)
    const result = await ctx.service.addQaResultAsync({ workspaceId: ctx.ws, taskId: task.id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['legacy'] })
    assert.equal(result.candidateCommit, undefined, 'the undeclared receipt is stored as recorded')
    await assert.rejects(toTested(ctx, task.id), /does not name the commit it executed/)
    const after = await ctx.service.getTaskByIdAsync(task.id)
    assert.equal(after?.status, 'qa_in_progress')
    assert.equal(after?.metadata?.acceptedCandidate, undefined)
  }))

  test(`${label}: a later undeclared PASS cannot get past an earlier mismatched one`, (t) => withSetup(t, engine, async (ctx) => {
    const task = await gitTaskInQaWithoutResult(ctx)
    await ctx.service.addQaResultAsync({ workspaceId: ctx.ws, taskId: task.id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['main'], candidateCommit: ctx.delivery.base })
    await assert.rejects(toTested(ctx, task.id), /not the review-approved candidate/)
    await ctx.service.addQaResultAsync({ workspaceId: ctx.ws, taskId: task.id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['retry without commit'] })
    await assert.rejects(toTested(ctx, task.id), /does not name the commit it executed/)
    assert.equal((await ctx.service.getTaskByIdAsync(task.id))?.metadata?.acceptedCandidate, undefined)
  }))
}

test('sqlite: candidateCommit must be a full Git object ID', (t) => withSetup(t, 'sqlite', async (ctx) => {
  const task = await gitTaskInQaWithoutResult(ctx)
  for (const candidateCommit of [ctx.delivery.base.slice(0, 12), 'main', `${ctx.delivery.base}0`]) {
    await assert.rejects(
      ctx.service.addQaResultAsync({ workspaceId: ctx.ws, taskId: task.id, agentId: ctx.qa.id, outcome: 'pass', executedChecks: ['x'], candidateCommit }),
      /candidateCommit must be the full Git object ID/
    )
  }
}))

test('sqlite: a non-Git QA PASS closes done without a candidate commit', (t) => withSetup(t, 'sqlite', async (ctx) => {
  const task = await ctx.taskInQa({ completionPolicy: 'non_git' })
  const done = await ctx.service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: ctx.qa.id, metadata: { nonGitResultRef: { kind: 'qa_result', id: task.qaResultId } } })
  assert.equal(done.status, 'done')
  assert.equal(done.metadata?.acceptedCandidate, undefined)
}))
