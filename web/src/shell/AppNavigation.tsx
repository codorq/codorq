import type { MouseEvent } from 'react'
import type { NavGroup } from '../shared/navigation'

// Real links so every destination is reachable, copyable and opens in a new tab; a plain click is
// routed in-app because the href also carries ?workspaceId, which would otherwise reload the page.
export function AppNavigation({
  id,
  groups,
  open,
  hrefFor,
  onSelect
}: {
  id: string
  groups: NavGroup[]
  open: boolean
  hrefFor: (hash: string) => string
  onSelect: (hash: string) => void
}) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>, hash: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onSelect(hash)
  }

  return (
    <nav id={id} className={`app-nav${open ? ' app-nav-open' : ''}`} aria-label="Main">
      {groups.map((group) => (
        <div className="app-nav-group" key={group.id}>
          {group.label && <h2 className="app-nav-heading" id={`app-nav-${group.id}`}>{group.label}</h2>}
          <ul className="app-nav-list" aria-labelledby={group.label ? `app-nav-${group.id}` : undefined}>
            {group.items.map((item) => (
              <li key={item.key}>
                <a
                  className={`app-nav-link${item.active ? ' active' : ''}`}
                  href={hrefFor(item.hash)}
                  aria-current={item.active ? 'page' : undefined}
                  onClick={(event) => handleClick(event, item.hash)}
                >
                  {item.label}
                  {item.description && <span className="visually-hidden">, {item.description}</span>}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  )
}
