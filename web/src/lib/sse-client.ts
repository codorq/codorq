export type LiveEventType =
  | 'task.transition'
  | 'task.created'
  | 'task.updated'
  | 'finding.created'
  | 'finding.updated'
  | 'qa.added'
  | 'channel.posted'
  | 'agent.registered'
  | 'agent.heartbeat'
  | 'agent.status_changed'
  | 'session.started'
  | 'session.ended'
  | 'memory.upserted'
  | 'workspace.updated'
  | 'approval.created'
  | 'approval.resolved'
  | 'replay_required'
  | 'heartbeat'

export type LiveEvent<TPayload = Record<string, unknown>> = {
  id: number
  type: LiveEventType
  at: string
  workspaceId?: string
  payload: TPayload
}

export type LiveEventStatus = 'connected' | 'reconnecting' | 'error'

export type LiveEventSubscription = {
  close: () => void
}

type ConnectOptions = {
  workspaceId?: string
  types?: LiveEventType[]
  since?: number
  onEvent: (event: LiveEvent) => void
  onStatus: (status: LiveEventStatus, error?: string) => void
}

const BACKOFF_MS = [1000, 2000, 5000, 15000]
const SILENCE_TIMEOUT_MS = 30000

export function connectLiveEvents(options: ConnectOptions): LiveEventSubscription {
  let closed = false
  let retryAttempt = 0
  let lastEventId = options.since || 0
  let source: EventSource | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let silenceTimer: ReturnType<typeof setTimeout> | null = null

  const resetSilenceTimer = () => {
    if (silenceTimer) clearTimeout(silenceTimer)
    silenceTimer = setTimeout(() => {
      options.onStatus('error', 'No live event heartbeat received for 30 seconds.')
      reconnect()
    }, SILENCE_TIMEOUT_MS)
  }

  const buildUrl = () => {
    const params = new URLSearchParams()
    if (options.workspaceId) params.set('workspaceId', options.workspaceId)
    if (options.types?.length) params.set('types', options.types.join(','))
    if (lastEventId > 0) params.set('since', String(lastEventId))
    return `/api/events?${params.toString()}`
  }

  const connect = () => {
    if (closed) return
    source = new EventSource(buildUrl())
    source.onopen = () => {
      retryAttempt = 0
      options.onStatus('connected')
      resetSilenceTimer()
    }
    source.onerror = () => {
      options.onStatus('reconnecting')
      reconnect()
    }

    const handle = (event: MessageEvent<string>) => {
      resetSilenceTimer()
      const parsed = JSON.parse(event.data) as LiveEvent
      if (Number.isFinite(parsed.id)) lastEventId = Math.max(lastEventId, parsed.id)
      options.onEvent(parsed)
    }

    const eventTypes: LiveEventType[] = [
      'task.transition',
      'task.created',
      'task.updated',
      'finding.created',
      'finding.updated',
      'qa.added',
      'channel.posted',
      'agent.registered',
      'agent.heartbeat',
      'agent.status_changed',
      'session.started',
      'session.ended',
      'memory.upserted',
      'workspace.updated',
      'replay_required',
      'heartbeat'
    ]
    for (const type of eventTypes) {
      source.addEventListener(type, handle as EventListener)
    }
  }

  const reconnect = () => {
    if (closed) return
    source?.close()
    source = null
    if (reconnectTimer) return
    const delay = BACKOFF_MS[Math.min(retryAttempt, BACKOFF_MS.length - 1)]
    retryAttempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
  }

  connect()

  return {
    close: () => {
      closed = true
      source?.close()
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (silenceTimer) clearTimeout(silenceTimer)
    }
  }
}
