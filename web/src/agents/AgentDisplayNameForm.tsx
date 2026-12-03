import React, { useEffect, useId, useState } from 'react'
import type { NamespaceAgentEntry } from '../types'
import { useToast } from '../useToast'

export function AgentDisplayNameForm({ agent, location, onAgentUpdated }: {
  agent: NamespaceAgentEntry
  location: 'roster' | 'details'
  onAgentUpdated?: (agent: NamespaceAgentEntry) => void
}) {
  const inputId = useId()
  const { addToast } = useToast()
  const displayName = agent.displayName ?? ''
  const [draft, setDraft] = useState(displayName)
  const [savedName, setSavedName] = useState(displayName)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setDraft(displayName)
    setSavedName(displayName)
    setError('')
  }, [displayName])

  const name = draft.trim()
  const canSave = !saving && Boolean(name) && name !== savedName
  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSave) return
    setSaving(true)
    setError('')
    try {
      const response = await fetch('/api/workspaces/agents/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id, displayName: name })
      })
      const result = await response.json().catch(() => null) as {
        ok?: boolean
        error?: string
        agent?: Partial<NamespaceAgentEntry>
      } | null
      if (!response.ok) throw new Error(result?.error || `HTTP ${response.status}`)
      const updated = result?.agent
      if (!result?.ok || updated?.id !== agent.id || updated.displayName !== name) {
        throw new Error('The server did not confirm the requested display name.')
      }
      setSavedName(name)
      setDraft(name)
      onAgentUpdated?.({
        ...agent,
        displayName: name,
        logicalName: updated.logicalName ?? agent.logicalName,
        operatorLabel: name,
        operatorCallsign: name,
        metadata: updated.metadata ?? agent.metadata
      })
      addToast(`Display name updated: ${name}`, 'success')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }

  const context = location === 'roster' ? 'roster' : 'agent details'
  return (
    <form className={`agent-display-form agent-display-form-${location}`} onSubmit={save} onClick={event => event.stopPropagation()}>
      {location === 'details' && <label htmlFor={inputId}>Display name</label>}
      <div className="agent-display-controls">
        <input
          id={inputId}
          className="agent-display-input"
          value={draft}
          onChange={event => {
            setDraft(event.target.value)
            setError('')
          }}
          disabled={saving}
          aria-label={`Display name for ${agent.id} in ${context}`}
          aria-describedby={`${inputId}-rules${error ? ` ${inputId}-error` : ''}`}
        />
        <button type="submit" className="btn-secondary" disabled={!canSave} aria-label={`Save display name for ${agent.id} in ${context}`}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
      <p className="muted agent-display-rules" id={`${inputId}-rules`}>
        Use letters, digits and hyphens. Start and end with a letter or digit.
      </p>
      {error && <p className="agent-display-error" id={`${inputId}-error`} role="alert">{error}</p>}
    </form>
  )
}
