import type { KeyboardEvent } from 'react'

const interactiveSelector = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  '[role="button"]',
  '[role="tab"]',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

export function activateOnEnterOrSpace<T extends HTMLElement>(
  event: KeyboardEvent<T>,
  action: () => void
) {
  if (event.target !== event.currentTarget) return
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  action()
}

export function targetIsNestedInteractive<T extends HTMLElement>(event: KeyboardEvent<T>) {
  const target = event.target
  if (!(target instanceof HTMLElement) || target === event.currentTarget) return false
  return Boolean(target.closest(interactiveSelector))
}
