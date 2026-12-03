// React is imported explicitly because these components are mounted in node:test through tsx, which
// resolves the root tsconfig (classic JSX runtime).
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'

// One bounded-list pattern for long operator lists (task fdf8f1c2): the first page renders, the
// footer states how many of the total are shown, and Show more / Show all reveal the rest with
// keyboard focus moved to the first newly revealed item. Nothing is dropped: every item stays
// reachable, and an item the route points at is always inside the visible range.

const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]'

export type BoundedList = {
  visible: number
  total: number
  pageSize: number
  containerRef: React.RefObject<HTMLElement | null>
  itemProps: (index: number) => { 'data-bounded-index': string }
  showMore: () => void
  showAll: () => void
}

/**
 * `identity` names the result set: the same list refreshed keeps what the operator revealed, while
 * a different list (another view, scope, filter or workspace) starts again from the first page.
 * `initial` is the first page when it differs from later pages, e.g. a share of a page-wide budget.
 * `mustInclude` is the index of an item that has to be visible, such as a deep-linked task; the
 * visible range grows to cover it instead of hiding it behind Show more. `scope` keeps the focus
 * markers of several lists in one container apart, and `container` lets a nested list share its
 * parent's element.
 */
export function useBoundedList(
  identity: string,
  total: number,
  pageSize: number,
  { initial = pageSize, mustInclude = -1, scope = '', container }: {
    initial?: number
    mustInclude?: number
    scope?: string
    container?: React.RefObject<HTMLElement | null>
  } = {}
): BoundedList {
  const [expansion, setExpansion] = useState({ identity, limit: initial })
  let limit = expansion.limit
  if (expansion.identity !== identity) {
    limit = initial
    setExpansion({ identity, limit })
  }
  const ownContainer = useRef<HTMLElement | null>(null)
  const containerRef = container ?? ownContainer
  const pendingFocus = useRef<number | null>(null)
  const visible = Math.min(total, Math.max(limit, mustInclude + 1))

  useEffect(() => {
    const index = pendingFocus.current
    if (index === null) return
    pendingFocus.current = null
    const item = containerRef.current?.querySelector<HTMLElement>(`[data-bounded-index="${scope}${index}"]`)
    if (!item) return
    const target = item.matches(FOCUSABLE) ? item : item.querySelector<HTMLElement>(FOCUSABLE)
    if (target) {
      target.focus()
      return
    }
    item.tabIndex = -1
    item.focus()
  }, [visible])

  const reveal = (nextLimit: number) => {
    if (visible >= total) return
    pendingFocus.current = visible
    setExpansion({ identity, limit: nextLimit })
  }

  return {
    visible,
    total,
    pageSize,
    containerRef,
    itemProps: (index) => ({ 'data-bounded-index': `${scope}${index}` }),
    showMore: () => reveal(visible + pageSize),
    showAll: () => reveal(total)
  }
}

/**
 * The pattern for a list rendered inline in a larger component: each item gets a layout-neutral
 * wrapper that carries the reveal-focus marker, so the item markup itself stays unchanged.
 */
export function BoundedItems<T>({ identity, items, pageSize, initial, noun, note, render }: {
  identity: string
  items: T[]
  pageSize: number
  initial?: number
  noun: string
  note?: string
  render: (item: T, index: number) => React.ReactNode
}) {
  const list = useBoundedList(identity, items.length, pageSize, { initial })
  return (
    <>
      <div ref={list.containerRef as React.RefObject<HTMLDivElement>} className="bounded-items">
        {items.slice(0, list.visible).map((item, index) => (
          <div key={index} className="bounded-item" {...list.itemProps(index)}>{render(item, index)}</div>
        ))}
      </div>
      <BoundedListFooter list={list} noun={noun} note={note} />
    </>
  )
}

/**
 * Renders nothing while the whole list fits in one page. `noun` is plural ("decisions"); `note`
 * states a limit of the source itself, such as "latest 20 loaded".
 */
export function BoundedListFooter({ list, noun, note }: { list: BoundedList; noun: string; note?: string }) {
  if (list.visible >= list.total && list.total <= list.pageSize) return note ? <p className="muted bounded-list-footer">{note}</p> : null
  const remaining = list.total - list.visible
  return (
    <div className="bounded-list-footer">
      <span className="muted" role="status">
        Showing {list.visible} of {list.total} {noun}{remaining > 0 ? ` · ${remaining} more` : ''}{note ? ` · ${note}` : ''}
      </span>
      {remaining > 0 && (
        <button type="button" className="secondary" onClick={list.showMore}>
          Show {Math.min(list.pageSize, remaining)} more
        </button>
      )}
      {remaining > list.pageSize && (
        <button type="button" className="secondary" onClick={list.showAll}>
          Show all {list.total}
        </button>
      )}
    </div>
  )
}
