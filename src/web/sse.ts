import type { IncomingMessage, ServerResponse } from 'node:http'
import { liveEventBus, type LiveEvent, type LiveEventType } from '../core/event-bus.js'

const HEARTBEAT_MS = 15_000

function parseTypes(value: string | null): Set<LiveEventType> | undefined {
  if (!value) return undefined
  const types = value.split(',').map((entry) => entry.trim()).filter(Boolean) as LiveEventType[]
  return types.length ? new Set(types) : undefined
}

function accepts(event: LiveEvent, workspaceId?: string, types?: Set<LiveEventType>): boolean {
  if (workspaceId && event.workspaceId && event.workspaceId !== workspaceId) return false
  if (workspaceId && !event.workspaceId && event.type !== 'heartbeat' && event.type !== 'replay_required') return false
  if (types && !types.has(event.type)) return false
  return true
}

function writeEvent(res: ServerResponse, event: LiveEvent): void {
  if (res.writableEnded || res.destroyed) return
  res.write(`id: ${event.id}\n`)
  res.write(`event: ${event.type}\n`)
  res.write(`data: ${JSON.stringify(event)}\n\n`)
}

export function handleEventsSse(req: IncomingMessage, res: ServerResponse, url: URL): void {
  const workspaceId = url.searchParams.get('workspaceId') || undefined
  const since = Number(url.searchParams.get('since') || '0')
  const types = parseTypes(url.searchParams.get('types'))

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  })
  res.write(': connected\n\n')

  const replay = liveEventBus.replaySince(since, workspaceId)
  if (replay.replayRequired) {
    writeEvent(res, liveEventBus.publish({
      type: 'replay_required',
      workspaceId,
      payload: { since, latestId: liveEventBus.latestId() }
    }))
  } else {
    for (const event of replay.events) {
      if (accepts(event, workspaceId, types)) writeEvent(res, event)
    }
  }

  const unsubscribe = liveEventBus.subscribe((event) => {
    if (accepts(event, workspaceId, types)) writeEvent(res, event)
  })

  const heartbeat = setInterval(() => {
    writeEvent(res, {
      id: liveEventBus.latestId(),
      type: 'heartbeat',
      at: new Date().toISOString(),
      workspaceId,
      payload: {}
    })
  }, HEARTBEAT_MS)

  let cleanedUp = false
  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    clearInterval(heartbeat)
    unsubscribe()
  }

  req.once('close', cleanup)
  res.once('close', cleanup)
  res.once('finish', cleanup)
}
