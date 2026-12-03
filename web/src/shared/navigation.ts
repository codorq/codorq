import type { TabId } from '../types.js'
import { applyRouteParamsToUrl } from '../cockpit/signal-routing.js'

// The operator navigation model and hash routing, kept out of App.tsx so both can be exercised
// directly by tests instead of by matching the source of the component that renders them.

import { PRIMARY_SECTIONS, TASK_VIEW_ROUTES, settingsPage, settingsHash, SETTINGS_CATEGORIES, COCKPIT_PAGES } from './destinationRegistry.js'
export { PRIMARY_SECTIONS } from './destinationRegistry.js'
export { TASK_VIEW_ROUTES } from './destinationRegistry.js'
export type { PrimarySection, PrimarySectionId } from './destinationRegistry.js'
import type { PrimarySection } from './destinationRegistry.js'

export type { WorkspaceViewId } from './destinationRegistry.js'
import { WORKSPACE_VIEWS, type WorkspaceViewId, SETTINGS_PAGES } from './destinationRegistry.js'
export { WORKSPACE_VIEWS } from './destinationRegistry.js'

// A selected workspace's own views live at #workspaces/<id>[/<view>]; Overview carries no suffix
// so the long-standing #workspaces/<id> links keep landing on it.
export function workspaceRoute(workspaceId: string, view: WorkspaceViewId = 'overview'): string {
  const base = `workspaces/${encodeURIComponent(workspaceId)}`
  return view === 'overview' ? base : `${base}/${view}`
}

const LEGACY_WORKSPACE_VIEWS = new Set<WorkspaceViewId>(['findings', 'roster', 'metrics', 'board'])

/** `route` is the part after `#workspaces/`, as resolveHashLocation returns it. */
export function workspaceViewFromRoute(route: string): WorkspaceViewId {
  const view = route.split('/')[1] as WorkspaceViewId
  if (WORKSPACE_VIEWS.some((entry) => entry.view === view)) return view
  return LEGACY_WORKSPACE_VIEWS.has(view) ? view : 'metrics'
}

