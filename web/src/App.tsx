import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { APP_VERSION } from './version'
import type { ConfigResponse, TabId } from './types'
import { fetchJson } from './utils'
import { Shell, BrandMark } from './components'
import { useKeyboardMap } from './useKeyboardMap'
import { useRouteFocus } from './shared/useRouteFocus'

export type Theme = 'dark' | 'light' | 'dark-blue'
export type ThemeOption = { value: Theme; label: string }

const THEMES: ThemeOption[] = [
  { value: 'dark', label: 'Dark Teal' },
  { value: 'dark-blue', label: 'Dark Blue' },
  { value: 'light', label: 'Light' },
]

function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('codorq-theme') as Theme | null
    return saved && THEMES.some(t => t.value === saved) ? saved : 'dark'
  })
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('codorq-theme', theme)
  }, [theme])
  return [theme, setTheme]
}
import { LiveTab } from './LiveTab'
import { TasksTab } from './TasksTab'
import { WorkspacesTab } from './WorkspacesTab'
import { ChannelsTab } from './ChannelsTab'
import { ExecutionsTab } from './ExecutionsTab'
import { useResource } from './lib/useResource'
import type { WorkspaceGroup } from './admin/WorkspaceGroupsPanel'
import { LogsTab } from './LogsTab'
import { MemoryTab } from './MemoryTab'
import { AdminTab } from './AdminTab'
import { HelpTab } from './HelpTab'
import { AgentsTab } from './AgentsTab'
import { ReviewTab } from './ReviewTab'
import { EventsTab } from './EventsTab'
import { CockpitTab } from './CockpitTab'
import { ToastProvider } from './useToast'
import { CockpitErrorBoundary } from './CockpitErrorBoundary'
import { PublishReleaseScopeContext, ReleaseScopeSelect, type ReleaseScopeControl } from './shared/releaseScopeControl'
import { AppNavigation } from './shell/AppNavigation'
import { PageHelpLink } from './shared/PageHelpLink'
import {
  readRememberedWorkspaceScope,
  namespaceFromUrl,
  readWorkspaceIdFromLocation,
  rememberWorkspaceScope,
  subscribeToWorkspaceScope,
  urlHasExplicitWorkspaceScope,
  urlWithWorkspaceId,
  workspaceScopeFromUrlOrPreference,
  writeWorkspaceIdToUrl,
  writeWorkspaceRouteToUrl
} from './shared/workspaceScope'
import type { WorkspaceRecord } from './types'

import {
  PRIMARY_SECTIONS,
  activeNavTrail,
  navigationGroups,
  TASK_VIEW_ROUTES,
  normalizeInvalidHash,
  resolveDestinationLocation,
  resolveHashLocation,
  routeFromHash,
  tabFromHash,
  TAB_REDIRECT_MAP,
  workspaceRoute,
  workspaceIdFromRoute,
  workspaceViewFromRoute
} from './shared/navigation'
import { activeNavTrailItems } from './shared/navigation'
import { applyRouteParamsToUrl } from './cockpit/signal-routing'
import { hashForScopeChange } from './shared/navigation'

const HEADER_PICKER_ID = 'workspace-scope-picker'
const CONTEXT_PICKER_ID = 'workspace-context-picker'

