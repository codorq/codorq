// Reading a live transcript has one rule that matters: never move the viewport under the reader.
// A view opens at the newest message and keeps following while the reader is already at the
// bottom; the moment they scroll up to read something, the viewport freezes and new messages are
// counted instead of chasing them down the page.
//
// Kept as a pure state machine so the behaviour is testable without a DOM.

export interface ScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export interface FollowState {
  following: boolean
  unread: number
  /** Newest message the reader has actually seen; the unread count is measured from here. */
  lastSeenId?: number
}

/**
 * A few pixels of slack: browsers report fractional scroll positions, and a reader who is visually
 * at the bottom should not lose follow because of a rounding remainder.
 */
export const BOTTOM_THRESHOLD_PX = 24

export function isAtBottom(metrics: ScrollMetrics, threshold = BOTTOM_THRESHOLD_PX): boolean {
  const distance = metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop
  return distance <= threshold
}

export function initialFollowState(newestId?: number): FollowState {
  return { following: true, unread: 0, lastSeenId: newestId }
}

/**
 * The reader scrolled. Reaching the bottom resumes following and clears the count; leaving it
 * freezes the viewport.
 */
export function onScroll(state: FollowState, metrics: ScrollMetrics, newestId?: number): FollowState {
  if (isAtBottom(metrics)) return { following: true, unread: 0, lastSeenId: newestId ?? state.lastSeenId }
  return { ...state, following: false }
}

/**
 * New messages arrived. While following, they are seen immediately; while frozen, only messages
 * newer than the last seen one are counted, so a refetch that re-delivers the same page does not
 * inflate the badge.
 */
export function onMessages(state: FollowState, messageIds: number[]): FollowState {
  const newestId = messageIds.length > 0 ? messageIds[messageIds.length - 1] : state.lastSeenId
  if (state.following) return { following: true, unread: 0, lastSeenId: newestId }
  const lastSeen = state.lastSeenId
  const unread = lastSeen === undefined
    ? messageIds.length
    : messageIds.filter((id) => id > lastSeen).length
  return { ...state, unread }
}

/** The reader pressed Jump to latest. */
export function onJumpToLatest(state: FollowState, newestId?: number): FollowState {
  return { following: true, unread: 0, lastSeenId: newestId ?? state.lastSeenId }
}

export function unreadLabel(unread: number): string {
  if (unread <= 0) return 'Jump to latest'
  return `Jump to latest (${unread} new ${unread === 1 ? 'message' : 'messages'})`
}
