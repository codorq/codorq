import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { CheckpointInputSchema } from '../src/core/session-records.js'
import { hasStructuredCheckpointFields } from '../src/core/agent-checkpoint.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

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

test('CheckpointInputSchema accepts the Slice 6 structured fields (back-compat: all optional)', () => {
  // Free-form only (pre-Slice-6) still parses.
  assert.doesNotThrow(() => CheckpointInputSchema.parse({ workspaceId: 'ws', trigger: 'pre_compact', recentChanges: ['x'] }))
  // Structured contract parses.
  const parsed = CheckpointInputSchema.parse({
    workspaceId: 'ws',
    trigger: 'pre_compact',
    activeTaskId: 'task-1',
    status: 'in_progress',
    touchedFiles: ['a.ts', 'b.ts'],
    nextSteps: ['finish X'],
    openQuestions: ['is Y needed?']
  })
  assert.equal(parsed.activeTaskId, 'task-1')
  assert.equal(parsed.status, 'in_progress')
  assert.deepEqual(parsed.touchedFiles, ['a.ts', 'b.ts'])
  assert.deepEqual(parsed.openQuestions, ['is Y needed?'])
})

test('hasStructuredCheckpointFields is false for a pure free-form checkpoint, true when any structured field is set', () => {
  assert.equal(hasStructuredCheckpointFields({ workspaceId: 'ws', agentId: 'a' }), false)
  assert.equal(hasStructuredCheckpointFields({ workspaceId: 'ws', agentId: 'a', touchedFiles: ['  '] }), false, 'blank-only lists do not count')
  assert.equal(hasStructuredCheckpointFields({ workspaceId: 'ws', agentId: 'a', activeTaskId: 't' }), true)
  assert.equal(hasStructuredCheckpointFields({ workspaceId: 'ws', agentId: 'a', nextSteps: ['do X'] }), true)
})

test('captureCheckpoint persists a per-agent structured checkpoint that round-trips via getLatestAgentCheckpoint', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  try {
    const wsId = 'ws-checkpoint'
    service.upsertWorkspace({ id: wsId, title: 'Checkpoint', paths: ['/tmp/ws-checkpoint'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-cp' })

    assert.equal(await service.getLatestAgentCheckpoint({ workspaceId: wsId, agentId: agent.id }), null, 'precondition: no checkpoint yet')

    await service.captureCheckpoint({
      workspaceId: wsId,
      trigger: 'pre_compact',
      actorAgentId: agent.id,
      activeTaskId: 'task-42',
      status: 'in_progress',
      touchedFiles: ['src/core/service.ts', 'src/core/context-policy.ts'],
      nextSteps: ['wire escalation', 'add dashboard column'],
      openQuestions: ['does codex support /compact?']
    })

    const cp = await service.getLatestAgentCheckpoint({ workspaceId: wsId, agentId: agent.id })
    assert.ok(cp, 'checkpoint persisted')
    assert.equal(cp!.activeTaskId, 'task-42')
    assert.equal(cp!.status, 'in_progress')
    assert.deepEqual(cp!.touchedFiles, ['src/core/service.ts', 'src/core/context-policy.ts'])
    assert.deepEqual(cp!.nextSteps, ['wire escalation', 'add dashboard column'])
    assert.deepEqual(cp!.openQuestions, ['does codex support /compact?'])

    // A later checkpoint for the same agent overwrites (latest wins).
    await service.captureCheckpoint({
      workspaceId: wsId,
      trigger: 'pre_compact',
      actorAgentId: agent.id,
      activeTaskId: 'task-43',
      status: 'ready_for_review',
      nextSteps: ['await review']
    })
    const cp2 = await service.getLatestAgentCheckpoint({ workspaceId: wsId, agentId: agent.id })
    assert.equal(cp2!.activeTaskId, 'task-43')
    assert.equal(cp2!.status, 'ready_for_review')
    assert.deepEqual(cp2!.nextSteps, ['await review'])
    assert.deepEqual(cp2!.touchedFiles, [], 'unset lists reset on overwrite')
  } finally {
    await service.close()
  }
})

test('captureCheckpoint with NO structured fields does not create a per-agent checkpoint row', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  try {
    const wsId = 'ws-freeform'
    service.upsertWorkspace({ id: wsId, title: 'Freeform', paths: ['/tmp/ws-freeform'] })
    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ff' })

    await service.captureCheckpoint({
      workspaceId: wsId,
      trigger: 'session_end',
      actorAgentId: agent.id,
      recentChanges: ['workspace-level only'],
      openBlockers: []
    })
    assert.equal(await service.getLatestAgentCheckpoint({ workspaceId: wsId, agentId: agent.id }), null)
  } finally {
    await service.close()
  }
})

// Task 4e2e4c1e. The operator's report was "you took a checkpoint before the clear and you
// still do not know where you were". The per-agent checkpoint was never the casualty — it is
// guarded by hasStructuredCheckpointFields above. The WORKSPACE digest was: captureCheckpointDigest
// coalesced every absent field with `|| []` and wrote all four unconditionally, and
// last_activity_digest is keyed on workspace_id alone, so one pane's pre-clear auto-capture
// blanked the shared digest for every agent in the workspace.
test('4e2e4c1e: a recovery-note-only capture (the pre-clear auto-capture shape) does not blank a rich workspace digest', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  try {
    const wsId = 'ws-digest-preserve'
    service.upsertWorkspace({ id: wsId, title: 'Digest', paths: ['/tmp/ws-digest-preserve'] })

    await service.captureCheckpoint({
      workspaceId: wsId,
      trigger: 'session_end',
      recentChanges: ['landed the payload diet'],
      openBlockers: ['awaiting operator restart'],
      handoffs: ['cl-codorq-beta owns the wake follow-up'],
      nextSteps: ['merge, rebuild, restart']
    })
    const rich = await service.getLastActivityDigest(wsId)
    assert.deepEqual(rich!.recentChanges, ['landed the payload diet'], 'precondition: digest is populated')

    // Exactly what scripts/session-start-summary.mjs passes before a /clear: a workspace, a
    // trigger and a recovery note, and nothing else.
    await service.captureCheckpoint({
      workspaceId: wsId,
      trigger: 'session_end',
      staleRecoveryNote: 'Auto-captured during session-end summary. '
    })

    const after = await service.getLastActivityDigest(wsId)
    assert.deepEqual(after!.recentChanges, ['landed the payload diet'], 'recentChanges must survive the auto-capture')
    assert.deepEqual(after!.openBlockers, ['awaiting operator restart'], 'openBlockers must survive')
    assert.deepEqual(after!.handoffs, ['cl-codorq-beta owns the wake follow-up'], 'handoffs must survive')
    assert.deepEqual(after!.nextSteps, ['merge, rebuild, restart'], 'nextSteps must survive')
    assert.equal(after!.staleRecoveryNote, 'Auto-captured during session-end summary. ', 'the supplied note still lands')
  } finally {
    await service.close()
  }
})

