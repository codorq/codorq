import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatTs } from '../utils'
import { AgentName } from '../shared/agentNames'
import { HistoryNotice, noticeFingerprint } from './historyNotice'
import { normalizeConversationDisplayText } from './displayText'
import { ConversationMessageBody } from './ConversationMessageBody'
import {
  initialFollowState,
  onJumpToLatest,
  onMessages,
  onScroll,
  unreadLabel,
  type FollowState
} from './followState'
import {
  buildConversationStream,
  PLACEHOLDER_COPY,
  selectConversationPlaceholder,
  toConversationPageView,
  type ConversationApiPage,
  type ConversationMessageView,
  type ConversationPageView,
  type ConversationPlaceholder,
  type ConversationStreamEntry,
  type HistoryBreakView
} from './conversationStream'

export type {
  ConversationMessageView,
  ConversationPageView,
  HistoryBreakView,
  CaptureStatusView,
  LeadAttribution
} from './conversationStream'

type LoadParams = { namespace?: string; workspaceId: string; agentId?: string; query?: string; before?: string }

type Props = {
  workspaceId: string
  namespace?: string
  onPageChange?: (page: ConversationPageView | undefined) => void
  /** Omit for the workspace-wide Operator ↔ lead transcript. */
  agentId?: string
  title: string
  /** The conversation agent's display name, for messages stored without one. */
  agentDisplayName?: string
  /** Injected so the view can be exercised without a network. */
  load?: (params: LoadParams) => Promise<ConversationPageView>
  pollMs?: number
  /** Narrows the rendered run, e.g. to operator and lead turns only. */
  selectMessages?: (messages: ConversationMessageView[]) => ConversationMessageView[]
}

async function fetchConversation(params: LoadParams): Promise<ConversationPageView> {
  const search = new URLSearchParams({ workspaceId: params.workspaceId })
  if (params.namespace) search.set('namespace', params.namespace)
  if (params.agentId) search.set('agentId', params.agentId)
  if (params.query) search.set('q', params.query)
  if (params.before !== undefined) search.set('before', params.before)
  const res = await fetch(`/api/conversation?${search.toString()}`)
  if (!res.ok) throw new Error(`Conversation request failed (${res.status})`)
  return toConversationPageView(await res.json() as ConversationApiPage)
}

interface OlderHistory {
  messages: ConversationMessageView[]
  breaks: HistoryBreakView[]
  cursor?: string
  hasOlder: boolean
}

const NO_OLDER: OlderHistory = { messages: [], breaks: [], hasOlder: false }

/**
 * The transcript itself, with no data fetching of its own.
 *
 * Split out so every state the contract requires — each empty case, each kind of hole, each
 * attribution value, paging — can be rendered and asserted from a fixture. A state that can only
 * be reached by winning a race with an effect is a state nobody verifies.
 */
export function ConversationTranscript({
  stream,
  placeholder,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  agentNames,
  noticeScope
}: {
  stream: ConversationStreamEntry[]
  placeholder: ConversationPlaceholder | null
  hasOlder?: boolean
  loadingOlder?: boolean
  onLoadOlder?: () => void
  /** Display names for agents whose messages were stored without one. */
  agentNames?: (agentId: string) => string | undefined
  noticeScope?: string
}) {
  return (
    <>
      {hasOlder && (!placeholder || placeholder.kind === 'older-only') && (
        <button
          className="secondary conversation-load-older"
          onClick={onLoadOlder}
          disabled={loadingOlder || !onLoadOlder}
        >
          {loadingOlder ? 'Loading older messages...' : 'Load older messages'}
        </button>
      )}

      {placeholder && placeholder.kind !== 'error' && (
        <p className={`muted conversation-placeholder conversation-placeholder-${placeholder.kind}`}>
          {PLACEHOLDER_COPY[placeholder.kind]}
        </p>
      )}

      {!placeholder && stream.map((entry) => entry.kind === 'break' ? (
        <HistoryNotice key={`${noticeScope}:${noticeFingerprint(entry.historyBreak)}`} notice={entry.historyBreak} scope={noticeScope} />
      ) : (
        <article
          key={entry.message.id}
          className={`conversation-message conversation-role-${entry.message.role}`}
        >
          <div className="conversation-message-head">
            <strong>{entry.message.role === 'operator' ? 'Operator' : <AgentName id={entry.message.agentId} displayName={(entry.message.displayName !== entry.message.agentId ? entry.message.displayName : undefined) || agentNames?.(entry.message.agentId)} />}</strong>
            {entry.message.role === 'agent' && entry.message.leadAttribution === 'lead' && (
              <span className="badge conversation-lead-badge" title="Held lead when this was written">Lead</span>
            )}
            <span className="muted">{formatTs(entry.message.occurredAt)}</span>
          </div>
          <ConversationMessageBody content={normalizeConversationDisplayText(entry.message.content)} attachments={entry.message.attachments} />
        </article>
      ))}
    </>
  )
}