function WorkspaceSwitcher({
  id,
  value,
  workspaces,
  onChange
}: {
  id: string
  value: string
  workspaces: WorkspaceRecord[]
  onChange: (workspaceId: string) => void
}) {
  // The API orders by actual activity. Promote only the current choice, preserving that
  // order for every other workspace and keeping the All workspaces sentinel separate.
  const choices = value
    ? [...workspaces.filter((workspace) => workspace.id === value), ...workspaces.filter((workspace) => workspace.id !== value)]
    : workspaces
  return (
    <>
      <label htmlFor={id}>Workspace</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">All workspaces</option>
        {value && !workspaces.some((workspace) => workspace.id === value) && (
          <option value={value}>{value}</option>
        )}
        {choices.map((workspace) => (
          <option key={workspace.id} value={workspace.id}>{workspace.title}</option>
        ))}
      </select>
    </>
  )
}

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>(tabFromHash)
  // Tracked as state, not derived inline from window.location.hash on every render: React bails
  // out of a re-render when setActiveTab receives the same tab id (e.g. navigating between two
  // sub-routes of the same tab), so a route-only change would otherwise never repaint (finding:
  // browser back/forward between two task-detail routes silently did nothing).
  const [activeRoute, setActiveRoute] = useState<string>(routeFromHash)
  const [config, setConfig] = useState<ConfigResponse | null>(null)
  const [namespace, setNamespace] = useState('work')
  const [loadingConfig, setLoadingConfig] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [theme, setTheme] = useTheme()
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([])
  const [scopeGroupId, setScopeGroupId] = useState(() => new URL(window.location.href).searchParams.get('groupId') || '')
  const groups = useResource<{ groups: WorkspaceGroup[] }>('workspace-groups', () => fetchJson('/api/workspace-groups'), { refreshIntervalMs: 60_000 })
  const groupMemberIds = useMemo(() => scopeGroupId ? new Set(groups.data?.groups?.find(group => group.id === scopeGroupId && !group.archivedAt)?.memberWorkspaceIds ?? []) : undefined, [groups.data, scopeGroupId])
  const [scopeWorkspaceId, setScopeWorkspaceId] = useState(() => readWorkspaceIdFromLocation())
  const [workspacesNamespace, setWorkspacesNamespace] = useState<string | null>(null)
  const [scopeFallbackMessage, setScopeFallbackMessage] = useState('')
  const [scopeResolvedNamespace, setScopeResolvedNamespace] = useState<string | null>(null)
  const [navOpen, setNavOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [releaseScopeControl, setReleaseScopeControl] = useState<ReleaseScopeControl | null>(null)
  const [switcherOutOfView, setSwitcherOutOfView] = useState(false)
  const switcherRef = useRef<HTMLDivElement>(null)
  const navToggleRef = useRef<HTMLButtonElement>(null)
  const settingsRef = useRef<HTMLDivElement>(null)
  const settingsTriggerRef = useRef<HTMLButtonElement>(null)

  const rememberOriginFocus = useRouteFocus(`${activeTab}:${activeRoute}:${scopeWorkspaceId}`, !loadingConfig && scopeResolvedNamespace === namespace, activeTab === 'tasks')

  // `params` are written onto the destination only (section 7 of the 0.5 UI closeout contract):
  // the entry being left is never rewritten, and re-selecting the current destination adds no
  // history entry.
  const navigate = useCallback((tab: TabId, route?: string, params?: URLSearchParams) => {
    let canonicalTab = TAB_REDIRECT_MAP[tab] || tab
    let hash = route || canonicalTab
    if (route) {
      if (route.startsWith('executions')) {
        hash = route.replace(/^executions/, 'plans')
      } else if (route.startsWith('channels')) {
        hash = route.replace(/^channels/, 'messages')
      } else if (route.startsWith('observability')) {
        hash = route.replace(/^observability/, 'live')
      }
    }
    const routeWorkspace = route?.match(/^workspaces\/([^/]+)/)
    const requestedWorkspaceId = routeWorkspace ? decodeURIComponent(routeWorkspace[1]) : undefined
    const workspaceId = requestedWorkspaceId || params?.get('workspaceId') || readWorkspaceIdFromLocation()

    const { url, canonicalTab: resolvedTab } = resolveDestinationLocation(new URL(window.location.href), hash, {
      workspaceId,
      params
    })

    if (url.toString() !== window.location.href) {
      rememberOriginFocus()
      window.history.pushState(null, '', url.toString())
    }
    if (requestedWorkspaceId) {
      rememberWorkspaceScope(namespace, requestedWorkspaceId)
      setScopeWorkspaceId(requestedWorkspaceId)
      setScopeFallbackMessage('')
    }
    setActiveTab(resolvedTab)
    setActiveRoute(routeFromHash())
  }, [namespace, rememberOriginFocus])

  const navigateToHash = useCallback((hash: string) => {
    const legacyReviewTask = hash.replace(/^#/, '').match(/^review\/(.+)$/)
    if (legacyReviewTask) {
      const params = new URLSearchParams(window.location.search)
      try { params.set('taskId', decodeURIComponent(legacyReviewTask[1])) }
      catch { params.set('taskId', legacyReviewTask[1]) }
      navigate('tasks', 'tasks/review', params)
      return
    }
    const { tab } = resolveHashLocation(hash)
    navigate(tab, hash.includes('/') ? hash : undefined)
  }, [navigate])

  const selectGroup = (groupId: string) => {
    rememberOriginFocus()
    const url = new URL(window.location.href)
    if (groupId) url.searchParams.set('groupId', groupId)
    else url.searchParams.delete('groupId')
    url.searchParams.delete('workspaceId')
    url.searchParams.delete('release')
    url.hash = hashForScopeChange(activeTab, activeRoute, '')
    window.history.pushState(null, '', url.toString())
    setScopeGroupId(groupId)
    setScopeWorkspaceId('')
    rememberWorkspaceScope(namespace, undefined)
    setActiveTab(tabFromHash())
    setActiveRoute(routeFromHash())
  }

  const selectWorkspace = (nextId: string) => {
    rememberOriginFocus()
    rememberWorkspaceScope(namespace, nextId || undefined)
    setScopeFallbackMessage('')
    setScopeWorkspaceId(nextId)
    writeWorkspaceRouteToUrl(nextId || undefined, hashForScopeChange(activeTab, activeRoute, nextId), false, true)
    setActiveTab(tabFromHash())
    setActiveRoute(routeFromHash())
  }

  useEffect(() => {
    normalizeInvalidHash()
    setActiveTab(tabFromHash())
    setActiveRoute(routeFromHash())
    const handler = () => {
      normalizeInvalidHash()
      setActiveTab(tabFromHash())
      setActiveRoute(routeFromHash())
      setScopeWorkspaceId(readWorkspaceIdFromLocation())
      setScopeGroupId(new URL(window.location.href).searchParams.get('groupId') || '')
    }
    window.addEventListener('popstate', handler)
    return () => window.removeEventListener('popstate', handler)
  }, [])

  useEffect(() => subscribeToWorkspaceScope((workspaceId) => {
    setScopeWorkspaceId(workspaceId)
    rememberWorkspaceScope(namespace, workspaceId || undefined)
  }), [namespace])

  // Resolve the shared scope before mounting data surfaces. Restoring a remembered choice
  // must update the URL on every route, so navigation and subscribed surfaces share it too.
  useEffect(() => {
    if (!config) return
    const url = new URL(window.location.href)
    const resolvedScope = workspaceScopeFromUrlOrPreference(url, namespace)
    setScopeWorkspaceId(resolvedScope)
    if (!urlHasExplicitWorkspaceScope(url) && readRememberedWorkspaceScope(namespace) !== undefined) {
      if (resolvedScope) setScopeFallbackMessage('')
      if (resolvedScope && (!url.hash || url.hash === '#home')) {
        writeWorkspaceRouteToUrl(resolvedScope, 'home', true)
        setActiveTab('home')
        setActiveRoute(routeFromHash())
      } else {
        writeWorkspaceIdToUrl(resolvedScope || undefined)
      }
    }
    setScopeResolvedNamespace(namespace)
  }, [config, namespace])

  useEffect(() => {
    let cancelled = false
    fetchJson<{ workspaces: WorkspaceRecord[] }>(`/api/workspaces?namespace=${encodeURIComponent(namespace)}`)
      .then((data) => {
        if (cancelled) return
        setWorkspaces(data.workspaces || [])
        setWorkspacesNamespace(namespace)
      })
      .catch(() => {
        if (cancelled) return
        setWorkspaces([])
        // An unavailable list is not proof that the scoped workspace is missing. Keep the
        // namespace unvalidated so the fallback effect cannot erase an explicit or remembered
        // choice during a transient API/runtime failure.
        setWorkspacesNamespace(null)
      })
    return () => { cancelled = true }
  }, [namespace])

  useEffect(() => {
    if (!config || namespace !== config.namespace) return
    if (!scopeWorkspaceId || workspacesNamespace !== namespace) return
    if (workspaces.some((workspace) => workspace.id === scopeWorkspaceId)) {
      setScopeFallbackMessage('')
      return
    }
    setScopeWorkspaceId('')
    setScopeFallbackMessage(`Workspace ${scopeWorkspaceId} is not available in ${namespace}; showing all workspaces.`)
    rememberWorkspaceScope(namespace, undefined)
    // A workspace deep link lands on the directory so the operator can pick an available one;
    // Cockpit links stay on the all-workspaces Cockpit. The route and the query are cleared in one
    // write: a workspace route still naming the missing workspace would scope the page again.
    const unavailableLegacyWorkspaceBoard = activeTab === 'tasks' && window.location.hash.startsWith('#workspaces/') && Boolean(resolveHashLocation(window.location.hash).workspaceId)
    if (activeTab === 'workspaces' || activeTab === 'home' || activeTab === 'cockpit' || unavailableLegacyWorkspaceBoard) {
      const fallbackTab: TabId = activeTab === 'workspaces' && !unavailableLegacyWorkspaceBoard ? 'workspaces' : 'home'
      writeWorkspaceRouteToUrl(undefined, fallbackTab, true)
      setActiveTab(fallbackTab)
      setActiveRoute('')
    } else {
      writeWorkspaceIdToUrl(undefined)
    }
  }, [activeTab, config, namespace, scopeWorkspaceId, workspaces, workspacesNamespace])

  // The header switcher is the one visible workspace identity; once it scrolls away a compact
  // context bar takes over, and the off-screen switcher leaves the focus and accessibility order.
  useEffect(() => {
    const target = switcherRef.current
    if (!target || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => {
      const contextHadFocus = document.activeElement?.id === CONTEXT_PICKER_ID
      setSwitcherOutOfView(!entry.isIntersecting)
      if (entry.isIntersecting && contextHadFocus) {
        requestAnimationFrame(() => document.getElementById(HEADER_PICKER_ID)?.focus())
      }
    })
    observer.observe(target)
    return () => observer.disconnect()
  }, [config, loadingConfig, scopeResolvedNamespace])

  useEffect(() => {
    if (!navOpen && !settingsOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (settingsOpen) {
        setSettingsOpen(false)
        settingsTriggerRef.current?.focus()
      } else {
        setNavOpen(false)
        navToggleRef.current?.focus()
      }
    }
    const onPointerDown = (event: MouseEvent) => {
      if (settingsOpen && !settingsRef.current?.contains(event.target as Node)) setSettingsOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [navOpen, settingsOpen])

  const navGroups = useMemo(
    () => navigationGroups(activeTab, activeRoute, scopeWorkspaceId),
    [activeTab, activeRoute, scopeWorkspaceId]
  )
  const breadcrumb = activeNavTrail(navGroups)
  const breadcrumbItems = activeNavTrailItems(navGroups)
  const currentViewLabel = breadcrumb[breadcrumb.length - 1] || ''
  const showContextBar = Boolean(scopeWorkspaceId) && switcherOutOfView
  const isTasksSubview = activeTab === 'tasks' && TASK_VIEW_ROUTES.some((view) => view.route && view.route === activeRoute)
  const hideShellBreadcrumb = activeTab === 'tasks' && Boolean(activeRoute) && !isTasksSubview

  // A workspace route names its own workspace; every other link carries the current scope, so a
  // link opened in a new tab lands in the same context navigate() would produce.
  const hrefFor = useCallback((hash: string) => {
    const { url } = resolveDestinationLocation(new URL(window.location.href), hash, {
      workspaceId: scopeWorkspaceId
    })
    return `${url.pathname}${url.search}${url.hash}`
  }, [scopeWorkspaceId])

  const keyboardMap = useMemo(() => {
    const map: Record<string, () => void> = {}
    PRIMARY_SECTIONS.forEach((section, index) => {
      map[String(index + 1)] = () => navigate(section.defaultTab)
    })
    return map
  }, [navigate])

  useKeyboardMap(keyboardMap)

  useEffect(() => {
    let cancelled = false
    fetchJson<ConfigResponse>('/api/config')
      .then((data) => {
        if (cancelled) return
        setConfig(data)
        setNamespace(namespaceFromUrl(new URL(window.location.href), data.namespaces, data.namespace))
      })
      .catch((err) => {
        if (cancelled) return
        setError(err.message)
      })
      .finally(() => {
        if (!cancelled) setLoadingConfig(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (loadingConfig) {
    return <Shell>Loading...</Shell>
  }

  if (error || !config) {
    return <Shell>Failed to load config: {error}</Shell>
  }

  if (scopeResolvedNamespace !== namespace) return <Shell>Loading workspace scope...</Shell>

  const namespaceHelp = config.namespaces.length === 1
    ? 'Single namespace'
    : `${config.namespaces.length} namespaces available`

  return (
    <ToastProvider>
      <Shell>
        {/* A hash link would be read as a route and rewritten to #home, so focus moves directly. */}
        <a
          className="skip-link"
          href="#main-content"
          onClick={(event) => {
            event.preventDefault()
            document.getElementById('main-content')?.focus()
          }}
        >
          Skip to content
        </a>
        <header className="topbar">
          <div className="brand-line">
            <BrandMark />
            <span className="brand-text">Codorq</span>
          </div>
          <div ref={switcherRef} className="topbar-workspace-scope" inert={showContextBar}>
            <label htmlFor="workspace-group-scope-picker">Group</label>
                <select id="workspace-group-scope-picker" value={scopeGroupId} onChange={(event) => selectGroup(event.target.value)} disabled={!groups.data && !groups.error}>
                  <option value="">All groups</option>
                  {scopeGroupId && !groups.data?.groups?.some(group => group.id === scopeGroupId) && <option value={scopeGroupId}>{scopeGroupId}</option>}
                  {groups.data?.groups?.filter(group => !group.archivedAt).map(group => <option key={group.id} value={group.id}>{group.title}</option>)}
                </select>
                <WorkspaceSwitcher id={HEADER_PICKER_ID} value={scopeWorkspaceId} workspaces={scopeGroupId ? workspaces.filter(workspace => groups.data?.groups.find(group => group.id === scopeGroupId)?.memberWorkspaceIds.includes(workspace.id)) : workspaces} onChange={selectWorkspace} />
            {releaseScopeControl && <ReleaseScopeSelect id="release-scope-picker" control={releaseScopeControl} />}
          </div>
          <div className="topbar-actions">
            <button
              ref={navToggleRef}
              type="button"
              className="secondary topbar-nav-toggle"
              aria-expanded={navOpen}
              aria-controls="app-nav"
              onClick={() => {
                setSettingsOpen(false)
                setNavOpen((open) => !open)
              }}
            >
              Menu
            </button>
            <a
              className="topbar-help-link"
              href="#help"
              aria-current={activeTab === 'help' ? 'page' : undefined}
              onClick={() => setNavOpen(false)}
            >
              Help
            </a>
            <div className="topbar-settings" ref={settingsRef}>
              <button
                ref={settingsTriggerRef}
                type="button"
                className="secondary topbar-settings-trigger"
                aria-expanded={settingsOpen}
                aria-controls="topbar-settings-panel"
                onClick={() => {
                  setNavOpen(false)
                  setSettingsOpen((open) => !open)
                }}
              >
                Settings
                {config.namespaces.length > 1 && <span className="topbar-settings-group">{namespace}</span>}
              </button>
              <div
                id="topbar-settings-panel"
                className="topbar-settings-panel"
                role="group"
                aria-label="Namespace, groups and appearance"
                hidden={!settingsOpen}
              >
                <label htmlFor="namespace">Namespace</label>
                <select
                  id="namespace"
                  aria-describedby="namespace-context"
                  value={namespace}
                  onChange={(event) => {
                    const nextNamespace = event.target.value
                    if (nextNamespace !== namespace && scopeWorkspaceId) {
                      rememberWorkspaceScope(namespace, undefined)
                      setScopeWorkspaceId('')
                      setScopeFallbackMessage(`Workspace scope cleared while switching to ${nextNamespace}.`)
                      writeWorkspaceRouteToUrl(undefined, 'home', true)
                      setActiveTab('home')
                      setActiveRoute('')
                    }
                    setScopeGroupId('')
                    const groupUrl = new URL(window.location.href)
                    groupUrl.searchParams.delete('groupId')
                    groupUrl.searchParams.delete('namespace')
                    window.history.replaceState(window.history.state, '', groupUrl.toString())
                    setNamespace(nextNamespace)
                  }}
                >
                  {config.namespaces.map((entry) => (
                    <option key={entry} value={entry}>{entry}</option>
                  ))}
                </select>
                <span id="namespace-context" className="topbar-settings-help">{namespaceHelp}</span>
                <button
                  type="button"
                  className="secondary topbar-manage-groups"
                  onClick={() => {
                    setSettingsOpen(false)
                    navigate('admin', 'admin/groups')
                  }}
                >
                  Workspace groups
                </button>
                <label htmlFor="topbar-theme">Theme</label>
                <select
                  id="topbar-theme"
                  value={theme}
                  onChange={(event) => setTheme(event.target.value as Theme)}
                >
                  {THEMES.map((entry) => (
                    <option key={entry.value} value={entry.value}>{entry.label}</option>
                  ))}
                </select>
                <span className="topbar-settings-version">Codorq v{APP_VERSION}</span>
              </div>
            </div>
          </div>
        </header>

        <div className="app-frame">
          <AppNavigation
            id="app-nav"
            groups={navGroups}
            open={navOpen}
            hrefFor={hrefFor}
            onSelect={(hash) => {
              setNavOpen(false)
              navigateToHash(hash)
            }}
          />
          <div className="app-main">
            {/* Zero-height sticky anchor: the bar overlays the content instead of pushing it down
                the moment it appears, so scrolling past the header never makes the page jump. */}
            <div className="workspace-context-anchor">
              {showContextBar && (
                <div className="workspace-context-bar" role="region" aria-label="Workspace context">
                  <WorkspaceSwitcher id={CONTEXT_PICKER_ID} value={scopeWorkspaceId} workspaces={scopeGroupId ? workspaces.filter(workspace => groups.data?.groups.find(group => group.id === scopeGroupId)?.memberWorkspaceIds.includes(workspace.id)) : workspaces} onChange={selectWorkspace} />
                  {releaseScopeControl && <ReleaseScopeSelect id="release-scope-context-picker" control={releaseScopeControl} />}
                  {currentViewLabel && <span className="workspace-context-view">{currentViewLabel}</span>}
                </div>
              )}
            </div>
            {/* One breadcrumb per page: a task detail route renders its own object trail. */}
            {!hideShellBreadcrumb && (
            <div className="app-breadcrumb-row">
            <nav className="app-breadcrumb" aria-label="Breadcrumb">
              <ol className="app-breadcrumb-list">
                {breadcrumbItems.map((item, index) => {
                  const isCurrent = index === breadcrumbItems.length - 1
                  return (
                    <li key={`${item.label}-${index}`} className="app-breadcrumb-entry">
                      {index > 0 && <span className="app-breadcrumb-sep" aria-hidden="true">/</span>}
                      {isCurrent || !item.hash ? (
                        <span className={isCurrent ? 'app-breadcrumb-current' : undefined} aria-current={isCurrent ? 'page' : undefined}>{item.label}</span>
                      ) : (
                        <a
                          href={hrefFor(item.hash)}
                          onClick={(event) => {
                            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                            event.preventDefault()
                            navigateToHash(item.hash!)
                          }}
                        >
                          {item.label}
                        </a>
                      )}
                    </li>
                  )
                })}
              </ol>
            </nav>
            <PageHelpLink
              tab={activeTab}
              route={activeRoute}
              workspaceView={activeTab === 'workspaces' && workspaceIdFromRoute(activeRoute) ? workspaceViewFromRoute(activeRoute) : undefined}
            />
            </div>
            )}
            {scopeFallbackMessage && <p className="scope-fallback-notice" role="status">{scopeFallbackMessage}</p>}

            <main className="panel" id="main-content" tabIndex={-1} aria-label={currentViewLabel || undefined}>
              <CockpitErrorBoundary resetKey={`${namespace}:${activeTab}:${activeRoute}`}>
                {(activeTab === 'home' || activeTab === 'cockpit') && (
                  <PublishReleaseScopeContext.Provider value={setReleaseScopeControl}>
                    {scopeWorkspaceId && (activeRoute === 'metrics' || activeRoute === 'board') ? (
                      <WorkspacesTab namespace={namespace} humanName={config.humanName} projectPath={config.projectPath}
                        wakeFloors={config.wakeFloors} workspaceId={scopeWorkspaceId} view={activeRoute}
                        hrefFor={hrefFor} onNavigate={navigate} />
                    ) : <CockpitTab namespace={namespace} workspaceId={scopeWorkspaceId} groupId={scopeGroupId} route={activeRoute} onNavigate={navigate} />}
                  </PublishReleaseScopeContext.Provider>
                )}
                {activeTab === 'agents' && <AgentsTab key={namespace} namespace={namespace} workspaceId={scopeWorkspaceId} route={activeRoute} />}
                {(activeTab === 'workspaces' || (activeTab === 'agents' && Boolean(scopeWorkspaceId))) && (
                  <PublishReleaseScopeContext.Provider value={setReleaseScopeControl}>
                  <WorkspacesTab
                    namespace={namespace}
                    humanName={config.humanName}
                    projectPath={config.projectPath}
                    wakeFloors={config.wakeFloors}
                    workspaceId={activeTab === 'agents' || activeRoute ? scopeWorkspaceId : ''}
                    view={activeTab === 'agents' ? 'roster' : workspaceViewFromRoute(activeRoute)}
                    embeddedRoster={activeTab === 'agents'}
                    hrefFor={hrefFor}
                    onNavigate={navigate}
                  />
                  </PublishReleaseScopeContext.Provider>
                )}
                {activeTab === 'tasks' && activeRoute === 'board' && (
                  scopeWorkspaceId ? (
                    <PublishReleaseScopeContext.Provider value={setReleaseScopeControl}>
                      <WorkspacesTab
                        namespace={namespace}
                        humanName={config.humanName}
                        projectPath={config.projectPath}
                        wakeFloors={config.wakeFloors}
                        workspaceId={scopeWorkspaceId}
                        view="board"
                        hrefFor={hrefFor}
                        onNavigate={navigate}
                        taskBoardMode
                      />
                    </PublishReleaseScopeContext.Provider>
                  ) : (
                    <section className="workspace-loading-panel" aria-labelledby="tasks-board-scope-title">
                      <h2 id="tasks-board-scope-title">Board</h2>
                      <p className="muted">Choose a workspace in the scope picker to open its task board.</p>
                    </section>
                  )
                )}
                {activeTab === 'tasks' && activeRoute === 'review' && <ReviewTab namespace={namespace} />}
                {(activeTab === 'plans' || activeTab === 'executions') && <ExecutionsTab namespace={namespace} humanName={config.humanName} />}
                {activeTab === 'events' && <EventsTab namespace={namespace} workspaceId={scopeWorkspaceId} groupId={scopeGroupId} onNavigate={navigate} />}
                {activeTab === 'logs' && <LogsTab namespace={namespace} />}
                {activeTab === 'live' && <LiveTab namespace={namespace} />}
                {activeTab === 'tasks' && activeRoute !== 'board' && activeRoute !== 'review' && <PublishReleaseScopeContext.Provider value={setReleaseScopeControl}><TasksTab workspaceIds={scopeWorkspaceId ? undefined : groupMemberIds} namespace={namespace} route={activeRoute === 'releases' ? '' : activeRoute} view={activeRoute === 'releases' ? 'releases' : activeRoute ? undefined : 'list'} viewSwitchManaged onNavigate={navigate} /></PublishReleaseScopeContext.Provider>}
                {(activeTab === 'messages' || activeTab === 'channels') && <ChannelsTab namespace={namespace} config={config} />}
                {activeTab === 'memory' && <MemoryTab key={namespace} namespace={namespace} />}
                {activeTab === 'admin' && (
                  <AdminTab
                    namespace={namespace}
                    availableNamespaces={config.namespaces}
                    selectedWorkspaceId={scopeWorkspaceId}
                    route={activeRoute}
                    projectPath={config.projectPath}
                    onNavigate={navigate}
                  />
                )}
                {activeTab === 'review' && <ReviewTab namespace={namespace} />}
                {activeTab === 'help' && <HelpTab />}
              </CockpitErrorBoundary>
            </main>
          </div>
        </div>
      </Shell>
    </ToastProvider>
  )
}
