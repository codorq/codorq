import React, { useRef, useState } from 'react'
import { DEFAULT_LAUNCH_ROLE, LAUNCH_FAMILIES, SELECTABLE_LAUNCH_ROLES, type LaunchFamily, type LaunchRole } from '../launch/wizard-state.js'

export type AddAgentDraft = { family: LaunchFamily; model: string; role: LaunchRole; displayName: string }

export type AddAgentSuccess = {
  ok: true
  agentId: string
  displayName: string
  sessionName: string
  windowIndex: number
  paneId: string
  createdSession: boolean
  degraded: 'tmux-only' | null
  warnings: string[]
}

export type AddAgentFailure = {
  ok: false
  kind: string
  message: string
  registrationWithdrawn?: boolean
  paneId?: string
}

export type AddAgentResult = AddAgentSuccess | AddAgentFailure

export function emptyAddAgentDraft(): AddAgentDraft {
  return { family: 'codex', model: '', role: DEFAULT_LAUNCH_ROLE, displayName: '' }
}

export async function addAgentToWorkspace(
  workspaceId: string,
  draft: AddAgentDraft,
  fetchImpl: typeof fetch = fetch
): Promise<AddAgentResult> {
  let response: Response
  try {
    response = await fetchImpl('/api/workspace-launch/add-agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId,
        family: draft.family,
        model: draft.model.trim() || undefined,
        role: draft.role,
        displayName: draft.displayName.trim()
      })
    })
  } catch (err) {
    return { ok: false, kind: 'network', message: err instanceof Error ? err.message : String(err) }
  }
  let body: any = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (response.ok && body?.ok) {
    return {
      ok: true,
      agentId: String(body.agentId),
      displayName: String(body.displayName),
      sessionName: String(body.sessionName),
      windowIndex: Number(body.windowIndex),
      paneId: String(body.paneId),
      createdSession: body.createdSession === true,
      degraded: body.degraded === 'tmux-only' ? 'tmux-only' : null,
      warnings: Array.isArray(body.warnings) ? body.warnings.map(String) : []
    }
  }
  return {
    ok: false,
    kind: typeof body?.kind === 'string' ? body.kind : 'unknown',
    message: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`,
    registrationWithdrawn: body?.registrationWithdrawn === true || undefined,
    paneId: typeof body?.paneId === 'string' ? body.paneId : undefined
  }
}

export function AddAgent({ workspaceId, onShowControl }: { workspaceId: string; onShowControl?: () => void }) {
  const [draft, setDraft] = useState<AddAgentDraft>(emptyAddAgentDraft)
  const [nameError, setNameError] = useState('')
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<AddAgentResult | null>(null)
  const inFlight = useRef(false)
  const nameRef = useRef<HTMLInputElement>(null)
  const id = `add-agent-${workspaceId}`

  const submit = async () => {
    if (inFlight.current) return
    if (!draft.displayName.trim()) {
      setNameError('Display name is required.')
      nameRef.current?.focus()
      return
    }
    setNameError('')
    inFlight.current = true
    setPending(true)
    setResult(null)
    try {
      const outcome = await addAgentToWorkspace(workspaceId, draft)
      setResult(outcome)
      if (outcome.ok) setDraft(current => ({ ...current, displayName: '' }))
      else if (outcome.kind === 'display_name_in_use') nameRef.current?.focus()
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  const update = (patch: Partial<AddAgentDraft>) => setDraft(current => ({ ...current, ...patch }))

  return <section className="add-agent" aria-labelledby={`${id}-title`}>
    <h4 id={`${id}-title`}>Add agent</h4>
    <p className="muted">Starts one agent in a new terminal window of this workspace. Existing agents and terminals are not changed.</p>
    <form className="form-grid" onSubmit={event => { event.preventDefault(); void submit() }} aria-busy={pending} noValidate>
      <label htmlFor={`${id}-family`}>Family
        <select id={`${id}-family`} value={draft.family} disabled={pending} onChange={event => update({ family: event.target.value as LaunchFamily })}>
          {LAUNCH_FAMILIES.map(family => <option key={family} value={family}>{family}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-role`}>Role
        <select id={`${id}-role`} value={draft.role} disabled={pending} onChange={event => update({ role: event.target.value as LaunchRole })}>
          {SELECTABLE_LAUNCH_ROLES.map(role => <option key={role} value={role}>{role}</option>)}
        </select>
      </label>
      <label htmlFor={`${id}-model`}>Model <span className="muted">(optional)</span>
        <input id={`${id}-model`} value={draft.model} disabled={pending} placeholder="Family default" onChange={event => update({ model: event.target.value })} />
      </label>
      <label htmlFor={`${id}-name`}>Display name
        <input id={`${id}-name`} ref={nameRef} value={draft.displayName} disabled={pending} required
          aria-invalid={nameError ? true : undefined} aria-describedby={nameError ? `${id}-name-error` : undefined}
          onChange={event => update({ displayName: event.target.value })} />
      </label>
      {nameError && <p id={`${id}-name-error`} role="alert" className="danger-text">{nameError}</p>}
      <button type="submit" disabled={pending}>{pending ? 'Launching…' : 'Launch agent in new terminal'}</button>
    </form>
    {result?.ok === true && <div role="status">
      <p>{result.displayName} started in tmux session {result.sessionName}, window {result.windowIndex} (pane {result.paneId}). It joins the roster once its session connects.</p>
      {result.warnings.map(warning => <p key={warning} className="muted">{warning}</p>)}
      {onShowControl && <button type="button" className="secondary" onClick={onShowControl}>Manage agents in Control</button>}
    </div>}
    {result?.ok === false && <p role="alert" className="danger-text">
      {result.message}
      {result.kind === 'launch_failed' && (result.registrationWithdrawn ? ' Nothing was registered; you can retry.' : ' The registration could not be withdrawn; check the roster before retrying.')}
    </p>}
  </section>
}
