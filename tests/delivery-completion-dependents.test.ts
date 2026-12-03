process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { LANE_CLAIM } from './support/delivery-receipt-fixture.js'
import { tick, withSetup } from './support/delivery-completion-fixture.js'

// Task f83b1e7b, continued from delivery-completion-lane.test.ts: dependents of tested work, source
// edges and recovery-predecessor holders. Runs on SQLite and on the isolated PostgreSQL test database.

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a dependent of a tested task stays blocked until the lead closes it as done`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, listId, ws, lead, qa, dev, gitTaskInQa, receipt } = ctx
    const blocker = await gitTaskInQa()
    const dependent = await service.createTaskAsync({
      listId, title: 'Dependent task', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: ws, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.addTaskDependencyAsync({ taskId: dependent.id, dependsOnTaskId: blocker.id })
    assert.equal((await service.getTaskByIdAsync(dependent.id))?.status, 'blocked')

    await service.updateTaskAsync({ id: blocker.id, status: 'tested', actorAgentId: qa.id })
    await tick()
    assert.equal((await service.getTaskByIdAsync(dependent.id))?.status, 'blocked', 'tested work is not integrated yet')

    await service.updateTaskAsync({ id: blocker.id, actorAgentId: dev.id, metadata: LANE_CLAIM })
    await service.updateTaskAsync({ id: blocker.id, status: 'done', actorAgentId: lead.id, metadata: receipt(blocker.qaResultId) })
    await tick()
    assert.equal((await service.getTaskByIdAsync(dependent.id))?.status, 'ready', 'the dependent unblocks once its blocker is done')
  }))

  // Task b1e30014: a source_integrated edge opens on a tested dependency once the lead records a
  // git-verified integration of its accepted candidate; a legacy blocks edge still waits for done.
  test(`${engine}: a source_integrated dependent opens only on a verified integration record`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, listId, ws, lead, qa, dev, delivery, gitTaskInQa } = ctx
    const blocker = await gitTaskInQa()
    const dependent = (title: string) => service.createTaskAsync({
      listId, title, status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: ws, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const source = await dependent('Source dependent')
    const legacy = await dependent('Legacy dependent')
    await service.addTaskDependencyAsync({ taskId: source.id, dependsOnTaskId: blocker.id, depType: 'source_integrated' })
    await service.addTaskDependencyAsync({ taskId: legacy.id, dependsOnTaskId: blocker.id })
    const blockedBy = async (id: string) => (await service.getTaskDetailAsync(id))?.blockedBy ?? []
    const graphBlockedBy = async (id: string) => (await service.getTaskGraphAsync(listId)).tasks.find((task) => task.id === id)?.blockedBy ?? []
    const readyIds = async () => (await service.listReadyTasksAsync(listId, 50)).map((task) => task.id)
    const hasWakeKey = (id: string) => (service as any).agentHasConcreteAutomatedWakeWorkAsync(ws, dev.id, id)

    await service.updateTaskAsync({ id: blocker.id, status: 'tested', actorAgentId: qa.id })
    await tick()
    for (const id of [source.id, legacy.id]) {
      assert.equal((await service.getTaskByIdAsync(id))?.status, 'blocked', 'tested alone opens neither edge')
      assert.deepEqual(await blockedBy(id), [blocker.id])
    }

    const integration = { targetRef: 'main', targetCommit: delivery.commit, method: 'ancestor' }
    await assert.rejects(service.updateTaskAsync({ id: blocker.id, actorAgentId: dev.id, metadata: { sourceIntegration: integration } }), /recorded only by the lead/)
    const elsewhere = delivery.git('commit-tree', `${delivery.base}^{tree}`, '-p', delivery.base, '-m', 'not on main')
    await assert.rejects(service.updateTaskAsync({ id: blocker.id, actorAgentId: lead.id, metadata: { sourceIntegration: { ...integration, targetCommit: elsewhere } } }),
      /not contained|not on refs\/heads\/main/)
    await assert.rejects(service.updateTaskAsync({ id: blocker.id, actorAgentId: lead.id, metadata: { sourceIntegration: { ...integration, targetRef: 'release' } } }),
      /not the approved target/)
    assert.equal((await service.getTaskByIdAsync(blocker.id))?.metadata?.sourceIntegration, undefined, 'refused records leave nothing behind')

    const recorded = await service.updateTaskAsync({ id: blocker.id, actorAgentId: lead.id, metadata: { sourceIntegration: { ...integration, verifiedAt: 'forged' } } })
    const stamp = recorded.metadata?.sourceIntegration as Record<string, unknown>
    assert.equal(stamp.candidateCommit, delivery.commit)
    assert.equal(stamp.verifiedBy, lead.id)
    assert.notEqual(stamp.verifiedAt, 'forged', 'the runtime stamps its own verification')
    await tick()
    assert.equal((await service.getTaskByIdAsync(source.id))?.status, 'ready', 'the verified record promotes the source dependent')
    assert.deepEqual(await blockedBy(source.id), [])
    assert.deepEqual(await graphBlockedBy(source.id), [])
    assert.ok((await readyIds()).includes(source.id), 'the ready queue agrees')
    assert.equal(await hasWakeKey(source.id), true, 'the wake-key projection agrees')
    assert.equal((await service.getTaskByIdAsync(legacy.id))?.status, 'blocked', 'a legacy blocks edge still waits for done')
    assert.deepEqual(await graphBlockedBy(legacy.id), [blocker.id])

    await service.updateTaskAsync({ id: blocker.id, status: 'in_progress', actorAgentId: dev.id })
    assert.equal((await service.getTaskByIdAsync(blocker.id))?.metadata?.sourceIntegration, undefined, 'reopening drops the record')
    assert.deepEqual(await blockedBy(source.id), [blocker.id], 'and the source edge closes again')
    assert.equal(await hasWakeKey(source.id), false)
  }))

  // QA 533bcf02: a closed source edge is enforced by the claim itself, not only by the views that
  // stop offering the row. Both ways of closing it are covered, and a valid record still admits it.
  for (const close of ['record cleared', 'dependency reopened'] as const) {
    test(`${engine}: a dependent cannot be claimed once its source edge closes (${close})`, (t) => withSetup(t, engine, async (ctx) => {
      const { service, listId, ws, lead, qa, dev, integrator, delivery, gitTaskInQa } = ctx
      const blocker = await gitTaskInQa()
      const dependent = await service.createTaskAsync({
        listId, title: `Dependent (${close})`, status: 'ready', actorAgentId: lead.id,
        metadata: { workspaceId: ws, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
      })
      await service.addTaskDependencyAsync({ taskId: dependent.id, dependsOnTaskId: blocker.id, depType: 'source_integrated' })
      await service.updateTaskAsync({ id: blocker.id, status: 'tested', actorAgentId: qa.id })
      await service.updateTaskAsync({ id: blocker.id, actorAgentId: lead.id, metadata: { sourceIntegration: { targetRef: 'main', targetCommit: delivery.commit, method: 'ancestor' } } })
      await tick()
      assert.equal((await service.getTaskByIdAsync(dependent.id))?.status, 'ready', 'the verified record promoted the dependent')

      if (close === 'record cleared') {
        await service.updateTaskAsync({ id: blocker.id, actorAgentId: lead.id, metadata: { sourceIntegration: null } })
      } else {
        await service.updateTaskAsync({ id: blocker.id, status: 'in_progress', actorAgentId: dev.id })
      }
      await assert.rejects(service.updateTaskAsync({ id: dependent.id, status: 'in_progress', actorAgentId: integrator.id }),
        /cannot be claimed while its dependencies are unsatisfied/)
      assert.throws(() => service.updateTask({ id: dependent.id, status: 'in_progress', actorAgentId: integrator.id }),
        /cannot be claimed while its dependencies are unsatisfied|sqlite/i)
      assert.equal((await service.getTaskByIdAsync(dependent.id))?.status, 'ready', 'the refused claim changed nothing')
    }))
  }

  test(`${engine}: a dependent with a verified source edge can be claimed`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, listId, ws, lead, qa, integrator, delivery, gitTaskInQa } = ctx
    const blocker = await gitTaskInQa()
    const dependent = await service.createTaskAsync({
      listId, title: 'Claimable dependent', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: ws, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.addTaskDependencyAsync({ taskId: dependent.id, dependsOnTaskId: blocker.id, depType: 'source_integrated' })
    await service.updateTaskAsync({ id: blocker.id, status: 'tested', actorAgentId: qa.id })
    await service.updateTaskAsync({ id: blocker.id, actorAgentId: lead.id, metadata: { sourceIntegration: { targetRef: 'main', targetCommit: delivery.commit, method: 'ancestor' } } })
    await tick()
    const claimed = await service.updateTaskAsync({ id: dependent.id, status: 'in_progress', actorAgentId: integrator.id })
    assert.equal(claimed.status, 'in_progress')
  }))

  test(`${engine}: an accepted but unintegrated candidate cannot be recorded as integrated`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, listId, ws, lead, qa, delivery, taskInQa } = ctx
    const unmerged = delivery.git('commit-tree', `${delivery.base}^{tree}`, '-p', delivery.base, '-m', 'unmerged candidate')
    const task = await taskInQa({ completionPolicy: 'git', evidence: { branch: 'feat/unmerged', commit: unmerged } })
    await service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id })
    await assert.rejects(service.updateTaskAsync({ id: task.id, actorAgentId: lead.id, metadata: { sourceIntegration: { targetRef: 'main', targetCommit: delivery.commit, method: 'ancestor' } } }),
      /not contained/)
    await assert.rejects(service.createTaskAsync({
      listId, title: 'Forged record', status: 'ready', actorAgentId: lead.id,
      metadata: { workspaceId: ws, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], sourceIntegration: { verifiedAt: 'now', candidateCommit: 'x' } }
    }), /not on creation/)
  }))

  // Task be30aec8: replacement lineage independence covers the QA PASS into tested, while the
  // lead's integration close stays a delivery decision, not a QA stage.
  test(`${engine}: a QA PASS into tested refuses a holder whose recovery predecessor implemented the task`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, qa, register, gitTaskInQa } = ctx
    const author = await register(['dev'])
    const task = await gitTaskInQa(author, 'Rotated into QA')
    await service.unregisterAgentInstanceAsync(author.id, 'rotate', qa.id)
    await assert.rejects(service.updateTaskAsync({ id: task.id, status: 'tested', actorAgentId: qa.id }), /Replacement lineage separation of duties/)
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'qa_in_progress', 'the refused sign-off changed nothing')

    const control = await gitTaskInQa(undefined, 'Unrelated lineage')
    assert.equal((await service.updateTaskAsync({ id: control.id, status: 'tested', actorAgentId: qa.id }))?.status, 'tested', 'lineage that never touched the task keeps QA independent')
  }))

  test(`${engine}: the lead closes tested work even when its recovery predecessor implemented it`, (t) => withSetup(t, engine, async (ctx) => {
    const { service, lead, register, testedWithLane, receipt } = ctx
    const author = await register(['dev'])
    const task = await testedWithLane(author, 'Lead successor close')
    await service.unregisterAgentInstanceAsync(author.id, 'rotate', lead.id)
    assert.equal((await service.updateTaskAsync({ id: task.id, status: 'done', actorAgentId: lead.id, metadata: receipt(task.qaResultId) }))?.status, 'done')
  }))
}
