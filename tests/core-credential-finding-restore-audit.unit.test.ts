import test from 'node:test'
import assert from 'node:assert/strict'
import { auditCoreFindingRestore } from '../src/core/credentials/finding-restore-audit.js'
import { withCoreExecution } from '../src/core/credentials/execution-context.js'
import type { CorePrincipal, CredentialTransaction } from '../src/core/credentials/types.js'

const input = { workspaceId: 'ws', listId: 'ns::workspace-ws', taskId: 'task', to: 'ready_for_review' }
const principal = { actor: { agentId: 'actor', workspaceId: 'ws', namespace: 'ns', generation: 7 }, credentialId: 'cred', scopes: ['review:write'] } as unknown as CorePrincipal

test('successful restore audit carries authenticated causation once', async () => {
  const events: Parameters<CredentialTransaction['audit']>[0][] = []
  await withCoreExecution(principal, () => auditCoreFindingRestore(input, true, async event => { events.push(event) }), 'review_finding_update')
  assert.equal(events.length, 1)
  assert.deepEqual({ ...events[0], at: 0 }, { action: 'finding_resolution_task_restored:task', agentId: 'actor', credentialId: 'cred', generation: 7, at: 0 })
  assert.equal(typeof events[0]!.at, 'number')
})

test('no-write and no-principal paths never call audit', async () => {
  let calls = 0
  const audit = async () => { calls++ }
  await auditCoreFindingRestore(input, true, audit)
  await withCoreExecution(principal, () => auditCoreFindingRestore(input, false, audit), 'wrong')
  assert.equal(calls, 0)
})

test('wrong tool, scope, workspace and namespace list refuse before audit', async () => {
  let calls = 0
  for (const [actor, tool, target] of [
    [principal, 'task_update', input],
    [{ ...principal, scopes: [] }, 'review_finding_update', input],
    [principal, 'review_finding_update', { ...input, workspaceId: 'foreign' }],
    [principal, 'review_finding_update', { ...input, listId: 'foreign::workspace-ws' }]
  ] as [CorePrincipal, string, typeof input][]) {
    await assert.rejects(withCoreExecution(actor, () => auditCoreFindingRestore(target, true, async () => { calls++ }), tool), /scope_denied/)
  }
  assert.equal(calls, 0)
})

test('audit failure propagates unchanged to the request owner', async () => {
  const error = Error('audit_failed')
  await assert.rejects(withCoreExecution(principal, () => auditCoreFindingRestore(input, true, async () => { throw error }), 'review_finding_update'), value => value === error)
})
