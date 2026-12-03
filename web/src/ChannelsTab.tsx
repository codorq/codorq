import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import type { ConfigResponse, ChannelMessage, ChannelTopicSummary, Paged, NamespaceAgentEntry } from './types'
import { fetchJson, formatTs } from './utils'
import { RawJsonDetails, StructuredDataSummary } from './components'
import { useLiveEvents } from './lib/useLiveEvents'
import { activateOnEnterOrSpace } from './a11y'
import { readWorkspaceIdFromLocation, subscribeToWorkspaceScope } from './shared/workspaceScope'

type Section = 'inbox' | 'agents' | 'workspaces' | 'sent' | 'admin'

const OPERATOR_SENDER = 'Operator'
const ROLE_OPTIONS = ['lead', 'reviewer', 'qa', 'dev', 'maintenance_dev', 'docs_dev', 'backend_dev', 'frontend_dev']

function agentContext(agent: NamespaceAgentEntry): string {
  return `${agent.displayName} · ID ${agent.id} · workspace ${agent.workspaceTitle || agent.workspaceId} (${agent.workspaceId}) · registry ${agent.status} · roles ${agent.roles.join(', ') || 'none'}`
}

function getLastRead(key: string): string {
  try { return localStorage.getItem(`ch-read-${key}`) ?? '' } catch { return '' }
}
function setLastRead(key: string, messages: ChannelMessage[]) {
  const latest = messages.reduce((max, m) => (m.timestamp > max ? m.timestamp : max), '')
  if (latest) { try { localStorage.setItem(`ch-read-${key}`, latest) } catch { /* noop */ } }
}
function countUnread(messages: ChannelMessage[], key: string): number {
  const lr = getLastRead(key)
  if (!lr) return messages.length
  return messages.filter((m) => m.timestamp > lr).length
}

function isAutoEvent(msg: ChannelMessage): boolean {
  return Boolean(msg.eventType || (msg.metadata as Record<string, unknown> | undefined)?.['event'])
}
function isInboxMsg(msg: ChannelMessage, workspaceId: string | null): boolean {
  if (isAutoEvent(msg)) return false
  if (workspaceId && msg.topic === `workspace/${workspaceId}/human`) return true
  if (msg.topic.includes('/operator')) return true
  const aud = (msg.metadata as Record<string, unknown> | undefined)?.['audience']
  return Array.isArray(aud) && (aud as Array<Record<string, string>>).some((a) => a['type'] === 'human')
}
function isSentMsg(msg: ChannelMessage, sender: string): boolean {
  return !isAutoEvent(msg) && msg.sender === sender
}
function agentIdFromTopic(topic: string): string | null {
  return topic.match(/^workspace\/[^/]+\/agent\/(.+)$/)?.[1] ?? null
}

