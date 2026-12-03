import { useCallback, useEffect, useRef, useState } from 'react'
import { summarizeRecord } from './utils'

export function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="shell">
      {children}
    </div>
  )
}

export function BrandMark() {
  return (
    <svg
      className="brand-logo"
      viewBox="0 0 64 64"
      role="img"
      aria-label="Codorq logo"
    >
      <circle cx="32" cy="32" r="28" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <path d="M14 39h36" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      <path d="M17 39c6-12 24-12 30 0" stroke="currentColor" strokeWidth="2.5" fill="none" strokeLinecap="round" />
      <path d="M25 39v-10M32 39V26M39 39v-10" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  )
}

export function DetailModal({
  open,
  title,
  onClose,
  children
}: {
  open: boolean
  title: string
  onClose: () => void
  children: React.ReactNode
}) {
  if (!open) return null
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            onClose()
          }
        }}
      >
        <div className="section-head-inline">
          <h3>{title}</h3>
          <button className="secondary" onClick={onClose}>Close</button>
        </div>
        {children}
      </div>
    </div>
  )
}

interface ConfirmRequest {
  title: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
}

interface PendingConfirm extends Required<ConfirmRequest> {
  resolve: (result: boolean) => void
}

export function useConfirm(): {
  confirm: (request: ConfirmRequest) => Promise<boolean>
  confirmDialog: React.ReactNode
} {
  const [pending, setPending] = useState<PendingConfirm | null>(null)

  const confirm = useCallback((request: ConfirmRequest) => {
    return new Promise<boolean>((resolve) => {
      setPending({
        title: request.title,
        message: request.message,
        confirmLabel: request.confirmLabel ?? 'Confirm',
        cancelLabel: request.cancelLabel ?? 'Cancel',
        danger: request.danger ?? false,
        resolve
      })
    })
  }, [])

  const settle = useCallback((result: boolean) => {
    setPending((current) => {
      if (current) current.resolve(result)
      return null
    })
  }, [])

  const confirmDialog = pending ? (
    <div className="modal-backdrop" onClick={() => settle(false)}>
      <div
        className="modal-panel confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label={pending.title}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            settle(false)
          }
        }}
      >
        <div className="section-head-inline">
          <h3>{pending.title}</h3>
        </div>
        <p className="confirm-dialog-message">{pending.message}</p>
        <div className="confirm-dialog-actions">
          <button className="secondary" autoFocus onClick={() => settle(false)}>{pending.cancelLabel}</button>
          <button className={pending.danger ? 'danger' : undefined} onClick={() => settle(true)}>{pending.confirmLabel}</button>
        </div>
      </div>
    </div>
  ) : null

  return { confirm, confirmDialog }
}

export function SidePanel({
  open,
  title,
  onClose,
  onSubmit,
  manageFocus = false,
  children
}: {
  open: boolean
  title: string
  onClose: () => void
  onSubmit?: () => void
  manageFocus?: boolean
  children: React.ReactNode
}) {
  const panelRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!open || !manageFocus) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.querySelector<HTMLElement>('button')?.focus()
    // A modal panel keeps focus: whatever moves it outside (a script, an extension, a click that
    // reached the page) brings it back to the panel instead of leaving it behind the open dialog.
    // Another dialog, such as a confirmation opened from the panel, may still take it.
    const contain = (event: FocusEvent) => {
      const panel = panelRef.current
      const target = event.target as Element | null
      if (!panel || !target || panel.contains(target)) return
      if (target.closest?.('[role="dialog"], [role="alertdialog"]')) return
      panel.querySelector<HTMLElement>('button')?.focus()
    }
    document.addEventListener('focusin', contain)
    return () => {
      document.removeEventListener('focusin', contain)
      if (opener?.isConnected) opener.focus()
    }
  }, [open, manageFocus])
  if (!open) return null
  return (
    // A modal panel's backdrop takes the pointer, so the page behind cannot be used while it is
    // open and a click outside closes it; a non-modal panel leaves the page usable.
    <div className={`side-panel-backdrop${manageFocus ? ' side-panel-backdrop-modal' : ''}`} onClick={onClose}>
      <aside
        ref={panelRef}
        className="side-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (manageFocus && event.key === 'Tab') {
            const boundary = (event.target as HTMLElement).closest<HTMLElement>('[role="alertdialog"]') || event.currentTarget
            const controls = Array.from(boundary.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'))
              .filter(element => !element.closest('[hidden]') && element.getClientRects().length > 0)
            const first = controls[0], last = controls[controls.length - 1]
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
          }
          if (event.key === 'Escape') {
            event.stopPropagation()
            onClose()
            return
          }
          if (onSubmit && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            event.stopPropagation()
            onSubmit()
          }
        }}
      >
        <div className="side-panel-head">
          <h3>{title}</h3>
          <button className="secondary" onClick={onClose}>Close</button>
        </div>
        <div className="side-panel-body">
          {children}
        </div>
      </aside>
    </div>
  )
}

export function StructuredDataSummary({ data }: { data: Record<string, unknown> }) {
  const entries = summarizeRecord(data)
  if (entries.length === 0) return null
  return (
    <ul className="structured-summary">
      {entries.map((entry) => (
        <li key={entry}>{entry}</li>
      ))}
    </ul>
  )
}

export function RawJsonDetails({
  data,
  label = '[+] Raw JSON'
}: {
  data: unknown
  label?: string
}) {
  return (
    <details className="raw-json-details">
      <summary>{label}</summary>
      <pre>{JSON.stringify(data, null, 2)}</pre>
    </details>
  )
}
