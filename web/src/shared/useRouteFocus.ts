import { useCallback, useEffect, useRef } from 'react'

const ENTRY_KEY = 'codorqFocusEntry'
const CONTROLS = 'a, button, input, select, textarea, [role="button"]'
type Origin = { key: string | null; tag: string; id: string; href: string | null; label: string; text: string; ordinal: number }

function matches(element: HTMLElement, origin: Origin): boolean {
  if (element.tagName !== origin.tag) return false
  if (origin.key) return element.getAttribute('data-route-focus-key') === origin.key
  if (origin.id) return element.id === origin.id
  if (origin.href) return element.getAttribute('href') === origin.href
  return (element.getAttribute('aria-label') || '') === origin.label
    && (element.textContent || '').trim() === origin.text
}

/** Focus belongs to a history entry, not a URL: two visits may leave from different controls. */
export function useRouteFocus(routeKey: string, ready: boolean, tasksOwnHeading: boolean) {
  const origins = useRef(new Map<string, Origin>())
  const sequence = useRef(0)
  const prefix = useRef(`focus-${Date.now()}-${Math.random()}`)
  const restore = useRef<Origin | undefined>(undefined)
  const clicked = useRef<HTMLElement | null>(null)
  const entry = useCallback(() => {
    let key = window.history.state?.[ENTRY_KEY] as string | undefined
    if (!key) {
      key = `${prefix.current}-${sequence.current++}`
      // Preserve the URL and other owners' history state. This adds no entry.
      window.history.replaceState({ ...window.history.state, [ENTRY_KEY]: key }, '')
    }
    return key
  }, [])
  const rememberOrigin = useCallback(() => {
    const main = document.getElementById('main-content')
    const active = clicked.current || document.activeElement
    if (!(active instanceof HTMLElement) || !main?.contains(active) || !active.matches(CONTROLS)) return
    const origin: Origin = {
      key: active.getAttribute('data-route-focus-key'), tag: active.tagName, id: active.id, href: active.getAttribute('href'),
      label: active.getAttribute('aria-label') || '', text: (active.textContent || '').trim(), ordinal: 0
    }
    origin.ordinal = Array.from(main.querySelectorAll<HTMLElement>(CONTROLS)).filter(e => matches(e, origin)).indexOf(active)
    origins.current.set(entry(), origin)
  }, [entry])

  useEffect(() => {
    entry()
    const onPop = () => { restore.current = origins.current.get(window.history.state?.[ENTRY_KEY]) }
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof window.Element ? event.target.closest<HTMLElement>(CONTROLS) : null
      if (!target || !document.getElementById('main-content')?.contains(target)) return
      clicked.current = target
      rememberOrigin()
      queueMicrotask(() => { clicked.current = null })
    }
    window.addEventListener('popstate', onPop)
    document.addEventListener('click', onClick, true)
    return () => {
      window.removeEventListener('popstate', onPop)
      document.removeEventListener('click', onClick, true)
    }
  }, [entry, rememberOrigin])

  useEffect(() => {
    if (!ready) return
    entry()
    const main = document.getElementById('main-content')
    if (!main) return
    const origin = restore.current
    restore.current = undefined
    if (tasksOwnHeading && !origin) return
    let finished = false
    let headingFocused: HTMLElement | null = null
    const observer = new window.MutationObserver(() => focusDestination())
    const stop = () => { finished = true; observer.disconnect() }
    const focusDestination = () => {
      if (finished) return
      const control = origin && Array.from(main.querySelectorAll<HTMLElement>(CONTROLS))
        .filter(e => matches(e, origin))[origin.ordinal]
      if (control && !control.matches(':disabled, [hidden]') && !control.closest('[hidden], [inert]')) {
        control.focus()
        if (document.activeElement === control) stop()
        return
      }
      if (headingFocused?.isConnected) return
      const active = document.activeElement
      // Preserve deliberate child focus (task detail, findings, etc.).
      if (!origin && active && active !== main && main.contains(active)) { stop(); return }
      const heading = main.querySelector<HTMLElement>('h1, h2, h3')
      if (!heading) return // async destination: never settle for MAIN/BODY
      if (!heading.hasAttribute('tabindex')) heading.tabIndex = -1
      heading.focus()
      headingFocused = heading
      // If the origin was deleted, the heading is the fallback. Otherwise the
      // async control may still arrive; stop trying as soon as the user acts.
    }
    observer.observe(main, { childList: true, subtree: true, attributes: true })
    document.addEventListener('keydown', stop, true)
    document.addEventListener('pointerdown', stop, true)
    focusDestination()
    return () => {
      stop()
      document.removeEventListener('keydown', stop, true)
      document.removeEventListener('pointerdown', stop, true)
    }
  }, [routeKey, ready, tasksOwnHeading, entry])

  return rememberOrigin
}
