import test from 'node:test'
import assert from 'node:assert/strict'

import {
  COMPOSER_REFUSAL,
  applyWakeSubmissionObservation,
  wakeInsertedRecord,
  decideUnclaimedRecovery,
  decideWakeRedrive,
  isWakeSubmissionVerified,
  nextWakeSubmissionState,
  wakeSubmissionFingerprint,
  type ComposerContent,
  type WakeRedriveInput,
  type WakeRedriveRefusal,
  type WakeSubmissionState
} from '../src/core/wake-submission.js'

// The one state a redrive is actually allowed from: our prompt alone in an idle composer, on the
// pane and agent we inserted into, after the ack window. Every case below is this minus one thing,
// so a test that passes for the wrong reason would have to break the allow case too.
const READY: WakeRedriveInput = {
  state: 'inserted',
  composer: 'exact_prompt',
  busy: false,
  modal: false,
  userInput: false,
  bindingUnchanged: true,
  identityUnchanged: true,
  ackWindowElapsed: true
}

test('AC2: an unchanged idle composer holding exactly our prompt gets one Enter-only redrive', () => {
  assert.deepEqual(decideWakeRedrive(READY), { action: 'redrive', keys: 'enter_only' })
})

// AC3. Table rather than a test each, because the value is in the set being COMPLETE and in each
// refusal carrying its own reason: a single boolean guard would satisfy the AC's wording while
// making the audit row useless.
const REFUSALS: Array<{ name: string; patch: Partial<WakeRedriveInput>; reason: WakeRedriveRefusal }> = [
  { name: 'typed operator content', patch: { userInput: true }, reason: 'user_input_present' },
  { name: 'busy agent turn', patch: { busy: true }, reason: 'busy_turn' },
  { name: 'permission modal', patch: { modal: true }, reason: 'permission_modal' },
  { name: 'composer edited', patch: { composer: 'other_content' }, reason: 'composer_changed' },
  { name: 'composer cleared', patch: { composer: 'empty' }, reason: 'prompt_absent' },
  { name: 'prompt already queued by the CLI', patch: { composer: 'queued' }, reason: 'queued_prompt_stale' },
  { name: 'pane unreadable', patch: { composer: 'unreadable' }, reason: 'probe_failed' },
  { name: 'binding moved', patch: { bindingUnchanged: false }, reason: 'binding_changed' },
  { name: 'pane now another agent', patch: { identityUnchanged: false }, reason: 'identity_changed' },
  { name: 'ack window still open', patch: { ackWindowElapsed: false }, reason: 'ack_window_open' },
  { name: 'turn already started', patch: { state: 'verified' }, reason: 'submission_verified' },
  { name: 'already redriven once', patch: { state: 'redriven' }, reason: 'already_redriven' },
  { name: 'marked stale earlier', patch: { state: 'stale' }, reason: 'not_eligible' },
  { name: 'assignment already released', patch: { state: 'abandoned' }, reason: 'not_eligible' }
]

for (const entry of REFUSALS) {
  test(`AC3: refuses on ${entry.name} with reason ${entry.reason}`, () => {
    assert.deepEqual(
      decideWakeRedrive({ ...READY, ...entry.patch }),
      { action: 'refuse', reason: entry.reason }
    )
  })
}

// AC2. This replaces a hand-written literal array, which was the defect review finding 2d934e8c
// caught: a newly added ComposerContent member matched none of the old deny-list branches, matched
// nothing in the array either, and fell through to the Enter allow path with the suite still green.
// Keying the expectation on Record<ComposerContent, ...> makes the compiler refuse to build until a
// new member is given an expected outcome here, and the loop then covers it automatically.
const COMPOSER_EXPECTATION: Record<ComposerContent, WakeRedriveRefusal | 'redrive'> = {
  exact_prompt: 'redrive',
  queued: 'queued_prompt_stale',
  other_content: 'composer_changed',
  empty: 'prompt_absent',
  unreadable: 'probe_failed'
}

test('AC2: exactly one composer state allows Enter and every other one refuses with its own reason', () => {
  for (const [composer, expected] of Object.entries(COMPOSER_EXPECTATION) as Array<[ComposerContent, WakeRedriveRefusal | 'redrive']>) {
    const decision = decideWakeRedrive({ ...READY, composer })
    if (expected === 'redrive') {
      assert.deepEqual(decision, { action: 'redrive', keys: 'enter_only' }, composer)
    } else {
      assert.deepEqual(decision, { action: 'refuse', reason: expected }, composer)
    }
  }
})

