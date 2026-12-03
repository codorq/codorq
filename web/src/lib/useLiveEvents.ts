import { useEffect, useMemo, useState } from 'react'
import { connectLiveEvents, type LiveEvent, type LiveEventStatus, type LiveEventType } from './sse-client'

export function useLiveEvents(options: {
  workspaceId?: string
  types?: LiveEventType[]
}) {
  const [status, setStatus] = useState<LiveEventStatus>('reconnecting')
  const [error, setError] = useState('')
  const [latestEvent, setLatestEvent] = useState<LiveEvent | null>(null)
  const [lastEventId, setLastEventId] = useState(0)
  const typesKey = useMemo(() => options.types?.join(',') || '', [options.types])

  useEffect(() => {
    const subscription = connectLiveEvents({
      workspaceId: options.workspaceId,
      types: options.types,
      since: lastEventId,
      onStatus: (nextStatus, message) => {
        setStatus(nextStatus)
        setError(message || '')
      },
      onEvent: (event) => {
        setLatestEvent(event)
        if (event.id) setLastEventId((current) => Math.max(current, event.id))
      }
    })
    return () => subscription.close()
  }, [options.workspaceId, typesKey])

  return {
    status,
    error,
    latestEvent,
    lastEventId,
    connected: status === 'connected'
  }
}
