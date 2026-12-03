import { useMemo } from 'react'
import { formatTs } from '../utils'
import { useLiveEvents } from './useLiveEvents'
import { activateOnEnterOrSpace } from '../a11y'
import {
  LiveEvent,
  SelectedEntity,
  STALE_MS,
  VERY_STALE_MS,
  formatRelativeAge
} from './types'
import { TaskReference } from './TaskReference'
import { liveEventTaskId, taskEventTitle } from './task-reference'

type Props = {
  scopeWorkspaceId?: string
  scopeWorkspaceIds?: ReadonlySet<string>
  onSelect: (entity: SelectedEntity) => void
  onOpenTask: (entity: SelectedEntity) => void
}

type GroupedEvents = {
  fresh: LiveEvent[]
  earlier: LiveEvent[]
}

export function eventSubject(ev: LiveEvent): SelectedEntity | null {
  const payload = ev.payload as Record<string, unknown>
  const workspaceId = ev.workspaceId
  const taskId = liveEventTaskId(ev)
  if (ev.type.startsWith('task.')) {
    if (!taskId) return null
    return {
      kind: 'task',
      id: taskId,
      workspaceId,
      label: taskEventTitle(ev),
      taskId
    }
  }
  if (ev.type === 'finding.created' || ev.type === 'finding.updated') {
    const findingId = readString(payload.findingId) ?? readString(payload.id)
    if (!findingId) return null
    return { kind: 'review', id: findingId, taskId, workspaceId, label: readString(payload.title) ?? findingId }
  }
  if (ev.type === 'qa.added') {
    const id = readString(payload.id)
    if (!id) return null
    return { kind: 'qa', id, taskId, workspaceId, label: readString(payload.outcome) ?? id }
  }
  if (ev.type === 'channel.posted') {
    const topic = readString(payload.topic)
    if (!topic) return null
    return { kind: 'channel', id: topic, taskId, workspaceId, label: topic }
  }
  if (ev.type.startsWith('agent.')) {
    const agentId = readString(payload.agentId) ?? readString(payload.id)
    if (!agentId) return null
    return { kind: 'agent', id: agentId, taskId, workspaceId, label: readString(payload.displayName) ?? agentId }
  }
  return null
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function eventLabel(ev: LiveEvent): string {
  const payload = ev.payload as Record<string, unknown>
  switch (ev.type) {
    case 'task.transition':
    case 'task.updated': {
      const title = taskEventTitle(ev)
      const status = readString(payload.status)
      return status ? `${title} → ${status}` : title
    }
    case 'task.created':
      return `task created: ${taskEventTitle(ev)}`
    case 'finding.created':
      return `finding: ${readString(payload.title) ?? readString(payload.findingId) ?? readString(payload.id) ?? 'details unavailable'}`
    case 'finding.updated':
      return `finding updated: ${readString(payload.title) ?? readString(payload.findingId) ?? readString(payload.id) ?? 'details unavailable'}`
    case 'qa.added':
      return `QA ${readString(payload.outcome) ?? 'recorded'}`
    case 'channel.posted':
      return `channel post: ${readString(payload.topic) ?? '?'}`
    case 'agent.registered':
      return `agent registered: ${readString(payload.displayName) ?? readString(payload.agentId) ?? readString(payload.id) ?? 'identity unavailable'}`
    case 'agent.heartbeat':
      return `agent heartbeat: ${readString(payload.displayName) ?? readString(payload.agentId) ?? readString(payload.id) ?? 'identity unavailable'}`
    case 'agent.status_changed':
      return `agent status: ${readString(payload.status) ?? 'unavailable'}`
    case 'session.started':
      return `session started`
    case 'session.ended':
      return `session ended`
    case 'memory.upserted':
      return `memory upserted: ${readString(payload.key) ?? ''}`
    case 'workspace.updated':
      return `workspace updated`
    default:
      return ev.type
  }
}

function groupByWorkspace(events: LiveEvent[], now: number): { workspaceId: string; groups: GroupedEvents }[] {
  const byWs = new Map<string, LiveEvent[]>()
  for (const ev of events) {
    const wsKey = ev.workspaceId ?? '_global'
    const list = byWs.get(wsKey) ?? []
    list.push(ev)
    byWs.set(wsKey, list)
  }
  return Array.from(byWs.entries()).map(([workspaceId, list]) => {
    const fresh: LiveEvent[] = []
    const earlier: LiveEvent[] = []
    for (const ev of list) {
      const ms = now - Date.parse(ev.at)
      if (ms < STALE_MS) fresh.push(ev)
      else earlier.push(ev)
    }
    return { workspaceId, groups: { fresh, earlier } }
  })
}

export function collapseRepeats(events: LiveEvent[]): { ev: LiveEvent; count: number }[] {
  const out: { ev: LiveEvent; count: number }[] = []
  for (const ev of events) {
    const last = out[out.length - 1]
    const identitySensitive = ev.type.startsWith('finding.') || ev.type.startsWith('agent.')
    const subject = identitySensitive ? eventSubject(ev) : null
    const previousSubject = identitySensitive && last ? eventSubject(last.ev) : null
    const sameSubject = !identitySensitive || Boolean(subject && previousSubject && subject.kind === previousSubject.kind && subject.id === previousSubject.id)
    if (last && last.ev.type === ev.type && last.ev.workspaceId === ev.workspaceId && sameSubject && eventLabel(last.ev) === eventLabel(ev)) {
      last.count++
    } else {
      out.push({ ev, count: 1 })
    }
  }
  return out
}

export function ActivitySpine({ scopeWorkspaceId, scopeWorkspaceIds, onSelect, onOpenTask }: Props) {
  const { events: allEvents, connected } = useLiveEvents(scopeWorkspaceId)
  const now = Date.now()

  const events = useMemo(() => scopeWorkspaceIds ? allEvents.filter(event => event.workspaceId && scopeWorkspaceIds.has(event.workspaceId)) : allEvents, [allEvents, scopeWorkspaceIds])
  const groups = useMemo(() => groupByWorkspace(events, now), [events, now])

  return (
    <div className="cockpit-activity-spine">
      <div className="cockpit-pane-head">
        <h4>Activity</h4>
        <div className="cockpit-pane-head-meta">
          <span className={`cockpit-live-dot ${connected ? 'cockpit-live-on' : 'cockpit-live-off'}`} />
          <span className="muted">{connected ? 'live' : 'disconnected'}</span>
        </div>
      </div>

      {events.length === 0 && (
        <p className="muted cockpit-empty">No recent events.</p>
      )}

      <div className="cockpit-activity-groups">
        {groups.map(({ workspaceId, groups: g }) => (
          <div key={workspaceId} className="cockpit-activity-ws-group">
            <div className="cockpit-activity-ws-head muted">
              {workspaceId === '_global' ? 'global' : workspaceId}
            </div>
            <ul className="cockpit-activity-list">
              {collapseRepeats(g.fresh).map(({ ev, count }) => {
                const ms = now - Date.parse(ev.at)
                const entity = eventSubject(ev)
                const taskId = liveEventTaskId(ev)
                return (
                  <li
                    key={ev.id}
                    className={`cockpit-activity-item${entity ? ' clickable' : ''}`}
                    role={entity ? 'button' : undefined}
                    tabIndex={entity ? 0 : undefined}
                    onClick={() => entity && onSelect(entity)}
                    onKeyDown={(event) => {
                      if (entity) activateOnEnterOrSpace(event, () => onSelect(entity))
                    }}
                  >
                    <span className="cockpit-activity-type muted">{ev.type}</span>
                    <span className="cockpit-activity-label">{eventLabel(ev)}{count > 1 ? ` ×${count}` : ''}</span>
                    {taskId && (
                      <TaskReference
                        taskId={taskId}
                        onOpen={() => onOpenTask({ kind: 'task', id: taskId, workspaceId: ev.workspaceId })}
                      />
                    )}
                    <span className="muted cockpit-activity-age">{formatRelativeAge(ms)}</span>
                  </li>
                )
              })}
            </ul>
            {g.earlier.length > 0 && (
              <details className="cockpit-activity-earlier">
                <summary className="muted">Earlier ({g.earlier.length})</summary>
                <ul className="cockpit-activity-list">
                  {collapseRepeats(g.earlier).map(({ ev, count }) => {
                    const ms = now - Date.parse(ev.at)
                    const entity = eventSubject(ev)
                    const taskId = liveEventTaskId(ev)
                    const veryStale = ms >= VERY_STALE_MS
                    return (
                      <li
                        key={ev.id}
                        className={`cockpit-activity-item${entity ? ' clickable' : ''}`}
                        role={entity ? 'button' : undefined}
                        tabIndex={entity ? 0 : undefined}
                        onClick={() => entity && onSelect(entity)}
                        onKeyDown={(event) => {
                          if (entity) activateOnEnterOrSpace(event, () => onSelect(entity))
                        }}
                        title={formatTs(ev.at)}
                      >
                        <span className="cockpit-activity-type muted">{ev.type}</span>
                        <span className="cockpit-activity-label">{eventLabel(ev)}{count > 1 ? ` ×${count}` : ''}</span>
                        {taskId && (
                          <TaskReference
                            taskId={taskId}
                            onOpen={() => onOpenTask({ kind: 'task', id: taskId, workspaceId: ev.workspaceId })}
                          />
                        )}
                        <span className={`cockpit-activity-age muted${veryStale ? ' cockpit-stale-chip-red' : ''}`}>
                          {formatRelativeAge(ms)}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </details>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
