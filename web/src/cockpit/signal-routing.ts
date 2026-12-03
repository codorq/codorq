import type { TabId } from '../types.js'
import type { AttentionSignal, SelectedEntity } from './types.js'
import { attentionSignalTaskId } from './task-reference.js'

const ENTITY_PARAM_BY_KIND = {
  task: ['taskId'],
  agent: ['agentId'],
  channel: ['topic'],
  review: ['findingId', 'reviewFindingId'],
  qa: ['qaId', 'resultId']
} as const

export function parseSignalPrimaryRoute(route: string | undefined): {
  tab?: TabId
  params: URLSearchParams
} {
  const params = new URLSearchParams()
  if (!route) return { params }

  try {
    const parsed = new URL(route, 'http://codorq.local')
    for (const [key, value] of parsed.searchParams.entries()) {
      params.set(key, value)
    }
    const tab = parsed.searchParams.get('tab') || parsed.pathname.split('/').filter(Boolean)[0]
    return {
      tab: tab as TabId | undefined,
      params
    }
  } catch {
    return { params }
  }
}

export function signalToSelectedEntity(signal: AttentionSignal): SelectedEntity {
  const route = parseSignalPrimaryRoute(signal.primaryAction?.route)
  const paramKeys = ENTITY_PARAM_BY_KIND[signal.subject.kind]
  const routeId = paramKeys.map((key) => route.params.get(key)).find((value): value is string => Boolean(value))
  const base = {
    kind: signal.subject.kind,
    id: routeId || signal.subject.id,
    workspaceId: signal.workspaceId,
    label: signal.subject.label,
    taskId: attentionSignalTaskId(signal)
  }
  return base
}

// Builds navigation params directly from a selected entity's own id/workspaceId, rather than
// from a signal's route. Needed because a card can set selectedEntity without a matching
// selectedSignal (OperatorActionInbox's onSelect does exactly this), and without this fallback
// the primary action degraded to a bare tab switch with no taskId -- opening whatever the target
// tab's own state happened to have selected, not the entity the operator actually clicked
// (task 0b7ff5cc AC4/AC5).
export function entityNavigation(
  entity: SelectedEntity | null | undefined,
  fallback: TabId
): { tab: TabId; params: URLSearchParams } {
  const params = new URLSearchParams()
  if (!entity) return { tab: fallback, params }
  const [primaryParamKey] = ENTITY_PARAM_BY_KIND[entity.kind]
  if (primaryParamKey && entity.id) params.set(primaryParamKey, entity.id)
  if (entity.workspaceId) params.set('workspaceId', entity.workspaceId)
  const tab: TabId = entity.kind === 'agent'
    ? 'agents'
    : entity.kind === 'channel'
      ? 'messages'
      : entity.kind === 'review' || entity.kind === 'qa'
        ? 'review'
        : 'tasks'
  return { tab, params }
}

export function primaryActionNavigation(
  signal: AttentionSignal | null | undefined,
  fallback: TabId,
  entity?: SelectedEntity | null
): { tab: TabId; params: URLSearchParams } {
  const route = parseSignalPrimaryRoute(signal?.primaryAction?.route)
  if (signal?.workspaceId) route.params.set('workspaceId', signal.workspaceId)
  if (route.tab && route.params.size > 0) {
    return { tab: route.tab, params: route.params }
  }
  return entityNavigation(entity, route.tab || fallback)
}

export function primaryActionRouteNavigation(
  route: string | undefined,
  fallback: TabId
): { tab: TabId; params: URLSearchParams } {
  const parsed = parseSignalPrimaryRoute(route)
  return {
    tab: parsed.tab || fallback,
    params: parsed.params
  }
}

const MANAGED_ROUTE_PARAM_KEYS = ['workspaceId', ...Object.values(ENTITY_PARAM_BY_KIND).flat()]

/**
 * Writes navigation params onto a DESTINATION url: stale entity params the new navigation does not
 * carry are dropped, the carried ones are set, and `tab` never becomes a query param. Pure: the
 * caller decides what to do with the url. The origin entry is never rewritten (task 6fc6d62c, D5).
 */
export function applyRouteParamsToUrl(url: URL, params: URLSearchParams): URL {
  for (const key of MANAGED_ROUTE_PARAM_KEYS) {
    if (!params.has(key)) url.searchParams.delete(key)
  }
  for (const [key, value] of params.entries()) {
    if (key !== 'tab') url.searchParams.set(key, value)
  }
  return url
}

export interface NavigationTarget {
  tab: TabId
  route?: string
  params: URLSearchParams
}

/**
 * The Tasks tab opens a task only from the stable `#tasks/<id>` route, never from a `taskId`
 * query param (task 6fc6d62c, D4). Every other destination keeps its query-style entity params.
 */
export function navigationTarget(navigation: { tab: TabId; params: URLSearchParams }): NavigationTarget {
  const params = new URLSearchParams(navigation.params)
  const taskId = params.get('taskId')
  if (navigation.tab === 'tasks' && taskId) {
    params.delete('taskId')
    return { tab: 'tasks', route: `tasks/${encodeURIComponent(taskId)}`, params }
  }
  return { tab: navigation.tab, params }
}
