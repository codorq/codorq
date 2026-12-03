import { resolveHashLocation, workspaceIdFromRoute } from './navigation.js'

export function readWorkspaceIdFromLocation(): string {
  if (typeof window === 'undefined') return ''
  return workspaceIdFromUrl(new URL(window.location.href))
}

// A #workspaces/<id>[/<view>] route names its workspace, so it scopes the page by itself and wins
// over a disagreeing query -- the same rule navigate() and generated links write. Every other
// route takes its scope from ?workspaceId=.
function workspaceIdFromWorkspaceRoute(url: URL): string {
  const { tab, route, workspaceId } = resolveHashLocation(url.hash)
  if (workspaceId) return workspaceId
  return tab === 'workspaces' ? workspaceIdFromRoute(route) : ''
}

export function workspaceIdFromUrl(url: URL): string {
  return workspaceIdFromWorkspaceRoute(url) || url.searchParams.get('workspaceId') || ''
}

export function urlHasExplicitWorkspaceScope(url: URL): boolean {
  return Boolean(workspaceIdFromWorkspaceRoute(url)) || url.searchParams.has('workspaceId') || url.searchParams.has('groupId')
}

const WORKSPACE_SCOPE_STORAGE_PREFIX = 'codorq-workspace-scope'
const SCOPE_CHANGED_EVENT = 'codorq:workspace-scope-changed'

// undefined means there has never been a deliberate picker choice for this namespace; an empty
// string is the deliberate "All workspaces" choice. Keeping those states distinct lets a fresh
// /app visit restore the operator's last explicit scope without overriding an explicit URL.
export function readRememberedWorkspaceScope(namespace: string): string | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const value = window.localStorage.getItem(`${WORKSPACE_SCOPE_STORAGE_PREFIX}.${namespace}`)
    return value === null ? undefined : value === 'all' ? '' : value
  } catch {
    return undefined
  }
}

export function rememberWorkspaceScope(namespace: string, workspaceId: string | undefined): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(
      `${WORKSPACE_SCOPE_STORAGE_PREFIX}.${namespace}`,
      workspaceId || 'all'
    )
  } catch {
    // Browser privacy settings can disable storage; the URL remains the source of truth.
  }
}

// A link may name its namespace (an approval link does, task 3f6ec8e2); a name the runtime does not
// serve falls back to the runtime's default instead of leaving the page on an empty namespace.
export function namespaceFromUrl(url: URL, namespaces: readonly string[], fallback: string): string {
  const requested = url.searchParams.get('namespace')?.trim()
  return requested && namespaces.includes(requested) ? requested : fallback
}

export function workspaceScopeFromUrlOrPreference(url: URL, namespace: string): string {
  if (urlHasExplicitWorkspaceScope(url)) return workspaceIdFromUrl(url)
  return readRememberedWorkspaceScope(namespace) ?? ''
}

export function urlWithWorkspaceId(url: URL, workspaceId: string | undefined): URL {
  const nextUrl = new URL(url.toString())
  if (workspaceId) nextUrl.searchParams.set('workspaceId', workspaceId)
  else nextUrl.searchParams.delete('workspaceId')
  return nextUrl
}

// pushState/replaceState never fire 'popstate' -- only real back/forward navigation does -- so a
// scope change made by one mounted component (the global picker in App.tsx) would never reach a
// sibling reading scope through its own subscription (Cockpit/Agents/Workspaces) without this
// synthetic event. writeWorkspaceIdToUrl dispatches it on every call; subscribeToWorkspaceScope
// listens for both, so back/forward and same-tab programmatic changes are both delivered.
export function subscribeToWorkspaceScope(listener: (workspaceId: string) => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const handleChange = () => listener(readWorkspaceIdFromLocation())
  window.addEventListener('popstate', handleChange)
  window.addEventListener(SCOPE_CHANGED_EVENT, handleChange)
  return () => {
    window.removeEventListener('popstate', handleChange)
    window.removeEventListener(SCOPE_CHANGED_EVENT, handleChange)
  }
}

export function writeWorkspaceIdToUrl(workspaceId: string | undefined, replace = true): void {
  if (typeof window === 'undefined') return
  const url = urlWithWorkspaceId(new URL(window.location.href), workspaceId)
  const update = replace ? window.history.replaceState : window.history.pushState
  update.call(window.history, null, '', url.toString())
  if (typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event(SCOPE_CHANGED_EVENT))
}

export function writeWorkspaceRouteToUrl(workspaceId: string | undefined, hash: string, replace = false, resetRelease = false): void {
  if (typeof window === 'undefined') return
  const url = urlWithWorkspaceId(new URL(window.location.href), workspaceId)
  if (resetRelease) url.searchParams.delete('release')
  url.hash = hash
  const update = replace ? window.history.replaceState : window.history.pushState
  update.call(window.history, null, '', url.toString())
  if (typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event(SCOPE_CHANGED_EVENT))
}