export function ChannelsTab({ namespace, config }: { namespace: string; config: ConfigResponse }) {
  const [section, setSection] = useState<Section>('inbox')
  const [allMessages, setAllMessages] = useState<ChannelMessage[]>([])
  const [topics, setTopics] = useState<ChannelTopicSummary[]>([])
  const [agents, setAgents] = useState<NamespaceAgentEntry[]>([])
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null)
  const [historyCache, setHistoryCache] = useState<Map<string, ChannelMessage[]>>(new Map())
  const [status, setStatus] = useState<Record<string, unknown> | null>(null)
  const [channelError, setChannelError] = useState('')
  // Empty lists are only true once a refresh has succeeded (task 0f351781).
  const [loaded, setLoaded] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [unreadTick, setUnreadTick] = useState(0)
  const [sentFilter, setSentFilter] = useState('')

  // Compose state
  const [sender, setSender] = useState(OPERATOR_SENDER)
  const [note, setNote] = useState('')
  const [eventType, setEventType] = useState('instruction')
  const [audienceType, setAudienceType] = useState<'broadcast' | 'agent' | 'role' | 'here'>('broadcast')
  const [audienceTarget, setAudienceTarget] = useState('')
  const [postingMessage, setPostingMessage] = useState(false)

  // Transport admin state
  const [socketPath, setSocketPath] = useState(config.channel.socketPath)
  const [historyDir, setHistoryDir] = useState(config.channel.historyDir)
  const [presenceTtlMs, setPresenceTtlMs] = useState(String(config.channel.presenceTtlMs))
  const [startingServer, setStartingServer] = useState(false)
  const [stoppingServer, setStoppingServer] = useState(false)

  const refreshInFlight = useRef(false)

  const [workspaceId, setWorkspaceId] = useState<string | null>(() => readWorkspaceIdFromLocation() || null)
  useEffect(() => subscribeToWorkspaceScope((id) => setWorkspaceId(id || null)), [])

  const inboxMessages = useMemo(
    () => allMessages.filter((m) => isInboxMsg(m, workspaceId)).sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
    [allMessages, workspaceId]
  )
  const sentMessages = useMemo(
    () => allMessages.filter((m) => isSentMsg(m, sender)).sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
    [allMessages, sender]
  )
  const agentThreads = useMemo(() => {
    const map = new Map<string, ChannelMessage[]>()
    for (const msg of allMessages) {
      const id = agentIdFromTopic(msg.topic)
      if (id) {
        const arr = map.get(id) ?? []
        arr.push(msg)
        map.set(id, arr)
      }
    }
    return map
  }, [allMessages])
  const workspaceTopics = useMemo(
    () => topics.filter((t) => t.topic.startsWith('workspace/')),
    [topics]
  )
  const topicParticipants = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const msg of allMessages) {
      const s = msg.sender || 'unknown'
      const set = map.get(msg.topic) ?? new Set()
      set.add(s)
      map.set(msg.topic, set)
    }
    return map
  }, [allMessages])

  const refresh = useCallback(async () => {
    if (refreshInFlight.current) return
    refreshInFlight.current = true
    setRefreshing(true)
    try {
      const [statusData, topicsData, agentsData, histData] = await Promise.all([
        fetchJson<Record<string, unknown>>('/api/channels/status'),
        fetchJson<{ topics: ChannelTopicSummary[] }>('/api/channels/topics'),
        fetchJson<{ agents: NamespaceAgentEntry[] }>(`/api/workspaces/agents?namespace=${encodeURIComponent(namespace)}`),
        fetchJson<Paged<ChannelMessage>>('/api/channels/history?pageSize=500')
      ])
      setStatus(statusData)
      setTopics(topicsData.topics ?? [])
      setAgents(agentsData.agents ?? [])
      setAllMessages(histData.items ?? [])
      setHistoryCache(new Map()) // invalidate on full refresh
      setChannelError('')
      setLoaded(true)
    } catch (err) {
      setChannelError(err instanceof Error ? err.message : String(err))
    } finally {
      refreshInFlight.current = false
      setRefreshing(false)
    }
  }, [namespace])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 10000)
    return () => clearInterval(timer)
  }, [refresh])

  // Refresh when a channel message is posted via SSE
  const { latestEvent } = useLiveEvents({ types: ['channel.posted'] })
  useEffect(() => {
    if (latestEvent?.type === 'channel.posted') void refresh()
  }, [latestEvent, refresh])

  // Fetch topic-specific history on demand and cache it
  const fetchTopicHistory = useCallback((topic: string) => {
    if (historyCache.has(topic)) return
    fetchJson<Paged<ChannelMessage>>(`/api/channels/history?topic=${encodeURIComponent(topic)}&pageSize=200`)
      .then((data) => {
        setHistoryCache((prev) => {
          const next = new Map(prev)
          next.set(topic, data.items ?? [])
          return next
        })
      })
      .catch(() => {
        setHistoryCache((prev) => {
          const next = new Map(prev)
          next.set(topic, [])
          return next
        })
      })
  }, [historyCache])

  useEffect(() => {
    if (section === 'agents' && selectedAgentId && workspaceId) {
      fetchTopicHistory(`workspace/${workspaceId}/agent/${selectedAgentId}`)
    } else if ((section === 'workspaces' || section === 'admin') && selectedTopic) {
      fetchTopicHistory(selectedTopic)
    }
  }, [section, selectedAgentId, selectedTopic, workspaceId, fetchTopicHistory])

  const postMessage = useCallback(async (topic: string, threadAgentId?: string) => {
    if (!note.trim() || !topic) return
    if (threadAgentId && !agents.some((agent) => agent.id === threadAgentId)) return
    if (audienceType === 'agent' && !agents.some((agent) => agent.id === audienceTarget)) return
    if (audienceType === 'role' && !ROLE_OPTIONS.includes(audienceTarget)) return
    setPostingMessage(true)
    try {
      const msgBody = JSON.stringify({ event: eventType, note: note.trim() })
      const audience =
        audienceType === 'here' ? [{ type: 'here' }]
          : audienceType === 'agent' && audienceTarget ? [{ type: 'agent', agentId: audienceTarget }]
            : audienceType === 'role' && audienceTarget ? [{ type: 'role', role: audienceTarget }]
              : [{ type: 'broadcast' }]
      await fetchJson('/api/channels/post', {
        method: 'POST',
        body: { namespace, topic, sender, message: msgBody, audience, ...(eventType === 'instruction' ? { type: 'instruction' } : {}) }
      })
      setNote('')
      await refresh()
    } finally {
      setPostingMessage(false)
    }
  }, [note, eventType, audienceType, audienceTarget, namespace, sender, refresh, agents])

  const startServer = async () => {
    setStartingServer(true)
    try {
      await fetchJson('/api/channels/start', {
        method: 'POST',
        body: { socketPath, historyDir, presenceTtlMs: Number(presenceTtlMs) }
      })
      await refresh()
    } finally { setStartingServer(false) }
  }
  const stopServer = async () => {
    setStoppingServer(true)
    try {
      await fetchJson('/api/channels/stop', { method: 'POST', body: {} })
      await refresh()
    } finally { setStoppingServer(false) }
  }

  const inboxUnread = useMemo(
    () => countUnread(inboxMessages, '__inbox__'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inboxMessages, unreadTick]
  )

  const renderMessages = (msgs: ChannelMessage[], showTopic = false) => (
    <div className="events-scroll dense-events-scroll">
      {msgs.length === 0 && <p className="muted">No messages.</p>}
      {msgs.map((entry, i) => (
        <div className="dense-event-row event-channel" key={`${entry.timestamp}-${i}`}>
          <div className="dense-row-main">
            <span className="dense-row-time">{formatTs(entry.timestamp)}</span>
            {showTopic && <span className="dense-row-source muted" style={{ opacity: 0.6 }}>{entry.topic}</span>}
            <span className="dense-row-source">{entry.sender || 'unknown'}</span>
            <span className="dense-row-text">{entry.message}</span>
          </div>
          {entry.metadata && (
            <div className="dense-row-details">
              <StructuredDataSummary data={entry.metadata} />
            </div>
          )}
        </div>
      ))}
    </div>
  )

  const validAudience = audienceType === 'agent' ? agents.some((agent) => agent.id === audienceTarget) : audienceType === 'role' ? ROLE_OPTIONS.includes(audienceTarget) : true
  const renderCompose = (topic: string, threadAgentId?: string) => (
    <div className="channel-compose">
      <input
        className="channel-compose-input"
        placeholder={`Message ${topic}…`}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void postMessage(topic, threadAgentId) } }}
      />
      <button
        className={postingMessage ? 'is-busy' : ''}
        disabled={!note.trim() || postingMessage || !validAudience || Boolean(threadAgentId && !agents.some((agent) => agent.id === threadAgentId))}
        onClick={() => void postMessage(topic, threadAgentId)}
        style={{ flexShrink: 0 }}
      >
        {postingMessage ? '…' : 'Send'}
      </button>
    </div>
  )

  return (
    <div className="channels-shell">
      <nav className="channels-nav">
        <button
          className={`channels-nav-btn ${section === 'inbox' ? 'active' : ''}`}
          onClick={() => {
            setSection('inbox')
            setLastRead('__inbox__', inboxMessages)
            setUnreadTick((n) => n + 1)
          }}
        >
          Inbox
          {inboxUnread > 0 && <span className="channels-badge">{inboxUnread}</span>}
        </button>
        <button
          className={`channels-nav-btn ${section === 'agents' ? 'active' : ''}`}
          onClick={() => setSection('agents')}
        >
          Agents
        </button>
        <button
          className={`channels-nav-btn ${section === 'workspaces' ? 'active' : ''}`}
          onClick={() => setSection('workspaces')}
        >
          Workspace
        </button>
        <button
          className={`channels-nav-btn ${section === 'sent' ? 'active' : ''}`}
          onClick={() => setSection('sent')}
        >
          Sent
        </button>
        <button
          className={`channels-nav-btn ${section === 'admin' ? 'active' : ''}`}
          onClick={() => setSection('admin')}
        >
          Transport config
        </button>
        <div style={{ flex: 1 }} />
        <button
          className={`secondary ${refreshing ? 'is-busy' : ''}`}
          disabled={refreshing}
          onClick={() => void refresh()}
          style={{ padding: '4px 8px', fontSize: '0.75rem' }}
          title="Refresh"
        >
          {refreshing ? '…' : '↻'}
        </button>
        {channelError && (
          <span className="danger-text" style={{ fontSize: '0.7rem', padding: '0 4px' }} title={channelError}>
            Error
          </span>
        )}
      </nav>

      <div className="channels-content">
        {/* INBOX */}
        {section === 'inbox' && (
          <div className="channel-pane-full">
            <div className="toolbar">
              <h3 style={{ margin: 0 }}>Inbox</h3>
              <span className="muted">messages addressed to you</span>
            </div>
            {!loaded && channelError ? (
              <p className="danger-text" role="alert">
                Messages could not be loaded: {channelError}{' '}
                <button type="button" className="secondary" disabled={refreshing} onClick={() => void refresh()}>Retry</button>
              </p>
            ) : !loaded ? (
              <p className="muted" role="status">Loading messages…</p>
            ) : inboxMessages.length === 0 ? (
              <p className="muted">
                No messages yet. Messages addressed to the operator or workspace team will appear here.
              </p>
            ) : renderMessages(inboxMessages, true)}
          </div>
        )}

        {/* AGENT THREADS */}
        {section === 'agents' && (
          <div className="channels-split">
            <div className="channel-list-pane">
              <h4 style={{ margin: '0 0 0.5rem' }}>Agents</h4>
              <p className="muted">Agents in namespace {namespace}; thread topic uses {workspaceId ? `workspace ${workspaceId}` : 'no workspace'}.</p>
              {loaded && agents.length === 0 && <p className="muted">No agents registered.</p>}
              {!loaded && <p className="muted">{channelError ? 'Agents could not be loaded.' : 'Loading agents…'}</p>}
              {agents.map((agent) => {
                const msgs = agentThreads.get(agent.id) ?? []
                return (
                  <article
                    key={agent.id}
                    className={`event channel-topic ${selectedAgentId === agent.id ? 'channel-topic-selected' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-current={selectedAgentId === agent.id ? 'true' : undefined}
                    onClick={() => setSelectedAgentId(agent.id)}
                    onKeyDown={(event) => activateOnEnterOrSpace(event, () => setSelectedAgentId(agent.id))}
                    style={{ cursor: 'pointer' }}
                  >
                    <div className="event-head">
                      <strong>{agent.displayName}</strong>
                      <span className="muted-badge">{msgs.length}</span>
                    </div>
                    <p className="muted" style={{ margin: 0, fontSize: '0.75rem', overflowWrap: 'anywhere' }}>{agentContext(agent)}</p>
                  </article>
                )
              })}
            </div>
            <div className="channel-thread-pane">
              {!selectedAgentId && <p className="muted">Select an agent to view their thread.</p>}
              {selectedAgentId && (() => {
                const agent = agents.find((a) => a.id === selectedAgentId)
                const agentTopic = workspaceId
                  ? `workspace/${workspaceId}/agent/${selectedAgentId}`
                  : `agent/${selectedAgentId}`
                const cached = historyCache.get(agentTopic)
                const msgs = (cached ?? agentThreads.get(selectedAgentId) ?? [])
                  .slice()
                  .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
                return (
                  <>
                    <div className="toolbar" style={{ marginBottom: '0.5rem' }}>
                      <strong>{agent ? agentContext(agent) : `Unavailable agent ID ${selectedAgentId}`}</strong>
                      <span className="muted" style={{ fontSize: '0.75rem' }}>{agentTopic}</span>
                    </div>
                    <div style={{ flex: 1, overflow: 'hidden' }}>
                      {cached === undefined && <p className="muted">Loading…</p>}
                      {cached !== undefined && renderMessages(msgs)}
                    </div>
                    {!agent && <p role="alert">This selected agent is no longer in the namespace list. Select an available agent before sending.</p>}
                    {renderCompose(agentTopic, selectedAgentId)}
                  </>
                )
              })()}
            </div>
          </div>
        )}

        {/* WORKSPACE THREADS */}
        {section === 'workspaces' && (
          <div className="channels-split">
            <div className="channel-list-pane">
              <h4 style={{ margin: '0 0 0.5rem' }}>Topics</h4>
              {loaded && workspaceTopics.length === 0 && <p className="muted">No workspace topics yet.</p>}
              {!loaded && <p className="muted">{channelError ? 'Topics could not be loaded.' : 'Loading topics…'}</p>}
              {workspaceTopics.map((entry) => {
                const shortTopic = workspaceId
                  ? entry.topic.replace(`workspace/${workspaceId}/`, '')
                  : entry.topic
                return (
                  <article
                    key={entry.topic}
                    className={`event channel-topic ${selectedTopic === entry.topic ? 'channel-topic-selected' : ''}`}
                    role="button"
                    tabIndex={0}
                    aria-current={selectedTopic === entry.topic ? 'true' : undefined}
                    onClick={() => setSelectedTopic(entry.topic)}
                    onKeyDown={(event) => activateOnEnterOrSpace(event, () => setSelectedTopic(entry.topic))}
                    style={{ cursor: 'pointer' }}
                  >
                    <div className="event-head">
                      <strong>{shortTopic}</strong>
                      <span className="muted-badge">{entry.totalMessages}</span>
                    </div>
                    <p className="muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                      {formatTs(entry.lastTimestamp)} · {topicParticipants.get(entry.topic)?.size ?? 1} participants
                    </p>
                  </article>
                )
              })}
            </div>
            <div className="channel-thread-pane">
              {!selectedTopic && <p className="muted">Select a topic to view messages.</p>}
              {selectedTopic && (() => {
                const cached = historyCache.get(selectedTopic)
                const msgs = (cached ?? []).slice().sort((a, b) => a.timestamp.localeCompare(b.timestamp))
                return (
                  <>
                    <div className="toolbar" style={{ marginBottom: '0.5rem' }}>
                      <span className="muted" style={{ fontSize: '0.8rem' }}>{selectedTopic}</span>
                    </div>
                    <div style={{ flex: 1, overflow: 'hidden' }}>
                      {cached === undefined && <p className="muted">Loading…</p>}
                      {cached !== undefined && renderMessages(msgs)}
                    </div>
                    {renderCompose(selectedTopic)}
                  </>
                )
              })()}
            </div>
          </div>
        )}

        {/* SENT */}
        {section === 'sent' && (
          <div className="channel-pane-full">
            <div className="toolbar">
              <h3 style={{ margin: 0 }}>Sent</h3>
              <input
                placeholder="Filter by workspace or topic prefix…"
                value={sentFilter}
                onChange={(e) => setSentFilter(e.target.value)}
                style={{ flex: 1, maxWidth: 280 }}
              />
              <span className="muted" style={{ fontSize: '0.75rem' }}>as "{sender}"</span>
            </div>
            {!loaded ? (
              <p className="muted" role="status">{channelError ? 'Messages could not be loaded.' : 'Loading messages…'}</p>
            ) : sentMessages.length === 0 ? (
              <p className="muted">No posts from you yet. Use the compose area inside any agent or workspace thread.</p>
            ) : renderMessages(
              sentFilter
                ? sentMessages.filter((m) => m.topic.includes(sentFilter))
                : sentMessages,
              true
            )}
          </div>
        )}

        {/* TRANSPORT ADMIN */}
        {section === 'admin' && (
          <div className="channel-pane-full">
            <div className="toolbar" style={{ marginBottom: '1rem' }}>
              <h3 style={{ margin: 0 }}>Message Transport</h3>
              <span className="muted">Secondary configuration for local socket transport and raw topic inspect</span>
            </div>
            <details open={false}>
              <summary style={{ cursor: 'pointer', fontWeight: 600, marginBottom: '0.5rem' }}>
                Channel Server Config
              </summary>
              <div style={{ marginTop: '0.75rem' }}>
                {status ? <StructuredDataSummary data={status} /> : <p className="muted">Loading status…</p>}
                {status && <RawJsonDetails data={status} />}
                <label>
                  Socket:
                  <input value={socketPath} onChange={(e) => setSocketPath(e.target.value)} />
                </label>
                <label>
                  History dir:
                  <input value={historyDir} onChange={(e) => setHistoryDir(e.target.value)} />
                </label>
                <label>
                  Presence TTL (ms):
                  <input value={presenceTtlMs} onChange={(e) => setPresenceTtlMs(e.target.value)} />
                </label>
                <div className="button-row">
                  <button className={startingServer ? 'is-busy' : ''} disabled={startingServer} onClick={startServer}>
                    {startingServer ? 'Starting…' : 'Start'}
                  </button>
                  <button
                    className={`secondary ${stoppingServer ? 'is-busy' : ''}`.trim()}
                    disabled={stoppingServer}
                    onClick={stopServer}
                  >
                    {stoppingServer ? 'Stopping…' : 'Stop'}
                  </button>
                </div>
              </div>
            </details>

            <details style={{ marginTop: '1rem' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600, marginBottom: '0.5rem' }}>
                Raw Topic Browser
              </summary>
              <div style={{ marginTop: '0.75rem' }}>
                <div className="channel-list">
                  {topics.map((entry) => (
                    <article
                      key={entry.topic}
                      className={`event channel-topic ${selectedTopic === entry.topic ? 'channel-topic-selected' : ''}`}
                      role="button"
                      tabIndex={0}
                      aria-current={selectedTopic === entry.topic ? 'true' : undefined}
                      onClick={() => setSelectedTopic(entry.topic)}
                      onKeyDown={(event) => activateOnEnterOrSpace(event, () => setSelectedTopic(entry.topic))}
                      style={{ cursor: 'pointer' }}
                    >
                      <div className="event-head">
                        <strong>{entry.topic}</strong>
                        <span className="muted-badge">{entry.totalMessages}</span>
                      </div>
                      <p className="muted" style={{ margin: 0 }}>{formatTs(entry.lastTimestamp)}</p>
                    </article>
                  ))}
                </div>
                {selectedTopic && historyCache.has(selectedTopic) && (
                  <div style={{ marginTop: '1rem' }}>
                    <h4>{selectedTopic}</h4>
                    {renderMessages(
                      (historyCache.get(selectedTopic) ?? []).slice().sort((a, b) => a.timestamp.localeCompare(b.timestamp))
                    )}
                  </div>
                )}
              </div>
            </details>

            <details style={{ marginTop: '1rem' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600, marginBottom: '0.5rem' }}>
                Operator Post
              </summary>
              <div style={{ marginTop: '0.75rem' }}>
                <label>
                  Sender:
                  <input value={sender} onChange={(e) => setSender(e.target.value)} />
                </label>
                <label>
                  Topic:
                  <select value={selectedTopic ?? ''} onChange={(e) => setSelectedTopic(e.target.value)}>
                    <option value="">— select topic —</option>
                    {topics.map((t) => (
                      <option key={t.topic} value={t.topic}>{t.topic}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Audience:
                  <select value={audienceType} onChange={(e) => { setAudienceType(e.target.value as typeof audienceType); setAudienceTarget('') }}>
                    <option value="broadcast">@broadcast</option>
                    <option value="here">@here</option>
                    <option value="agent">@agent</option>
                    <option value="role">@role</option>
                  </select>
                </label>
                {audienceType === 'agent' && (
                  <label>
                    Agent:
                    <select value={audienceTarget} onChange={(e) => setAudienceTarget(e.target.value)}>
                      <option value="">— select —</option>
                      {audienceTarget && !agents.some((a) => a.id === audienceTarget) && <option value={audienceTarget}>Unavailable agent ID {audienceTarget}</option>}
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>{agentContext(a)}</option>
                      ))}
                    </select>
                  </label>
                )}
                {audienceType === 'agent' && audienceTarget && (
                  <p role={validAudience ? 'status' : 'alert'}>
                    {validAudience ? `Selected recipient: ${agentContext(agents.find((a) => a.id === audienceTarget)!)}` : `Selected agent ID ${audienceTarget} is unavailable. Select an available recipient before sending.`}
                  </p>
                )}
                {audienceType === 'role' && (
                  <label>
                    Role:
                    <select value={audienceTarget} onChange={(e) => setAudienceTarget(e.target.value)}>
                      <option value="">— select —</option>
                      {ROLE_OPTIONS.map((r) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  Event:
                  <select value={eventType} onChange={(e) => setEventType(e.target.value)}>
                    <option value="instruction">instruction</option>
                    <option value="note">note</option>
                    <option value="handover">handover</option>
                    <option value="task_started">task_started</option>
                    <option value="task_done">task_done</option>
                    <option value="task_blocked">task_blocked</option>
                    <option value="review_requested">review_requested</option>
                  </select>
                </label>
                <label>
                  Message:
                  <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} />
                </label>
                <button
                  className={postingMessage ? 'is-busy' : ''}
                  disabled={!note.trim() || !selectedTopic || postingMessage || !validAudience}
                  onClick={() => selectedTopic && void postMessage(selectedTopic)}
                >
                  {postingMessage ? 'Sending…' : 'Send'}
                </button>
              </div>
            </details>
          </div>
        )}
      </div>
    </div>
  )
}
