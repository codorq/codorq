import { useEffect, useRef, useState } from 'react'
import type { LiveEvent, LiveEventType } from './types'

const MAX_BUFFERED = 200

const TYPED_EVENT_NAMES: LiveEventType[] = [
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
  'workspace.updated'
]

export function useLiveEvents(workspaceId?: string, types?: string[]): { events: LiveEvent[]; connected: boolean } {
  const [events, setEvents] = useState<LiveEvent[]>([])
  const [connected, setConnected] = useState(false)
  const lastIdRef = useRef<number>(0)

  useEffect(() => {
    const params = new URLSearchParams()
    if (workspaceId) params.set('workspaceId', workspaceId)
    if (types && types.length > 0) params.set('types', types.join(','))
    if (lastIdRef.current > 0) params.set('since', String(lastIdRef.current))
    const qs = params.toString()
    const url = `/api/events${qs ? `?${qs}` : ''}`

    const es = new EventSource(url)
    let cancelled = false

    const ingest = (raw: string) => {
      try {
        const parsed = JSON.parse(raw) as LiveEvent
        if (parsed.type === 'heartbeat') return
        lastIdRef.current = Math.max(lastIdRef.current, parsed.id)
        setEvents((prev) => {
          const next = [parsed, ...prev]
          return next.length > MAX_BUFFERED ? next.slice(0, MAX_BUFFERED) : next
        })
      } catch {
        // ignore malformed payloads
      }
    }

    es.onopen = () => { if (!cancelled) setConnected(true) }
    es.onerror = () => { if (!cancelled) setConnected(false) }
    es.onmessage = (msg) => { if (!cancelled) ingest(msg.data) }

    const listeners: Array<{ type: string; fn: (e: MessageEvent) => void }> = []
    for (const t of TYPED_EVENT_NAMES) {
      const fn = (e: MessageEvent) => { if (!cancelled) ingest(e.data) }
      es.addEventListener(t, fn as EventListener)
      listeners.push({ type: t, fn })
    }

    return () => {
      cancelled = true
      for (const { type, fn } of listeners) es.removeEventListener(type, fn as EventListener)
      es.close()
      setConnected(false)
    }
  }, [workspaceId, types?.join(',')])

  return { events, connected }
}