test('4e2e4c1e: an explicitly empty array still clears a stored digest field, so "there is nothing" stays expressible', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  try {
    const wsId = 'ws-digest-explicit-empty'
    service.upsertWorkspace({ id: wsId, title: 'Digest', paths: ['/tmp/ws-digest-explicit-empty'] })

    await service.captureCheckpoint({
      workspaceId: wsId,
      trigger: 'session_end',
      recentChanges: ['something happened'],
      nextSteps: ['finish it']
    })
    assert.deepEqual((await service.getLastActivityDigest(wsId))!.recentChanges, ['something happened'])

    // Absent preserves, but PRESENT-AND-EMPTY must still overwrite: an agent reporting "no
    // open blockers any more" has to be able to say so.
    await service.captureCheckpoint({
      workspaceId: wsId,
      trigger: 'session_end',
      recentChanges: []
    })

    const after = await service.getLastActivityDigest(wsId)
    assert.deepEqual(after!.recentChanges, [], 'an explicit empty array clears the field')
    assert.deepEqual(after!.nextSteps, ['finish it'], 'while a field absent from the same call is still preserved')
  } finally {
    await service.close()
  }
})

// Finding 4f4f04f0: the preserve-on-absent merge used to be a read-then-write in JS, which on a
// workspace-scoped row lets two agents ending sessions together drop each other's contribution.
// The merge now happens inside the INSERT ... ON CONFLICT statement via COALESCE, so the database
// resolves it against the live row.
//
// This reproduces the lost update rather than merely describing it: verified to FAIL against the
// previous read-then-write implementation and pass against the single-statement merge. The
// interleaving happens even though better-sqlite3 is synchronous, because captureCheckpoint is
// async and the awaited read yields the event loop between the two captures — which is exactly
// how a fleet-wide drain or the Friday shutdown would hit it.
test('4f4f04f0: concurrent captures each supplying a different field both survive the merge', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  try {
    const wsId = 'ws-digest-concurrent'
    service.upsertWorkspace({ id: wsId, title: 'Digest', paths: ['/tmp/ws-digest-concurrent'] })

    await Promise.all([
      service.captureCheckpoint({ workspaceId: wsId, trigger: 'session_end', recentChanges: ['agent A changed this'] }),
      service.captureCheckpoint({ workspaceId: wsId, trigger: 'session_end', handoffs: ['agent B handed this over'] })
    ])

    const after = await service.getLastActivityDigest(wsId)
    assert.deepEqual(after!.recentChanges, ['agent A changed this'], "A's field survived B's capture")
    assert.deepEqual(after!.handoffs, ['agent B handed this over'], "B's field survived A's capture")
  } finally {
    await service.close()
  }
})
