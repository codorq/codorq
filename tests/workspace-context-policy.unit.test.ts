import test from 'node:test'
import assert from 'node:assert/strict'
import type { WorkspaceRecord } from '../src/core/workspaces.js'
import { ContextPolicyValidationError as ServiceContextPolicyValidationError } from '../src/core/service.js'
import {
  ContextPolicyValidationError,
  getWorkspaceContextPolicyAsync,
  updateWorkspaceContextPolicyAsync,
  type WorkspaceContextPolicyDeps
} from '../src/core/workspace-context-policy.js'

test('service facade re-exports the module validation error constructor', () => {
  assert.strictEqual(ServiceContextPolicyValidationError, ContextPolicyValidationError)
})

function workspace(metadata?: Record<string, unknown>): WorkspaceRecord {
  return {
    id: 'ws-1',
    title: 'Workspace one',
    namespace: 'team',
    paths: ['/project'],
    primaryPath: '/project',
    status: 'active',
    leadState: 'missing',
    createdAt: '2026-10-22T00:00:00.000Z',
    updatedAt: '2026-10-22T00:00:00.000Z',
    metadata
  }
}

function harness(reads: Array<WorkspaceRecord | null>) {
  const calls: string[] = []
  const upserts: unknown[] = []
  const deps: WorkspaceContextPolicyDeps = {
    getWorkspaceByIdAsync: async (workspaceId) => {
      calls.push(`get:${workspaceId}`)
      return reads.shift() ?? null
    },
    upsertWorkspaceAsync: async (input) => {
      calls.push('upsert')
      upserts.push(input)
      return workspace()
    }
  }
  return { deps, calls, upserts }
}

test('missing workspace reads return null without writes', async () => {
  const h = harness([null])

  assert.equal(await getWorkspaceContextPolicyAsync(h.deps, 'missing'), null)
  assert.deepEqual(h.calls, ['get:missing'])
  assert.deepEqual(h.upserts, [])
})

test('default and configured reads preserve source, configured keys, family projection, and apply mode', async () => {
  const configured = workspace({ contextPolicy: { mode: 'disabled', softPct: 55, families: { claude: { mode: 'automatic' } } } })
  const h = harness([workspace(), configured])

  const defaults = await getWorkspaceContextPolicyAsync(h.deps, 'ws-1')
  assert.equal(defaults?.source, 'default')
  assert.deepEqual(defaults?.configuredKeys, [])
  assert.equal(defaults?.applyMode, 'next-idle-tick')
  assert.deepEqual(Object.keys(defaults?.effective ?? {}).sort(), ['antigravity', 'claude', 'codex', 'opencode'])

  const view = await getWorkspaceContextPolicyAsync(h.deps, 'ws-1')
  assert.equal(view?.source, 'workspace')
  assert.deepEqual(view?.configuredKeys, ['mode', 'softPct', 'families'])
  assert.equal(view?.policy.mode, 'disabled')
  assert.equal(view?.effective.claude.mode, 'automatic')
  assert.equal(view?.applyMode, 'next-idle-tick')
})

test('updates validate first, preserve workspace fields and unrelated metadata, then reload for the returned view', async () => {
  const original = workspace({ unrelated: { keep: true }, contextPolicy: { mode: 'advisory' } })
  const updated = workspace({ unrelated: { keep: true }, contextPolicy: { mode: 'disabled', softPct: 60, hardPct: 90, cooldownMinutes: 20, leadSoftPct: 60, boundaryClearPct: 45, waitingCompactPct: 80, hardWallRecovery: true, families: {} } })
  const h = harness([original, updated])
  h.deps.upsertWorkspaceAsync = async (input) => {
    h.calls.push('upsert')
    h.upserts.push(input)
    return updated
  }

  const view = await updateWorkspaceContextPolicyAsync(h.deps, 'ws-1', { mode: 'disabled' })

  assert.deepEqual(h.calls, ['get:ws-1', 'upsert', 'get:ws-1'])
  assert.deepEqual(h.upserts, [{
    id: 'ws-1', title: 'Workspace one', namespace: 'team', paths: ['/project'], primaryPath: '/project',
    metadata: { unrelated: { keep: true }, contextPolicy: updated.metadata?.contextPolicy }
  }])
  assert.equal(view.source, 'workspace')
  assert.equal(view.policy.mode, 'disabled')
  assert.equal(view.applyMode, 'next-idle-tick')
})

test('missing workspace updates retain the existing error and do not write', async () => {
  const h = harness([null])

  await assert.rejects(updateWorkspaceContextPolicyAsync(h.deps, 'missing', { mode: 'disabled' }), {
    message: 'Workspace not found: missing'
  })
  assert.deepEqual(h.calls, ['get:missing'])
  assert.deepEqual(h.upserts, [])
})

test('invalid patches retain the exported validation error identity and error map', async () => {
  const h = harness([workspace()])

  await assert.rejects(updateWorkspaceContextPolicyAsync(h.deps, 'ws-1', { mode: 'unknown' }), (error: unknown) => {
    assert.ok(error instanceof ContextPolicyValidationError)
    assert.equal(error.code, 'CODORQ_CONTEXT_POLICY_INVALID')
    assert.equal(error.name, 'ContextPolicyValidationError')
    assert.equal(error.message, 'Invalid context policy: mode must be one of disabled, advisory, automatic.')
    assert.deepEqual(error.errors, { mode: 'mode must be one of disabled, advisory, automatic.' })
    return true
  })
  assert.deepEqual(h.calls, ['get:ws-1'])
  assert.deepEqual(h.upserts, [])
})

test('failed reload after a valid write retains the existing reload error', async () => {
  const h = harness([workspace(), null])

  await assert.rejects(updateWorkspaceContextPolicyAsync(h.deps, 'ws-1', { mode: 'disabled' }), {
    message: 'Unable to reload workspace: ws-1'
  })
  assert.deepEqual(h.calls, ['get:ws-1', 'upsert', 'get:ws-1'])
  assert.equal(h.upserts.length, 1)
})
