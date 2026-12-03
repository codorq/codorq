import { EventEmitter } from 'node:events'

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
  | 'agent.identity_guard'
  | 'session.started'
  | 'session.ended'
  | 'memory.upserted'
  | 'workspace.updated'
  | 'workspace.launched'
  | 'approval.created'
  | 'approval.resolved'
  | 'replay_required'
  | 'heartbeat'
  | 'context.reminder'
  | 'lead.wake_unacknowledged'

export interface LiveEvent<TPayload = Record<string, unknown>> {
  id: number
  type: LiveEventType
  at: string
  workspaceId?: string
  payload: TPayload
}

type LiveEventInput<TPayload = Record<string, unknown>> = {
  type: LiveEventType
  workspaceId?: string
  payload?: TPayload
  at?: string
}

export class LiveEventBus {
  private nextId = 1
  private readonly emitter = new EventEmitter()
  private readonly events: LiveEvent[] = []

  constructor(private readonly maxEvents = 256) {
    this.emitter.setMaxListeners(200)
  }

  publish<TPayload extends Record<string, unknown>>(input: LiveEventInput<TPayload>): LiveEvent<TPayload> {
    const event: LiveEvent<TPayload> = {
      id: this.nextId++,
      type: input.type,
      at: input.at || new Date().toISOString(),
      workspaceId: input.workspaceId,
      payload: input.payload || ({} as TPayload)
    }
    this.events.push(event)
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents)
    this.emitter.emit('event', event)
    return event
  }

  /**
   * Live subscriber count. A listener that outlives its SSE connection is the unbounded retention
   * this bus can realistically grow, and it is invisible without this (task d1374f16).
   */
  subscriberCount(): number {
    return this.emitter.listenerCount('event')
  }

  subscribe(listener: (event: LiveEvent) => void): () => void {
    this.emitter.on('event', listener)
    return () => this.emitter.off('event', listener)
  }

  replaySince(since: number, workspaceId?: string): { events: LiveEvent[]; replayRequired: boolean } {
    if (!Number.isFinite(since) || since <= 0) {
      return { events: this.filterByWorkspace(this.events, workspaceId), replayRequired: false }
    }
    const first = this.events[0]
    if (first && since < first.id - 1) {
      return { events: [], replayRequired: true }
    }
    return {
      events: this.filterByWorkspace(this.events.filter((event) => event.id > since), workspaceId),
      replayRequired: false
    }
  }

  latestId(): number {
    return this.nextId - 1
  }

  clear(): void {
    this.events.splice(0)
    this.nextId = 1
  }

  private filterByWorkspace(events: LiveEvent[], workspaceId?: string): LiveEvent[] {
    if (!workspaceId) return events
    return events.filter((event) => event.workspaceId === workspaceId || event.type === 'heartbeat' || event.type === 'replay_required')
  }
}

export const liveEventBus = new LiveEventBus()

export function inferWorkspaceIdFromTopic(topic: string): string | undefined {
  const match = topic.match(/^workspace\/([^/]+)(?:\/|$)/)
  return match?.[1]
}