export function workspaceIdFromRoute(route: string): string {
  const segment = route.split('/')[0]
  if (!segment) return ''
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export type NavItem = {
  key: string
  label: string
  hash: string
  active: boolean
  /** Screen-reader-only qualifier for labels that are ambiguous out of their visual group. */
  description?: string
  trail?: NavTrailItem[]
}

export type NavGroup = {
  id: string
  /** Visible group heading; single-destination groups have none. */
  label?: string
  items: NavItem[]
}

const WORKSPACE_VIEW_DESCRIPTIONS: Partial<Record<WorkspaceViewId, string>> = {
  board: 'task status lanes and workflow, not an overview',
  metrics: 'detailed scoped execution and delivery metrics',
  memory: 'selected workspace memory and living brief'
}

const NAV_DESCRIPTIONS: Partial<Record<TabId, string>> = {
  home: 'operator command view for the current scope',
  tasks: 'task inventory',
  memory: 'all workspaces and global memory'
}

/**
 * The one navigation structure: global destinations grouped by section, plus the selected
 * workspace's own views right after Cockpit. Without a selection the workspace group is a single
 * entry into the workspace directory, never a second dashboard.
 */
export function navigationGroups(activeTab: TabId, activeRoute: string, workspaceId: string): NavGroup[] {
  const resolved = resolveHashLocation(`${activeTab}/${activeRoute}`)
  const canonicalTab = resolved.tab
  activeRoute = resolved.route
  const activeView = workspaceViewFromRoute(activeRoute)
  const workspaceGroup: NavGroup = workspaceId
    ? {
        id: 'workspace',
        label: 'Workspace',
        items: WORKSPACE_VIEWS.map((entry) => ({
          key: `workspace-${entry.view}`,
          label: entry.label,
          hash: workspaceRoute(workspaceId, entry.view),
          active: canonicalTab === 'workspaces' && Boolean(activeRoute) && activeView === entry.view,
          trail: [{ label: 'Workspaces', hash: 'workspaces' }, { label: entry.label }],
          description: WORKSPACE_VIEW_DESCRIPTIONS[entry.view] || 'selected workspace'
        }))
      }
    : {
        id: 'workspace',
        items: [{
          key: 'workspace-directory',
          label: 'Workspaces',
          hash: 'workspaces',
          active: canonicalTab === 'workspaces',
          description: 'select a workspace'
        }]
      }

  const groups: NavGroup[] = []
  for (const section of PRIMARY_SECTIONS) {
    const tabs = section.tabs.filter(entry => workspaceId || entry.tab !== 'workspaces')
    groups.push({
      id: section.id,
      label: tabs.length > 1 || section.id === 'knowledge' ? section.label : undefined,
      items: tabs.map((entry) => ({
        key: entry.route ? `${entry.tab}-${entry.route}` : entry.tab,
        label: entry.label,
        hash: entry.route ? `${entry.tab}/${entry.route}` : entry.tab,
        active: canonicalTab === entry.tab && (entry.tab !== 'workspaces' || !activeRoute) && (entry.tab === 'tasks'
          ? false
          : entry.route
          ? activeRoute === entry.route || (section.id === 'cockpit' && entry.route === 'metrics' && activeRoute === 'progress')
          : section.id === 'cockpit' ? !['metrics', 'board', 'progress', 'health'].includes(activeRoute) : true),
        trail: entry.tab === 'admin' ? settingsTrail(activeRoute) : entry.tab === 'home' ? cockpitTrail(activeRoute) : undefined,
        description: NAV_DESCRIPTIONS[entry.tab]
      }))
    })
    if (section.id === 'cockpit') groups.push(workspaceGroup)
    if (section.id === 'work' && canonicalTab === 'tasks') {
      groups.push({
        id: 'task-views',
        label: 'Tasks',
        items: TASK_VIEW_ROUTES.map((view) => ({
          key: `tasks-${view.view}`,
          label: view.label,
          hash: view.route ? `tasks/${view.route}` : 'tasks',
          active: view.route ? activeRoute === view.route : !TASK_VIEW_ROUTES.some((candidate) => candidate.route && activeRoute === candidate.route),
          trail: [{ label: 'Work', hash: 'workspaces' }, { label: 'Tasks', hash: 'tasks' }, { label: view.label }],
          description: view.view === 'board' ? 'task status lanes and workflow' : undefined
        }))
      })
    }
  }
  return groups
}

export function activeNavTrail(groups: NavGroup[]): string[] {
  for (const group of groups) {
    const item = group.items.find((entry) => entry.active)
    if (item?.trail) return item.trail.map(entry => entry.label)
    if (item) return group.label && group.label !== item.label ? [group.label, item.label] : [item.label]
  }
  return []
}

export interface NavTrailItem {
  label: string
  /** The exact hash the ancestor link opens; absent only for the current page. */
  hash?: string
}

/**
 * The same trail as activeNavTrail, with each ancestor carrying the hash of its own destination so
 * a breadcrumb can render real links (task 6fc6d62c). A group ancestor opens the group's first
 * destination; the active item is the current page and carries no hash.
 */
export function activeNavTrailItems(groups: NavGroup[]): NavTrailItem[] {
  for (const group of groups) {
    const item = group.items.find((entry) => entry.active)
    if (!item) continue
    if (item.trail) return item.trail
    const current: NavTrailItem = { label: item.label }
    return group.label && group.label !== item.label ? [{ label: group.label, hash: group.items[0]?.hash }, current] : [current]
  }
  return []
}

function settingsTrail(route: string): NavTrailItem[] {
  const page = settingsPage(route)
  const category = SETTINGS_CATEGORIES.find(entry => entry.id === page.category)
  return category ? [{ label: 'Settings', hash: 'admin' },
    { label: category.label, hash: settingsHash(category.defaultSection) },
    { label: page.label }] : [{ label: 'Settings' }]
}
function cockpitTrail(route: string): NavTrailItem[] | undefined {
  const page = COCKPIT_PAGES.find(entry => entry.route === route)
  return page && route ? [{ label: 'Cockpit', hash: 'home' }, { label: page.label }] : undefined
}
/** Preserve the current destination when scope changes; object routes follow their own subject. */
export function hashForScopeChange(tab: TabId, route: string, workspaceId: string): string {
  if (tab === 'workspaces' && route) return workspaceId ? workspaceRoute(workspaceId, workspaceViewFromRoute(route)) : 'workspaces'
  return route ? `${tab}/${route}` : tab
}

export const CANONICAL_TABS: TabId[] = PRIMARY_SECTIONS.flatMap((section) => section.tabs.map((entry) => entry.tab))
export const VALID_TABS: TabId[] = [...CANONICAL_TABS, 'cockpit', 'executions', 'channels']

export const TAB_REDIRECT_MAP: Record<string, TabId> = {
  settings: 'admin',
  observability: 'live',
  activity: 'live',
  executions: 'plans',
  channels: 'messages',
  cockpit: 'home'
}

export function sectionForTab(tab: TabId): PrimarySection {
  const canonical = TAB_REDIRECT_MAP[tab] || tab
  return PRIMARY_SECTIONS.find((section) => section.tabs.some((entry) => entry.tab === canonical)) || PRIMARY_SECTIONS[0]
}

export type ResolvedHashLocation = {
  /** The tab that must render for this hash. */
  tab: TabId
  /** The sub-route after the tab segment, empty when there is none. */
  route: string
  /** The hash the address bar should show, without a leading '#'. */
  canonicalHash: string
  /** True when the address bar disagrees with canonicalHash and needs rewriting. */
  needsRewrite: boolean
  /** Scope carried by a retired workspace Overview route. */
  workspaceId?: string
}

/**
 * Resolve a raw location hash to what should render and what the address bar should read.
 *
 * Pure, and the single source of truth for every routing decision, so the redirect behaviour can
 * be tested over real hashes instead of by matching the source of the functions that implement it.
 * A hash naming no valid tab (a stale bookmark, a typo, a removed tab) renders Home and is
 * rewritten, and a legacy hash (observability, executions, channels, cockpit) resolves to its
 * canonical tab while keeping whatever sub-route followed it.
 */
export function resolveHashLocation(hash: string): ResolvedHashLocation {
  const bare = hash.replace(/^#/, '')
  const segments = bare.split('/')
  const raw = segments[0]
  const route = segments.slice(1).join('/')

  if ((raw === 'home' || raw === 'cockpit') && route === 'activity') {
    return { tab: 'events', route: '', canonicalHash: 'events', needsRewrite: true }
  }

  if ((raw === 'home' || raw === 'cockpit') && route === 'board') {
    return { tab: 'tasks', route: 'board', canonicalHash: bare, needsRewrite: false }
  }

  if (raw === 'review') {
    return { tab: 'tasks', route: 'review', canonicalHash: 'tasks/review', needsRewrite: true }
  }

  // The old workspace Roster is the scoped canonical Agents page. Carry scope separately
  // so direct/reloaded links override an unrelated scope query without adding history.
  if (raw === 'workspaces' && segments[1] && segments[2] === 'roster') {
    return { tab: 'agents', route: '', canonicalHash: 'agents', needsRewrite: true, workspaceId: workspaceIdFromRoute(route) }
  }

  if (raw === 'workspaces' && segments[1] && ['metrics', 'board'].includes(segments[2])) {
    if (segments[2] === 'board') {
      return { tab: 'tasks', route: 'board', canonicalHash: bare, needsRewrite: false, workspaceId: workspaceIdFromRoute(route) }
    }
    return { tab: 'home', route: segments[2], canonicalHash: `home/${segments[2]}`, needsRewrite: true, workspaceId: workspaceIdFromRoute(route) }
  }

  if (raw === 'workspaces' && segments[1] && (!segments[2] || segments[2] === 'overview')) {
    return { tab: 'home', route: '', canonicalHash: 'home', needsRewrite: true, workspaceId: workspaceIdFromRoute(route) }
  }

  if (raw === 'admin' || raw === 'settings') {
    const page = settingsPage(route)
    const canonicalHash = settingsHash(page.id)
    return { tab: 'admin', route: canonicalHash.replace(/^admin\/?/, ''), canonicalHash, needsRewrite: canonicalHash !== bare }
  }

  const redirectTarget = TAB_REDIRECT_MAP[raw]
  if (redirectTarget) {
    const canonicalHash = route ? `${redirectTarget}/${route}` : redirectTarget
    return { tab: redirectTarget, route, canonicalHash, needsRewrite: canonicalHash !== bare }
  }
  if (VALID_TABS.includes(raw as TabId)) {
    return { tab: raw as TabId, route, canonicalHash: bare, needsRewrite: false }
  }
  return { tab: 'home', route: '', canonicalHash: 'home', needsRewrite: true }
}

export function tabFromHash(): TabId {
  return resolveHashLocation(window.location.hash).tab
}

export function routeFromHash(): string {
  return resolveHashLocation(window.location.hash).route
}

// Rewriting the address bar once, without adding a history entry, keeps the URL and the rendered
// view in sync. Called on mount and on every popstate, because a legacy or invalid hash can arrive
// at any point in the session, not only at load.
export function normalizeInvalidHash(): void {
  const url = new URL(window.location.href)
  const legacyTaskId = url.hash === '#tasks' ? url.searchParams.get('taskId') : null
  if (legacyTaskId) {
    url.searchParams.delete('taskId')
    url.hash = `tasks/${encodeURIComponent(legacyTaskId)}`
    window.history.replaceState(null, '', url.toString())
    return
  }
  const legacySegments = url.hash.replace(/^#/, '').split('/')
  const legacyReviewTaskId = legacySegments[0] === 'review' && legacySegments.length > 1
  if (legacyReviewTaskId) {
    try {
      url.searchParams.set('taskId', decodeURIComponent(legacySegments.slice(1).join('/')))
    } catch {
      url.searchParams.set('taskId', legacySegments.slice(1).join('/'))
    }
  }
  const resolved = resolveHashLocation(window.location.hash)
  const searchParams = new URLSearchParams(url.search)
  const legacyReleaseView = resolved.tab === 'tasks' && resolved.route === '' && (
    searchParams.get('view') === 'releases' ||
    (!searchParams.has('view') && Boolean(searchParams.get('release')) && searchParams.get('release') !== 'all')
  )
  const legacyWorkspaceScope = Boolean(resolved.workspaceId && url.searchParams.get('workspaceId') !== resolved.workspaceId)
  const legacyHomeConversation = resolved.tab === 'home' && resolved.route === 'conversation' ? url.searchParams.get('workspaceId') : null
  if (!resolved.needsRewrite && !legacyReleaseView && !legacyReviewTaskId && !legacyWorkspaceScope && !legacyHomeConversation) return
  if (resolved.workspaceId) url.searchParams.set('workspaceId', resolved.workspaceId)
  url.hash = legacyHomeConversation
    ? workspaceRoute(legacyHomeConversation, 'conversation')
    : legacyReleaseView
    ? 'tasks/releases'
    : resolved.canonicalHash
  window.history.replaceState(null, '', url.toString())
}

export interface DestinationResolution {
  url: URL
  canonicalTab: TabId
  canonicalHash: string
  route: string
}

/**
 * Shared destination calculation for navigate() and hrefFor().
 * Canonicalizes target hash, propagates workspace scope, manages query parameters
 * across sibling subviews, and guarantees that direct clicks and middle-click / new-tab
 * destinations never diverge.
 */
export function resolveDestinationLocation(
  currentUrl: URL,
  targetHash: string,
  options?: {
    workspaceId?: string
    params?: URLSearchParams
  }
): DestinationResolution {
  const url = new URL(currentUrl.toString())
  let rawHash = targetHash.replace(/^#/, '')

  const legacyReviewTask = rawHash.match(/^review\/(.+)$/)
  if (legacyReviewTask) {
    try {
      url.searchParams.set('taskId', decodeURIComponent(legacyReviewTask[1]))
    } catch {
      url.searchParams.set('taskId', legacyReviewTask[1])
    }
    rawHash = 'tasks/review'
  }

  const routeWorkspace = rawHash.match(/^workspaces\/([^/]+)/)
  const targetWorkspaceId = routeWorkspace
    ? decodeURIComponent(routeWorkspace[1])
    : options?.workspaceId || url.searchParams.get('workspaceId')

  if (targetWorkspaceId) {
    url.searchParams.set('workspaceId', targetWorkspaceId)
  } else {
    url.searchParams.delete('workspaceId')
  }

  if ((rawHash === 'home/conversation' || rawHash === 'cockpit/conversation') && targetWorkspaceId) {
    rawHash = workspaceRoute(targetWorkspaceId, 'conversation')
  }

  if (options?.params) {
    applyRouteParamsToUrl(url, options.params)
  }

  const resolved = resolveHashLocation(rawHash)
  if (resolved.workspaceId) {
    url.searchParams.set('workspaceId', resolved.workspaceId)
  }

  if (resolved.tab === 'tasks') {
    if (resolved.route === 'review') {
      url.searchParams.delete('view')
    } else if (resolved.route === 'releases') {
      if (!options?.params?.has('taskId')) url.searchParams.delete('taskId')
      if (url.searchParams.get('view') === 'triage') url.searchParams.delete('view')
    } else if (resolved.route === 'board') {
      if (!options?.params?.has('taskId')) url.searchParams.delete('taskId')
      url.searchParams.delete('view')
    } else if (resolved.route === '') {
      // List subnav: drop review taskId and ensure view doesn't force Releases
      if (!options?.params?.has('taskId')) url.searchParams.delete('taskId')
      if (url.searchParams.has('release') && url.searchParams.get('release') !== 'all') {
        url.searchParams.set('view', 'triage')
      } else {
        url.searchParams.delete('view')
      }
    } else {
      // Direct task drilldown (#tasks/<id>)
      if (!options?.params?.has('taskId')) url.searchParams.delete('taskId')
      url.searchParams.delete('view')
    }
  } else {
    if (!options?.params?.has('taskId')) url.searchParams.delete('taskId')
    url.searchParams.delete('view')
  }

  url.hash = resolved.canonicalHash

  return {
    url,
    canonicalTab: resolved.tab,
    canonicalHash: resolved.canonicalHash,
    route: resolved.route
  }
}

/** Compatibility inventory derived from the canonical Settings registry. */
export const ADMIN_SUBPAGE_ROUTES = new Set(SETTINGS_PAGES.filter(page => page.category).map(page => page.id))
