// React is imported explicitly for the node:test mounts; see ReleaseRail.tsx.
import * as React from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import type { SettingHelp } from './timingHelp'

const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]'

/**
 * An info button next to a setting that opens a dialog explaining it (task 1fc39d92). Focus moves
 * into the dialog, Tab stays inside it, and Escape, Close or a click outside return focus to the
 * button that opened it.
 */
export function SettingInfo({ help }: { help: SettingHelp }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  const close = () => {
    setOpen(false)
    buttonRef.current?.focus()
  }

  useEffect(() => {
    if (open) dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus()
  }, [open])

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="setting-info-button"
        aria-label={`About ${help.title}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span aria-hidden="true">i</span>
      </button>
      {open ? (
        <div className="modal-backdrop" onClick={close}>
          <div
            ref={dialogRef}
            className="modal-panel setting-info-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation()
                close()
                return
              }
              if (event.key !== 'Tab') return
              const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE))
              const first = controls[0]
              const last = controls[controls.length - 1]
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault()
                last?.focus()
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault()
                first?.focus()
              }
            }}
          >
            <div className="section-head-inline">
              <h3 id={titleId}>{help.title}</h3>
              <button type="button" className="secondary" onClick={close}>Close</button>
            </div>
            <p>{help.purpose}</p>
            <dl className="setting-info-facts">
              <dt>Unit</dt>
              <dd>{help.unit}</dd>
              <dt>Default</dt>
              <dd>{String(help.defaultValue)}</dd>
              <dt>Allowed values</dt>
              <dd>{help.range}</dd>
              {help.shorter ? (
                <>
                  <dt>Shorter or lower</dt>
                  <dd>{help.shorter}</dd>
                </>
              ) : null}
              {help.longer ? (
                <>
                  <dt>Longer or higher</dt>
                  <dd>{help.longer}</dd>
                </>
              ) : null}
              {help.disable ? (
                <>
                  <dt>Turning it off</dt>
                  <dd>{help.disable}</dd>
                </>
              ) : null}
              <dt>When it applies</dt>
              <dd>{help.applies}</dd>
            </dl>
          </div>
        </div>
      ) : null}
    </>
  )
}
