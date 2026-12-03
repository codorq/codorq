import { useCallback, useEffect, useRef, useState } from 'react'

// One storage contract for every filter/segmented control that is a view preference. A stored
// value is only ever a rendering choice: the workspace and namespace an operator is looking at
// stay in the URL, so restoring a preference can never widen or move the data scope.
export const VIEW_PREFERENCE_PREFIX = 'codorq.view'
export const VIEW_PREFERENCES_RESET_EVENT = 'codorq:view-preferences-reset'

// A control that is the same on every workspace stores one value under this scope; a control
// whose meaning depends on the workspace stores one value per workspace id.
export const GLOBAL_VIEW_SCOPE = '@global'

function getStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function viewPreferenceKey(page: string, control: string, workspaceId?: string): string {
  return `${VIEW_PREFERENCE_PREFIX}.${page}.${control}.${workspaceId || GLOBAL_VIEW_SCOPE}`
}

// A stored value that is no longer one of this control's options -- a renamed status, a filter
// saved by an older build, a workspace whose data no longer supports it -- resolves to the
// default instead of leaving the view pinned to something the page cannot render.
export function readViewPreference<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const storage = getStorage()
  if (!storage) return fallback
  try {
    const stored = storage.getItem(key)
    if (stored === null) return fallback
    return (allowed as readonly string[]).includes(stored) ? (stored as T) : fallback
  } catch {
    return fallback
  }
}

export function writeViewPreference(key: string, value: string): void {
  const storage = getStorage()
  if (!storage) return
  try {
    storage.setItem(key, value)
  } catch {
    /* a full or blocked store must not break the control the operator just clicked */
  }
}

export function clearViewPreferences(): number {
  const storage = getStorage()
  if (!storage) return 0
  const keys: string[] = []
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key && key.startsWith(`${VIEW_PREFERENCE_PREFIX}.`)) keys.push(key)
    }
    for (const key of keys) storage.removeItem(key)
  } catch {
    return keys.length
  }
  // Mounted controls hold their restored value in React state, so clearing the store alone would
  // leave the screen showing preferences that no longer exist.
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(VIEW_PREFERENCES_RESET_EVENT))
  }
  return keys.length
}

// The third element shows a value without storing it. A fallback the page applies on the
// operator's behalf -- widening a restored filter that would render an empty view -- must not
// rewrite what the operator last chose, or one unlucky visit silently destroys that choice.
export function useViewPreference<T extends string>(
  page: string,
  control: string,
  allowed: readonly T[],
  fallback: T,
  workspaceId?: string
): [T, (value: T) => void, (value: T) => void] {
  const key = viewPreferenceKey(page, control, workspaceId)
  const [selection, setSelection] = useState(() => ({ key, value: readViewPreference(key, allowed, fallback) }))
  // Scope switches must render the new preference before effects consider empty-result fallback.
  const value = selection.key === key ? selection.value : readViewPreference(key, allowed, fallback)
  if (selection.key !== key) setSelection({ key, value })
  const setValue = useCallback((next: T) => setSelection({ key, value: next }), [key])
  const allowedRef = useRef(allowed)
  const fallbackRef = useRef(fallback)
  allowedRef.current = allowed
  fallbackRef.current = fallback

  const keyRef = useRef(key)
  keyRef.current = key
  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleReset = () => setSelection({ key: keyRef.current, value: readViewPreference(keyRef.current, allowedRef.current, fallbackRef.current) })
    window.addEventListener(VIEW_PREFERENCES_RESET_EVENT, handleReset)
    return () => window.removeEventListener(VIEW_PREFERENCES_RESET_EVENT, handleReset)
  }, [])

  const update = useCallback((next: T) => {
    setValue(next)
    writeViewPreference(key, next)
  }, [key, setValue])

  return [value, update, setValue]
}