test('AC2: the module and the test agree on the composer map, so neither can drift alone', () => {
  // If these ever disagree the production map is the source of truth and this test is stale.
  assert.deepEqual(
    Object.keys(COMPOSER_EXPECTATION).sort(),
    Object.keys(COMPOSER_REFUSAL).sort()
  )
  for (const [composer, refusal] of Object.entries(COMPOSER_REFUSAL) as Array<[ComposerContent, WakeRedriveRefusal | null]>) {
    assert.equal(COMPOSER_EXPECTATION[composer], refusal ?? 'redrive', composer)
  }
})

test('AC3: user input outranks a moved binding, so the audit says we saw the typing', () => {
  // Both conditions hold. The recorded reason decides whether an operator asking "did you type
  // into my pane" gets an answer about their input or about bookkeeping.
  const decision = decideWakeRedrive({ ...READY, userInput: true, bindingUnchanged: false })
  assert.deepEqual(decision, { action: 'refuse', reason: 'user_input_present' })
})

test('AC2: the prompt is never submitted twice even once the pane looks perfect again', () => {
  const after = nextWakeSubmissionState('redriven', { verified: false, busyWithPromptQueued: false })
  assert.equal(after, 'redriven')
  assert.deepEqual(
    decideWakeRedrive({ ...READY, state: after }),
    { action: 'refuse', reason: 'already_redriven' }
  )
})

// AC4. The dangerous case is not refusing while busy -- it is what happens when the turn ends.
test('AC4: a prompt inserted before busy was recognised stays ineligible after the turn finishes', () => {
  const stale = nextWakeSubmissionState('inserted', { verified: false, busyWithPromptQueued: true })
  assert.equal(stale, 'stale')

  // Turn over, pane idle, our prompt sitting there. Without the stale latch this is the allow case.
  assert.deepEqual(
    decideWakeRedrive({ ...READY, state: stale }),
    { action: 'refuse', reason: 'not_eligible' }
  )
})

test('AC4: stale is a latch, not a mood', () => {
  let state: WakeSubmissionState = 'stale'
  for (const observed of [{ verified: false, busyWithPromptQueued: false }, { verified: false, busyWithPromptQueued: true }]) {
    state = nextWakeSubmissionState(state, observed)
    assert.equal(state, 'stale')
  }
})

test('a claim still verifies a stale wake, because the agent evidently ran it', () => {
  assert.equal(
    nextWakeSubmissionState('stale', { verified: true, busyWithPromptQueued: false }),
    'verified'
  )
})

// AC1. The absent input is the assertion: insertion success is not a parameter at all.
test('AC1: submission needs turn, action or claim evidence -- insertion alone is not submission', () => {
  assert.equal(
    isWakeSubmissionVerified({ paneTurnStarted: false, downstreamActionRecorded: false, claimObserved: false }),
    false
  )
  for (const key of ['paneTurnStarted', 'downstreamActionRecorded', 'claimObserved'] as const) {
    const evidence = { paneTurnStarted: false, downstreamActionRecorded: false, claimObserved: false, [key]: true }
    assert.equal(isWakeSubmissionVerified(evidence), true, key)
  }
})

// AC5.
test('AC5: two ticks carrying the same prompt to the same binding coalesce', () => {
  assert.equal(
    wakeSubmissionFingerprint('binding-1', 'codorq-wake: check in'),
    wakeSubmissionFingerprint('binding-1', 'codorq-wake: check in')
  )
})

test('AC5: a different prompt or a different binding is a different attempt', () => {
  assert.notEqual(
    wakeSubmissionFingerprint('binding-1', 'codorq-wake: a'),
    wakeSubmissionFingerprint('binding-1', 'codorq-wake: b')
  )
  assert.notEqual(
    wakeSubmissionFingerprint('binding-1', 'codorq-wake: a'),
    wakeSubmissionFingerprint('binding-2', 'codorq-wake: a')
  )
})

test('AC5: the fingerprint cannot be forged by a prompt containing the separator', () => {
  // Without the length prefix these two collide, and one pane's wake would silently suppress
  // another's.
  assert.notEqual(
    wakeSubmissionFingerprint('b', '::x'),
    wakeSubmissionFingerprint('b::', 'x')
  )
})

// AC6.
test('AC6: a verified submission with no claim past the deadline releases and alerts once', () => {
  assert.deepEqual(
    decideUnclaimedRecovery({ state: 'verified', claimObserved: false, claimDeadlineElapsed: true }),
    { action: 'release', alertLead: true }
  )
})

test('AC6: the alert fires on the transition only, so a wake storm is not traded for an alert storm', () => {
  assert.deepEqual(
    decideUnclaimedRecovery({ state: 'abandoned', claimObserved: false, claimDeadlineElapsed: true }),
    { action: 'wait' }
  )
})

test('AC6: waits while the deadline is open, and a claim ends it', () => {
  assert.deepEqual(
    decideUnclaimedRecovery({ state: 'verified', claimObserved: false, claimDeadlineElapsed: false }),
    { action: 'wait' }
  )
  assert.deepEqual(
    decideUnclaimedRecovery({ state: 'verified', claimObserved: true, claimDeadlineElapsed: true }),
    { action: 'wait' }
  )
})

