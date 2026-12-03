import { settingsPage, COCKPIT_PAGES } from './destinationRegistry.js'
import type { TabId } from '../types.js'
import type { WorkspaceViewId } from './navigation.js'

/**
 * Mapping between application routes/tabs and stable anchors in the canonical HTML operator manual.
 * Opens docs/user/USER_MANUAL.html#<anchor> in a new browser tab without perturbing active application state.
 */
export { ROUTE_HELP_ANCHORS, WORKSPACE_VIEW_HELP_ANCHORS } from './destinationRegistry.js'
import { ROUTE_HELP_ANCHORS, WORKSPACE_VIEW_HELP_ANCHORS } from './destinationRegistry.js'

/**
 * Resolves the contextual help anchor for the current tab, sub-route, and optional workspace view.
 */
export function helpAnchorForRoute(tab: TabId, route = '', workspaceView?: WorkspaceViewId, search = ''): string {
  // Cockpit subpages: #home/needs-you, #home/lead-queue, #home/feed, #home/activity, #home/conversation, #home/progress
  if (tab === 'home' || tab === 'cockpit') {
    if (route === 'activity') return 'cockpit-activity'
    if (route === 'conversation') return 'cockpit-conversation'
    if (route === 'board') return 'workspace-board'
    if (route === 'metrics' && new URLSearchParams(search).get('workspaceId')) return 'workspace-metrics'
    return COCKPIT_PAGES.find(page => page.route === (route === 'progress' ? 'metrics' : route))?.help || 'cockpit-home'
  }

  // Admin sub-routes: #admin/namespaces, #admin/execution-environment
  if (tab === 'admin') {
    return settingsPage(route).help
  }

  // Tasks owns the task inventory and its focused workflow views; legacy task IDs remain details.
  if (tab === 'tasks') {
    if (route === 'board') return 'workspace-board'
    if (route === 'review') return 'work-review'
    if (route === 'releases') return 'tasks-releases'
    if (route === 'list') return 'work-tasks'
    if (route && route !== 'tasks') return 'task-detail'
    return new URLSearchParams(search).has('release') ? 'tasks-releases' : 'work-tasks'
  }

  // Agents sub-routes: #agents/conversation/<id>
  if (tab === 'agents') {
    if (route.startsWith('conversation')) return 'agents-conversation'
    return 'agents-roster'
  }

  // Scoped workspace views: #workspaces/<id>/<view>
  if (tab === 'workspaces') {
    if (workspaceView) {
      return WORKSPACE_VIEW_HELP_ANCHORS[workspaceView] || 'cockpit-home'
    }
    if (route) {
      const parts = route.split('/')
      if (parts.length > 1) {
        const view = parts[1] as WorkspaceViewId
        if (view && WORKSPACE_VIEW_HELP_ANCHORS[view]) {
          return WORKSPACE_VIEW_HELP_ANCHORS[view]
        }
      }
      return 'cockpit-home'
    }
    return 'work-workspaces'
  }

  return ROUTE_HELP_ANCHORS[tab] || 'what-the-app-is'
}

/**
 * Generates the full documentation URL for a given tab, sub-route, and optional workspace view.
 */
export function helpUrlForRoute(tab: TabId, route = '', workspaceView?: WorkspaceViewId, search = ''): string {
  const anchor = helpAnchorForRoute(tab, route, workspaceView, search)
  return `/docs/user/USER_MANUAL.html#${anchor}`
}
