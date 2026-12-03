import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { TaskNode } from '../types'
import { TaskRow } from './TaskRow'

type Props = {
  tasks: TaskNode[]
  selectedTaskId: string
  onSelect: (id: string) => void
  agentLabel?: (id: string) => string | undefined
  loading?: boolean
  initialScrollTop?: number
  onScrollTopChange?: (scrollTop: number) => void
  focusTaskId?: string
  onFocusHandled?: () => void
  onFocusMissing?: () => void
  unavailable?: boolean
}

const ROW_HEIGHT = 36
const OVERSCAN = 8

export function TaskList({
  tasks,
  selectedTaskId,
  onSelect,
  agentLabel,
  loading = false,
  initialScrollTop = 0,
  onScrollTopChange,
  focusTaskId,
  onFocusHandled,
  onFocusMissing,
  unavailable = false
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(initialScrollTop)
  const [viewportHeight, setViewportHeight] = useState(480)

  // Both of the following depend on containerRef.current, but a ref only attaches once its element
  // is actually returned from render -- and both the loading and empty-filter branches below return
  // without it. An effect with an empty dependency array runs exactly once per mount and never
  // again, so a component whose very first commit takes one of those branches would otherwise never
  // attach its scroll listener (or ever get another chance to) for that mount's entire lifetime.
  // hasRows flips exactly when the ref'd element starts (or stops) being rendered.
  const hasRows = tasks.length > 0

  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el || !initialScrollTop) return
    el.scrollTop = initialScrollTop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasRows])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const onScroll = () => {
      setScrollTop(el.scrollTop)
      onScrollTopChange?.(el.scrollTop)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    const resize = () => setViewportHeight(el.clientHeight || 480)
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    return () => {
      el.removeEventListener('scroll', onScroll)
      observer.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasRows])

  const { startIndex, endIndex, padTop, padBottom } = useMemo(() => {
    const total = tasks.length
    if (total <= 80) {
      return { startIndex: 0, endIndex: total, padTop: 0, padBottom: 0 }
    }
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
    const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2
    const end = Math.min(total, start + visibleCount)
    return {
      startIndex: start,
      endIndex: end,
      padTop: start * ROW_HEIGHT,
      padBottom: (total - end) * ROW_HEIGHT
    }
  }, [tasks.length, scrollTop, viewportHeight])

  // The requested row may not be in the currently rendered virtualized slice -- e.g. a restored
  // scroll offset from before detail was opened no longer matches the row's position because a
  // refresh or re-sort moved it while detail was open. Bringing it into view changes scrollTop,
  // which changes startIndex/endIndex, so this effect runs again once the row is actually mounted
  // and can be focused; declaring the request handled before that would strand focus on nothing.
  useEffect(() => {
    if (!focusTaskId) return
    const index = tasks.findIndex((task) => task.id === focusTaskId)
    if (index === -1) {
      onFocusMissing ? onFocusMissing() : onFocusHandled?.()
      return
    }
    if (index < startIndex || index >= endIndex) {
      const target = Math.max(0, index * ROW_HEIGHT - viewportHeight / 2)
      const el = containerRef.current
      if (el) el.scrollTop = target
      setScrollTop(target)
      return
    }
    const el = containerRef.current
    const row = el
      ? Array.from(el.querySelectorAll<HTMLElement>('[data-task-id]')).find((node) => node.dataset.taskId === focusTaskId)
      : undefined
    if (row) {
      row.scrollIntoView?.({ block: 'nearest' })
      row.focus()
    }
    onFocusHandled?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTaskId, tasks, startIndex, endIndex, viewportHeight])

  if (tasks.length === 0 && loading) {
    return <p className="muted task-list-empty">Loading tasks…</p>
  }

  if (tasks.length === 0 && unavailable) {
    return <p className="muted task-list-empty">Task data unavailable.</p>
  }

  if (tasks.length === 0) {
    return <p className="muted task-list-empty">No tasks match the active filters.</p>
  }

  const slice = tasks.slice(startIndex, endIndex)

  return (
    <div className="task-list-scroll" ref={containerRef}>
      {padTop > 0 && <div style={{ height: padTop }} />}
      {slice.map((task) => (
        <TaskRow
          key={task.id}
          task={task}
          selected={task.id === selectedTaskId}
          onSelect={onSelect}
          agentLabel={agentLabel}
        />
      ))}
      {padBottom > 0 && <div style={{ height: padBottom }} />}
    </div>
  )
}
