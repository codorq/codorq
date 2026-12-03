import type { TabId } from '../types.js'
import { helpUrlForRoute } from './helpAnchors.js'
import type { WorkspaceViewId } from './navigation.js'

export function PageHelpLink({
  tab,
  route,
  workspaceView,
  className = 'page-help-link',
  label = 'Page manual'
}: {
  tab: TabId
  route?: string
  workspaceView?: WorkspaceViewId
  className?: string
  label?: string
}) {
  const currentSearch = () => (typeof window === 'undefined' ? '' : window.location.search)
  return (
    <a
      className={className}
      href={helpUrlForRoute(tab, route, workspaceView, currentSearch())}
      // Pages such as Tasks change the query without re-rendering the shell, so resolve again on use.
      onClick={(event) => { event.currentTarget.href = helpUrlForRoute(tab, route, workspaceView, currentSearch()) }}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${label} (opens in new tab)`}
      title="Open contextual operator manual in a new tab"
    >
      <span aria-hidden="true" className="page-help-icon">?</span>
      <span className="page-help-label">{label}</span>
    </a>
  )
}