export function ConversationView(props: Props) {
  return <ConversationReader key={JSON.stringify([props.namespace, props.workspaceId, props.agentId])} {...props} />
}

function ConversationReader({
  workspaceId,
  namespace,
  onPageChange,
  agentId,
  title,
  agentDisplayName,
  load = fetchConversation,
  pollMs = 4000,
  selectMessages
}: Props) {
  const [page, setPage] = useState<ConversationPageView | undefined>(undefined)
  const [older, setOlder] = useState<OlderHistory>(NO_OLDER)
  const [query, setQuery] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [follow, setFollow] = useState<FollowState>(() => initialFollowState())
  const [refreshedAt, setRefreshedAt] = useState<string>()
  const generation = useRef(0)
  const latestRequest = useRef(0)
  const olderRequest = useRef(0)
  const onPageChangeRef = useRef(onPageChange)
  onPageChangeRef.current = onPageChange
  const listRef = useRef<HTMLDivElement | null>(null)
  // The refresh below reads the page and older history it replaces, so it must not see stale state.
  const pageRef = useRef<ConversationPageView | undefined>(undefined)
  const olderRef = useRef<OlderHistory>(NO_OLDER)
  const replaceOlder = useCallback((next: OlderHistory | ((current: OlderHistory) => OlderHistory)) => {
    olderRef.current = typeof next === 'function' ? next(olderRef.current) : next
    setOlder(olderRef.current)
  }, [])

  const refresh = useCallback(async (activeQuery: string) => {
    const scope = generation.current
    const request = ++latestRequest.current
    const current = () => scope === generation.current && request === latestRequest.current
    try {
      const next = await load({ namespace, workspaceId, agentId, query: activeQuery || undefined })
      if (!current()) return
      const previous = pageRef.current
      if (previous && olderRef.current !== NO_OLDER) {
        // Older pages end where the previous newest page began. Rows the new newest page no longer
        // holds move into older history so nothing between the two disappears (finding 4894e3d9).
        // When more rows arrived than one page holds, the pages no longer meet, so older history is
        // dropped rather than joined across a hole; the reader can load it again.
        const nextIds = new Set(next.messages.map((message) => message.id))
        const previousNewest = previous.messages.at(-1)
        const meets = !next.hasOlder || !previousNewest || nextIds.has(previousNewest.id)
        if (!meets) { olderRequest.current++; setLoadingOlder(false) }
        replaceOlder(meets
          ? (current) => ({
              ...current,
              messages: [...current.messages, ...previous.messages.filter((message) => !nextIds.has(message.id))],
              breaks: [...current.breaks, ...(previous.breaks ?? [])]
            })
          : NO_OLDER)
      }
      pageRef.current = next
      setPage(next)
      setRefreshedAt(new Date().toISOString())
      onPageChangeRef.current?.(next)
      setFollow((current) => onMessages(current, next.messages.map((m) => m.id)))
      setError(null)
    } catch (err) {
      if (!current()) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) setLoading(false)
    }
  }, [load, namespace, workspaceId, agentId])

  useEffect(() => {
    generation.current++
    olderRequest.current++
    setPage(undefined)
    onPageChangeRef.current?.(undefined)
    setError(null)
    setLoadingOlder(false)
    setFollow(initialFollowState())
    setRefreshedAt(undefined)
    setLoading(true)
    // A new search is a different run of history, so pages already fetched no longer belong to it.
    pageRef.current = undefined
    replaceOlder(NO_OLDER)
    void refresh(query)
    return () => { generation.current++; olderRequest.current++ }
  }, [refresh, query, replaceOlder])

  useEffect(() => {
    if (pollMs <= 0) return
    const timer = setInterval(() => void refresh(query), pollMs)
    return () => clearInterval(timer)
  }, [refresh, query, pollMs])

  // Identity, not emptiness: an older page can legitimately hold no rows for this audience, and
  // its cursor is still how far the reader has paged.
  const olderLoaded = older !== NO_OLDER
  const olderCursor = olderLoaded ? older.cursor : page?.olderCursor
  const hasOlder = olderLoaded ? older.hasOlder : Boolean(page?.hasOlder)

  const loadOlder = useCallback(async () => {
    if (!olderCursor || loadingOlder) return
    const scope = generation.current
    const request = ++olderRequest.current
    const current = () => scope === generation.current && request === olderRequest.current
    setLoadingOlder(true)
    try {
      const previous = await load({ namespace, workspaceId, agentId, query: query || undefined, before: olderCursor })
      if (!current()) return
      replaceOlder((current) => ({
        messages: [...previous.messages, ...current.messages],
        breaks: [...(previous.breaks ?? []), ...current.breaks],
        cursor: previous.olderCursor,
        hasOlder: previous.hasOlder
      }))
      setError(null)
    } catch (err) {
      if (!current()) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) setLoadingOlder(false)
    }
  }, [load, namespace, workspaceId, agentId, query, olderCursor, loadingOlder, replaceOlder])

  const combined = useMemo<ConversationPageView | undefined>(() => {
    if (!page) return undefined
    const messages = [...older.messages, ...page.messages]
    return {
      ...page,
      messages: selectMessages ? selectMessages(messages) : messages,
      // The withheld interval arrives on every page with one id; show it once.
      breaks: [...new Map([...older.breaks, ...(page.breaks ?? [])].map((entry) => [entry.id, entry])).values()]
    }
  }, [page, older, selectMessages])

  // Only ever scroll for a reader who is still at the bottom; a frozen viewport stays put.
  useEffect(() => {
    if (!follow.following) return
    const node = listRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [combined, follow.following])

  const newestId = useMemo(() => combined?.messages.at(-1)?.id, [combined])

  const handleScroll = useCallback(() => {
    const node = listRef.current
    if (!node) return
    setFollow((current) => onScroll(current, {
      scrollTop: node.scrollTop,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight
    }, newestId))
  }, [newestId])

  const jumpToLatest = useCallback(() => {
    setFollow((current) => onJumpToLatest(current, newestId))
    const node = listRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [newestId])

  const placeholder = selectConversationPlaceholder({ page: combined, loading, error, query, hasOlder })
  const stream = combined ? buildConversationStream(combined) : []

  return (
    <section className="conversation-view" aria-label={title}>
      <div className="conversation-view-head">
        <h4>{title}</h4>
        <div className="conversation-view-controls">
          <label className="conversation-search">
            <span className="visually-hidden">Search this conversation</span>
            <input
              type="search"
              value={query}
              placeholder="Search messages"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        </div>
      </div>

      {page && <p className="muted conversation-freshness">
        {page.messages.at(-1) ? `Latest message ${formatTs(page.messages.at(-1)!.occurredAt)} · ` : ''}
        {refreshedAt ? `Checked ${formatTs(refreshedAt)}` : ''}
      </p>}

      {error && (
        <p className="danger-text conversation-error" role="alert">
          Conversation unavailable: {error}{' '}
          <button className="secondary" onClick={() => void refresh(query)}>Retry</button>
        </p>
      )}

      <div
        className="conversation-messages"
        ref={listRef}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        tabIndex={0}
      >
        <ConversationTranscript
          stream={stream}
          placeholder={placeholder}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={olderCursor ? () => void loadOlder() : undefined}
          noticeScope={JSON.stringify([namespace || 'work', workspaceId, agentId || 'operator-lead'])}
          agentNames={(id) => (id === agentId ? agentDisplayName : undefined)}
        />
      </div>

      {!follow.following && (
        <button className="secondary conversation-jump" onClick={jumpToLatest}>
          {unreadLabel(follow.unread)}
        </button>
      )}
    </section>
  )
}
