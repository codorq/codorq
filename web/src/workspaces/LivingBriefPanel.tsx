import React, { useEffect, useRef } from 'react'

export const LIVING_BRIEF_PLACEHOLDER = '## Context\nWhat this summary task is about and why.\n\n## Plan\nCurrent approach and workstream breakdown.\n\n## Progress\nWhat has been completed, what is in flight.\n\n## Decisions\nKey choices made and their rationale.\n\n## Risks & Blockers\nKnown risks, open questions, blocked items.'

/**
 * Living Brief section of the Memory view. The editor replaces the Edit Brief trigger while open,
 * so closing it without saving (Cancel or Escape) must put keyboard focus back on the trigger
 * once React has rendered it again; otherwise focus falls to BODY (finding fcc49d97).
 */
export function LivingBriefPanel({
  sourceTitle,
  brief,
  editing,
  draft,
  onEdit,
  onDraftChange,
  onSave,
  onCancel
}: {
  sourceTitle: string
  brief: string | null | undefined
  editing: boolean
  draft: string
  onEdit: () => void
  onDraftChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  useEffect(() => {
    if (editing || !restoreFocus.current) return
    restoreFocus.current = false
    triggerRef.current?.focus()
  }, [editing])
  const close = () => {
    restoreFocus.current = true
    onCancel()
  }
  // Escape closes from anywhere in the editing region: the textarea, Save or Cancel (finding 0a3aa0e1).
  const closeOnEscape = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    close()
  }
  return (
    <section className="event workspace-brief-panel" onKeyDown={editing ? closeOnEscape : undefined}>
      <div className="section-head-inline">
        <div>
          <h3>Living Brief</h3>
          <p className="muted">Summary task <strong>{sourceTitle}</strong></p>
        </div>
        <div className="button-row compact-actions">
          {!editing ? (
            <button ref={triggerRef} className="secondary" onClick={onEdit}>Edit Brief</button>
          ) : (
            <>
              <button onClick={onSave}>Save</button>
              <button className="secondary" onClick={close}>Cancel</button>
            </>
          )}
        </div>
      </div>
      {editing ? (
        <textarea
          className="textarea-tall"
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder={LIVING_BRIEF_PLACEHOLDER}
        />
      ) : brief ? (
        <pre style={{ whiteSpace: 'pre-wrap' }}>{brief}</pre>
      ) : (
        <p className="muted">No living brief written yet. Click Edit Brief to start.</p>
      )}
    </section>
  )
}
