import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskUpdateConflictError, ignorePostCommitEvidenceConflict, ignorePostCommitEvidenceConflictAsync } from '../src/core/task-update-conflict.js'

test('post-commit evidence conflicts do not erase the primary result; other errors propagate', async () => {
  let primaryCommits = 0
  const primary = () => { primaryCommits++; return 'persisted-id' }
  const result = primary()
  ignorePostCommitEvidenceConflict(() => { throw new TaskUpdateConflictError('t') }, 't')
  await ignorePostCommitEvidenceConflictAsync(async () => { throw new TaskUpdateConflictError('t') }, 't')
  assert.equal(primaryCommits, 1)
  assert.equal(result, 'persisted-id')
  assert.throws(() => ignorePostCommitEvidenceConflict(() => { throw new Error('queryFailed') }, 't'), /queryFailed/)
  await assert.rejects(ignorePostCommitEvidenceConflictAsync(async () => { throw new Error('core_auth') }, 't'), /core_auth/)
})
