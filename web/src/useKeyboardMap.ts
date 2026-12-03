import { useEffect } from 'react'

export type KeyboardAction = (event: KeyboardEvent) => void
export type KeyboardMap = Record<string, KeyboardAction>

export function useKeyboardMap(map: KeyboardMap, enabled = true): void {
  useEffect(() => {
    if (!enabled) return
    const handler = (event: KeyboardEvent) => {
      const token = buildKeyToken(event)
      const action = map[token]
      if (!action) return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName
      const editable =
        target?.isContentEditable === true ||
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT'
      const isModSubmit = token === 'mod+Enter'
      if (editable && !isModSubmit) return
      event.preventDefault()
      action(event)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [map, enabled])
}

function buildKeyToken(event: KeyboardEvent): string {
  const parts: string[] = []
  if (event.metaKey || event.ctrlKey) parts.push('mod')
  if (event.altKey) parts.push('alt')
  if (event.shiftKey && event.key.length > 1) parts.push('shift')
  parts.push(event.key)
  return parts.join('+')
}
