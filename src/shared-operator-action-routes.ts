// Explicit feed actions accept canonical destinations that the operator UI supports, rather
// than arbitrary hashes (the app falls back to Home or Overview for unsupported routes).
// Backend eligibility and frontend buttons share this bounded contract. Routing tests check
// it against the actual app resolver and the rendered destination sections.
const ROOT_ROUTES = new Set([
  'home', 'workspaces', 'tasks', 'review', 'plans', 'memory', 'agents', 'messages',
  'events', 'live', 'logs', 'admin', 'help'
])
const ADMIN_ROUTES = new Set([
  'context-policy', 'families', 'workspaces', 'namespaces', 'skills', 'diagnostics',
  'runtime', 'capabilities', 'execution-environment', 'groups'
])
const ADMIN_CATEGORY_ROUTES: Record<string, ReadonlySet<string>> = {
  workspaces: new Set(['workspaces', 'groups']),
  agents: new Set(['families', 'skills', 'capabilities']),
  policies: new Set(['context-policy']),
  system: new Set(['namespaces', 'runtime', 'execution-environment', 'diagnostics'])
}
const HOME_ROUTES = new Set(['needs-you', 'lead-queue', 'conversation', 'progress', 'feed', 'metrics', 'health', 'board'])
const WORKSPACE_ROUTES = new Set(['roster', 'memory', 'conversation', 'control'])

function isCanonicalId(segment: string | undefined): boolean {
  if (!segment) return false
  try {
    const id = decodeURIComponent(segment)
    return Boolean(id) && !/[\s\u0000-\u001f\u007f/#?]/.test(id) && encodeURIComponent(id) === segment
  } catch {
    return false
  }
}

/** A destination is a supported bare hash, with no URL, query or whitespace. Existing Admin aliases remain accepted. */
export function isOperatorActionRoute(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (ROOT_ROUTES.has(value)) return true
  const segments = value.split('/')
  if (segments.length === 2) {
    if (segments[0] === 'admin') return ADMIN_ROUTES.has(segments[1])
    if (segments[0] === 'home') return HOME_ROUTES.has(segments[1])
    if (segments[0] === 'tasks') return isCanonicalId(segments[1])
  }
  if (segments.length === 3) {
    if (segments[0] === 'admin') return ADMIN_CATEGORY_ROUTES[segments[1]]?.has(segments[2]) === true
    if (segments[0] === 'workspaces') return isCanonicalId(segments[1]) && WORKSPACE_ROUTES.has(segments[2])
    if (segments[0] === 'agents' && segments[1] === 'conversation') return isCanonicalId(segments[2])
  }
  return false
}
