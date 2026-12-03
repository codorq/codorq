import type { TabId } from '../types.js'

export type PrimarySectionId = 'cockpit' | 'work' | 'agents' | 'activity' | 'knowledge' | 'admin' | 'help'

export type PrimarySection = {
  id: PrimarySectionId
  label: string
  defaultTab: TabId
  tabs: Array<{ tab: TabId; label: string; route?: string }>
}

export const TASK_VIEW_ROUTES = [
  { view: 'list', label: 'List', route: '' },
  { view: 'board', label: 'Board', route: 'board' },
  { view: 'releases', label: 'Releases', route: 'releases' },
  { view: 'review', label: 'Review & QA', route: 'review' }
] as const

export const PRIMARY_SECTIONS: PrimarySection[] = [
  {
    id: 'cockpit',
    label: 'Cockpit',
    defaultTab: 'home',
    tabs: [{ tab: 'home', label: 'Cockpit' }, { tab: 'home', label: 'Metrics', route: 'metrics' }, { tab: 'home', label: 'Health', route: 'health' }]
  },
  {
    id: 'work',
    label: 'Work',
    defaultTab: 'workspaces',
    tabs: [
      { tab: 'workspaces', label: 'Workspaces' },
      { tab: 'tasks', label: 'Tasks' },
      { tab: 'plans', label: 'Plans' }
    ]
  },
  {
    id: 'agents',
    label: 'Agents',
    defaultTab: 'agents',
    tabs: [
      { tab: 'agents', label: 'Roster' },
      { tab: 'messages', label: 'Messages' }
    ]
  },
  {
    id: 'activity',
    label: 'Observability',
    defaultTab: 'live',
    tabs: [
      { tab: 'events', label: 'Events' },
      { tab: 'live', label: 'Timeline' },
      { tab: 'logs', label: 'Logs' }
    ]
  },
  {
    id: 'admin',
    label: 'Settings',
    defaultTab: 'admin',
    tabs: [{ tab: 'admin', label: 'Settings' }]
  },
  {
    id: 'help',
    label: 'Help',
    defaultTab: 'help',
    tabs: [{ tab: 'help', label: 'Help' }]
  },
  {
    id: 'knowledge', label: 'Knowledge', defaultTab: 'memory',
    tabs: [{ tab: 'memory', label: 'Memory explorer' }]
  }
]


export const SETTINGS_CATEGORIES = [
  { id: 'workspaces', label: 'Workspaces', defaultSection: 'workspaces' },
  { id: 'agents', label: 'Agents', defaultSection: 'families' },
  { id: 'policies', label: 'Policies', defaultSection: 'context-policy' },
  { id: 'system', label: 'System', defaultSection: 'runtime' }
] as const
export type SettingsCategoryId = typeof SETTINGS_CATEGORIES[number]['id']
export type AdminSectionId = 'overview' | 'context-policy' | 'families' | 'workspaces' | 'groups' | 'namespaces' | 'skills' | 'diagnostics' | 'runtime' | 'capabilities' | 'execution-environment'
export interface SettingsPage { id: AdminSectionId; label: string; description: string; category?: SettingsCategoryId; help: string }
export const SETTINGS_PAGES: SettingsPage[] = [
  { id: 'overview', label: 'Settings', description: 'Runtime configuration by category.', help: 'admin-overview' },
  { id: 'workspaces', label: 'Workspaces', category: 'workspaces', description: 'Create, archive and restore workspaces.', help: 'admin-workspaces' },
  { id: 'groups', label: 'Groups', category: 'workspaces', description: 'Managed membership groups and group holds.', help: 'admin-groups' },
  { id: 'families', label: 'Availability', category: 'agents', description: 'Global and workspace agent family availability.', help: 'admin-families' },
  { id: 'skills', label: 'Skills', category: 'agents', description: 'Install Codorq skills per agent family.', help: 'admin-skills' },
  { id: 'capabilities', label: 'Capabilities', category: 'agents', description: 'Family and model capability routing.', help: 'admin-capabilities' },
  { id: 'context-policy', label: 'Context', category: 'policies', description: 'Context lifecycle thresholds and actions.', help: 'admin-context-policy' },
  { id: 'namespaces', label: 'Namespaces', category: 'system', description: 'Runtime data partitions, distinct from managed groups.', help: 'admin-namespaces' },
  { id: 'runtime', label: 'Runtime', category: 'system', description: 'Database, paths, TTL and notifications.', help: 'admin-runtime' },
  { id: 'execution-environment', label: 'Environment', category: 'system', description: 'Machine and agent CLI preflight.', help: 'admin-execution-environment' },
  { id: 'diagnostics', label: 'Diagnostics', category: 'system', description: 'Sanitized support export.', help: 'admin-diagnostics' }
]
export function settingsPage(route = ''): SettingsPage {
  const parts = route.replace(/^admin\/?/, '').split('/')
  const id = parts.length > 1 ? parts[1] : parts[0]
  return SETTINGS_PAGES.find(page => page.id === id && (!page.category || parts.length < 2 || page.category === parts[0])) || SETTINGS_PAGES[0]
}
export function settingsHash(id: AdminSectionId): string {
  const page = SETTINGS_PAGES.find(entry => entry.id === id)!
  return page.category ? `admin/${page.category}/${page.id}` : 'admin'
}
export const COCKPIT_PAGES = [
  { route: '', label: 'Cockpit', help: 'cockpit-home' },
  { route: 'metrics', label: 'Metrics', help: 'cockpit-progress' },
  { route: 'health', label: 'Health', help: 'cockpit-runtime-health' },
  { route: 'needs-you', label: 'Needs you', help: 'cockpit-needs-you' },
  { route: 'lead-queue', label: 'Lead is handling', help: 'cockpit-lead-queue' },
  { route: 'feed', label: 'Feed', help: 'cockpit-feed' }
]

export type WorkspaceViewId = 'overview' | 'metrics' | 'board' | 'findings' | 'roster' | 'memory' | 'conversation' | 'control'

export const WORKSPACE_VIEWS: Array<{ view: WorkspaceViewId; label: string }> = [
  { view: 'memory', label: 'Memory & briefs' },
  { view: 'conversation', label: 'Conversation' },
  { view: 'control', label: 'Control' }
]


export const ROUTE_HELP_ANCHORS: Record<string, string> = {
  // Primary navigation tabs
  home: 'cockpit-home',
  events: 'cockpit-activity',
  cockpit: 'cockpit-home',
  workspaces: 'work-workspaces',
  tasks: 'work-tasks',
  review: 'work-review',
  plans: 'work-plans',
  executions: 'work-plans',
  memory: 'work-memory',
  agents: 'agents-roster',
  messages: 'agents-messages',
  channels: 'agents-messages',
  live: 'activity-timeline',
  observability: 'activity-timeline',
  activity: 'activity-timeline',
  logs: 'activity-logs',
  admin: 'admin-overview',
  help: 'help'
}

/**
 * Mapping for scoped workspace views: #workspaces/<id>/<view>
 */
export const WORKSPACE_VIEW_HELP_ANCHORS: Record<WorkspaceViewId, string> = {
  overview: 'cockpit-home',
  metrics: 'workspace-metrics',
  board: 'workspace-board',
  findings: 'work-review',
  roster: 'workspace-roster',
  memory: 'workspace-memory',
  conversation: 'workspace-conversation',
  control: 'workspace-control'
}