test('AC6: an unverified wake is not released, because nothing proved it ever arrived', () => {
  // Releasing here would recover an assignment whose wake may simply still be in flight.
  assert.deepEqual(
    decideUnclaimedRecovery({ state: 'inserted', claimObserved: false, claimDeadlineElapsed: true }),
    { action: 'wait' }
  )
})

// ---------- The durable stamp (AC1's recording half) ----------

const INSERTED = wakeInsertedRecord({
  bindingId: 'binding-1',
  prompt: 'codorq-wake: check in',
  agentId: 'dev-1',
  target: 'codorq:1.3',
  at: '2026-09-21T12:00:00.000Z'
})

test('AC1: a freshly inserted wake is recorded as inserted, never as submitted', () => {
  assert.equal(INSERTED.state, 'inserted')
  assert.equal(INSERTED.insertedAt, '2026-09-21T12:00:00.000Z')
  assert.equal(INSERTED.verifiedAt, undefined)
})

test('AC1: an observation carrying turn evidence promotes it to verified and stamps when', () => {
  const next = applyWakeSubmissionObservation(INSERTED, {
    fingerprint: INSERTED.fingerprint,
    at: '2026-09-21T12:00:05.000Z',
    verified: true,
    busyWithPromptQueued: false
  })
  assert.equal(next?.state, 'verified')
  assert.equal(next?.verifiedAt, '2026-09-21T12:00:05.000Z')
})

// The churn property. cd613b18 had to fix a sweep that rewrote unchanged rows every cycle and
// flooded the lead delta; a per-tick observer is exactly the shape that reintroduces it.
test('an observation that changes nothing returns null so no row is written', () => {
  assert.equal(
    applyWakeSubmissionObservation(INSERTED, {
      fingerprint: INSERTED.fingerprint,
      at: '2026-09-21T12:00:05.000Z',
      verified: false,
      busyWithPromptQueued: false
    }),
    null
  )
})

test('a terminal record is never rewritten, however many times it is observed', () => {
  const verified = applyWakeSubmissionObservation(INSERTED, {
    fingerprint: INSERTED.fingerprint, at: '2026-09-21T12:00:05.000Z', verified: true, busyWithPromptQueued: false
  })!
  for (const verifiedAgain of [true, false]) {
    assert.equal(
      applyWakeSubmissionObservation(verified, {
        fingerprint: verified.fingerprint, at: '2026-09-21T12:09:00.000Z', verified: verifiedAgain, busyWithPromptQueued: true
      }),
      null
    )
  }
})

test('an observation of a DIFFERENT attempt to the same pane is not ours to advance', () => {
  const other = wakeSubmissionFingerprint('binding-1', 'codorq-wake: something else')
  assert.notEqual(other, INSERTED.fingerprint)
  assert.equal(
    applyWakeSubmissionObservation(INSERTED, {
      fingerprint: other, at: '2026-09-21T12:00:05.000Z', verified: true, busyWithPromptQueued: false
    }),
    null
  )
})

test('AC4 via the stamp: a busy pane latches the record stale and it never later verifies by itself', () => {
  const stale = applyWakeSubmissionObservation(INSERTED, {
    fingerprint: INSERTED.fingerprint, at: '2026-09-21T12:00:05.000Z', verified: false, busyWithPromptQueued: true
  })
  assert.equal(stale?.state, 'stale')
  assert.equal(
    applyWakeSubmissionObservation(stale!, {
      fingerprint: stale!.fingerprint, at: '2026-09-21T12:10:00.000Z', verified: false, busyWithPromptQueued: false
    }),
    null,
    'an idle pane later does not un-stale it'
  )
})

test('no record means nothing to advance, rather than an invented one', () => {
  assert.equal(
    applyWakeSubmissionObservation(undefined, {
      fingerprint: 'x', at: '2026-09-21T12:00:00.000Z', verified: true, busyWithPromptQueued: false
    }),
    null
  )
})

test('each insertion receives a fresh durable attempt correlation even for the same pane and prompt', () => {
  const first = wakeInsertedRecord({ bindingId: 'binding-1', prompt: 'codorq-wake: check-in', agentId: 'agent-1', at: '2026-09-21T12:00:00.000Z' })
  const second = wakeInsertedRecord({ bindingId: 'binding-1', prompt: 'codorq-wake: check-in', agentId: 'agent-1', at: '2026-09-21T12:00:00.000Z' })
  assert.equal(first.fingerprint, second.fingerprint, 'content matching remains stable across ticks')
  assert.notEqual(first.submissionAttemptId, second.submissionAttemptId, 'each actual insertion has its own owner/correlation')
})
