import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeMetadata } from '../src/core/task-metadata-merge.js'
import { hasValidGitCandidateIdentity } from '../src/core/delivery-receipt.js'

test('Git evidence augmentation preserves only omitted identity without mutating the stored row', () => {
  const base = { evidence: { commit: 'a'.repeat(40), branch: 'feat/one', checks: ['old candidate checks'] } }
  const extra = { evidence: { reportPath: 'review.md' } }
  const merged = mergeMetadata(base, extra)
  assert.deepEqual(merged?.evidence, { commit: base.evidence.commit, branch: 'feat/one', reportPath: 'review.md' })
  assert.deepEqual(base.evidence.checks, ['old candidate checks'])
  assert.deepEqual(extra.evidence, { reportPath: 'review.md' })
  assert.deepEqual(mergeMetadata(base, { evidence: { commit: 'b'.repeat(40), branch: 'feat/two' } })?.evidence,
    { commit: 'b'.repeat(40), branch: 'feat/two' }, 'new candidates do not inherit old check claims')
})

test('Git evidence destructive requests stay explicit so delivery guards can refuse them', () => {
  const base = { completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'feat/one' } }
  assert.deepEqual(mergeMetadata(base, { evidence: { commit: null } })?.evidence, { commit: null, branch: 'feat/one' })
  assert.deepEqual(mergeMetadata(base, { evidence: { branch: undefined } })?.evidence, { commit: base.evidence.commit, branch: undefined })
  assert.equal(mergeMetadata(base, { evidence: null })?.evidence, undefined)
})

test('non-Git and unclassified documentation evidence retains replacement semantics', () => {
  for (const completionPolicy of [undefined, 'non_git']) {
    const base = { completionPolicy, evidence: { branch: 'docs', reportPath: 'old.md' } }
    assert.deepEqual(mergeMetadata(base, { evidence: { reportPath: 'new.md' } })?.evidence, { reportPath: 'new.md' })
  }
  const base = { completionPolicy: 'non_git', evidence: { commit: 'document version', branch: 'docs' } }
  assert.deepEqual(mergeMetadata(base, { evidence: { reportPath: 'new.md' } })?.evidence, { reportPath: 'new.md' })
})

test('Git review identity accepts full object IDs and branch refs, rejects moving revisions and invalid refs', () => {
  for (const commit of ['a'.repeat(40), 'b'.repeat(64)]) {
    for (const branch of ['feat/candidate', 'refs/heads/feat/candidate']) assert.equal(hasValidGitCandidateIdentity({ commit, branch }), true)
  }
  for (const commit of [undefined, '', 'HEAD', 'main', 'abcd123', 'g'.repeat(40)]) {
    assert.equal(hasValidGitCandidateIdentity({ commit, branch: 'feat/candidate' }), false)
  }
  for (const branch of [undefined, '', '@', '-bad', '.hidden', 'a//b', 'a..b', 'a@{b', 'a.lock', 'a.lock/b', 'a.', '/a', 'a/', 'a b', 'a\n', 'a\\b', 'a[b']) {
    assert.equal(hasValidGitCandidateIdentity({ commit: 'a'.repeat(40), branch }), false, `invalid branch ${JSON.stringify(branch)}`)
  }
})
