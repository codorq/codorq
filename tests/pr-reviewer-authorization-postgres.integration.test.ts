import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { buildOperatorPrReviewAuthorization } from '../src/core/pr-reviewer-authorization.js'
import { testFixturePath } from './support/fixture-paths.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

test('PostgreSQL agent metadata read before revocation cannot restore a PR-review grant', async (t) => {
  const db = await createTestMemoryDb({ dbEngine: 'postgres' })
  try {
    const service = new MemoryService(db, partialServiceOptions({
      namespace: 'work',
      dataDir: testFixturePath('pr-review-grant-concurrency'),
      schedulerDisabled: true,
      autoContinueDisabled: true,
      backgroundTimersDisabled: true,
      agentWorktree: { enabled: false }
    }))
    const workspaceId = 'pr-review-grant-concurrency'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Grant concurrency', paths: ['/fixture'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['reviewer'] })
    const auth = buildOperatorPrReviewAuthorization({ workspaceId, roles: ['reviewer'], aspects: ['correctness'] })
    assert.ok(auth)
    await service.updateAgentInstanceAsync({
      agentId: reviewer.id,
      metadata: { prReviewAuthorization: auth }
    }, { allowPrReviewAuthorizationWrite: true })

    const read = service.getAgentInstanceByIdAsync.bind(service)
    let notifyRead!: () => void
    const didRead = new Promise<void>(resolve => { notifyRead = resolve })
    let resumeWrite!: () => void
    const mayWrite = new Promise<void>(resolve => { resumeWrite = resolve })
    let holdNextRead = true
    t.mock.method(service, 'getAgentInstanceByIdAsync', async (agentId: string) => {
      const current = await read(agentId)
      if (holdNextRead) {
        holdNextRead = false
        notifyRead()
        await mayWrite
      }
      return current
    })

    const ordinary = service.updateAgentInstanceAsync({ agentId: reviewer.id, metadata: { unrelatedSetting: 'saved' } })
    try {
      await Promise.race([didRead, ordinary.then(() => { throw new Error('ordinary write did not pause before persistence') })])
      await service.revokePrReviewerAuthorizationAsync(reviewer.id)
    } finally {
      resumeWrite()
      await ordinary
    }
    const updated = await read(reviewer.id)
    assert.equal(updated?.metadata?.prReviewAuthorization, undefined)
    assert.equal(updated?.metadata?.unrelatedSetting, 'saved')
  } finally {
    await db.close()
  }
})
