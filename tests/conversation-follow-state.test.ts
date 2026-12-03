import test from 'node:test'
import assert from 'node:assert/strict'
import {
  initialFollowState,
  isAtBottom,
  onJumpToLatest,
  onMessages,
  onScroll,
  unreadLabel
} from '../web/src/conversation/followState.js'

const atBottom = { scrollTop: 800, scrollHeight: 1000, clientHeight: 200 }
const scrolledUp = { scrollTop: 100, scrollHeight: 1000, clientHeight: 200 }

test('a view opens at the newest message and follows', () => {
  const state = initialFollowState(42)
  assert.equal(state.following, true)
  assert.equal(state.unread, 0)
  assert.equal(state.lastSeenId, 42)
})

test('bottom detection tolerates fractional scroll positions', () => {
  assert.equal(isAtBottom(atBottom), true)
  assert.equal(isAtBottom({ scrollTop: 799.6, scrollHeight: 1000, clientHeight: 200 }), true)
  assert.equal(isAtBottom(scrolledUp), false)
})

test('scrolling up freezes the viewport and returning to the bottom resumes following', () => {
  const frozen = onScroll(initialFollowState(1), scrolledUp)
  assert.equal(frozen.following, false)

  const resumed = onScroll(frozen, atBottom, 7)
  assert.equal(resumed.following, true)
  assert.equal(resumed.unread, 0)
  assert.equal(resumed.lastSeenId, 7)
})

test('new messages are counted only while frozen, and only the ones the reader has not seen', () => {
  const following = onMessages(initialFollowState(1), [1, 2, 3])
  assert.equal(following.unread, 0, 'a reader at the bottom sees them as they arrive')
  assert.equal(following.lastSeenId, 3)

  const frozen = onScroll(following, scrolledUp)
  const withNew = onMessages(frozen, [1, 2, 3, 4, 5])
  assert.equal(withNew.unread, 2)
  assert.equal(withNew.following, false)
  assert.equal(withNew.lastSeenId, 3, 'the anchor does not move while frozen')
})

test('a refetch that redelivers the same page does not inflate the unread count', () => {
  const frozen = onScroll(onMessages(initialFollowState(), [1, 2, 3]), scrolledUp)
  const first = onMessages(frozen, [1, 2, 3, 4])
  const refetched = onMessages(first, [1, 2, 3, 4])
  assert.equal(first.unread, 1)
  assert.equal(refetched.unread, 1, 'the same message is not counted twice')
})

test('jump to latest resumes following and clears the badge', () => {
  const frozen = onMessages(onScroll(initialFollowState(1), scrolledUp), [1, 2, 3])
  assert.ok(frozen.unread > 0)
  const jumped = onJumpToLatest(frozen, 3)
  assert.equal(jumped.following, true)
  assert.equal(jumped.unread, 0)
  assert.equal(jumped.lastSeenId, 3)
})

test('the jump control announces how much is waiting', () => {
  assert.equal(unreadLabel(0), 'Jump to latest')
  assert.equal(unreadLabel(1), 'Jump to latest (1 new message)')
  assert.equal(unreadLabel(4), 'Jump to latest (4 new messages)')
})
