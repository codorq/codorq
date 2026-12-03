import * as React from 'react'
import { useEffect, useState } from 'react'
import { DEFAULT_AGENT_NAMES, validateAgentNames, type AgentNamePoolConfig } from '../../../src/shared-agent-names.js'
import { fetchJson } from '../utils.js'
import { SettingInfo } from './SettingInfo.js'

const NAME_HELP = {
  title: 'Automatic agent names',
  purpose: 'Choose the ordered name pool for new automatically named agents in this installation. Each workspace reserves names across agent families, so two agents cannot share the same spoken suffix.',
  unit: 'ordered names, one per line',
  defaultValue: DEFAULT_AGENT_NAMES.join(', '),
  range: '1–128 unique names, each up to 32 characters. English letters and digits only, starting with a letter. Names are stored in lowercase; lead is reserved. Spaces, punctuation, hyphens and terminal controls are rejected to keep names compatible with pane titles and suffix matching.',
  applies: 'Saved to the installation configuration and read on the next new automatic registration. No restart is needed. Existing names, explicit labels and resumed agents keep their names; backend IDs and ownership do not change.'
}

export function AgentNamePoolSettings() {
  const [config, setConfig] = useState<AgentNamePoolConfig | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const load = async () => {
    setError('')
    try {
      const result = await fetchJson<{ config: { agentNamePool: AgentNamePoolConfig } }>('/api/admin/config')
      setConfig(result.config.agentNamePool)
      setDraft(result.config.agentNamePool.names.join('\n'))
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Agent names could not be loaded.')
    }
  }
  useEffect(() => { void load() }, [])

  let preview: string[] = []
  let validation = ''
  try { preview = validateAgentNames(draft.split(/\r?\n/)) } catch (error) {
    validation = error instanceof Error ? error.message : 'Invalid names.'
  }
  const save = async () => {
    if (validation || busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await fetchJson<{ config: { agentNamePool: AgentNamePoolConfig } }>('/api/admin/config', {
        method: 'POST', body: { agentNames: preview }
      })
      setConfig(result.config.agentNamePool)
      setDraft(result.config.agentNamePool.names.join('\n'))
      setMessage('Saved. New automatic agents use this pool; existing and resumed agents keep their names. No restart needed.')
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Agent names could not be saved.')
    } finally { setBusy(false) }
  }

  return <section className="agent-name-settings" aria-label="Automatic agent names">
    <div className="setting-with-info">
      <h4>Automatic agent names</h4>
      <SettingInfo help={NAME_HELP} />
    </div>
    <p className="muted">Applies to new automatic names across this installation. Existing names and resumed agents stay the same.</p>
    {config ? <>
      <label htmlFor="agent-name-pool">Names in allocation order (one per line)</label>
      <textarea id="agent-name-pool" rows={5} value={draft} disabled={busy}
        aria-describedby="agent-name-rules" aria-invalid={Boolean(validation)}
        onChange={event => { setDraft(event.target.value); setError(''); setMessage('') }} />
      <p id="agent-name-rules" className="muted">1–128 unique names. Start with an English letter, then letters or digits only; up to 32 characters. Lowercase is used. The name lead is reserved.</p>
      {validation ? <p role="alert" className="danger-text">{validation}</p> : <>
        <p>Preview: {preview.length} names, first available in this order.</p>
        <ol className="agent-name-preview" aria-label="Agent name preview" tabIndex={0}>
          {preview.map(name => <li key={name}><code>cx-workspace-{name}</code></li>)}
        </ol>
        <p className="muted">Example prefix shown. Names already reserved in a workspace are skipped across families. When the pool is full, numbers start at {Math.max(10, preview.length + 1)} and skip reserved numbers.</p>
      </>}
      <div className="button-row">
        <button type="button" disabled={busy || Boolean(validation)} onClick={() => void save()}>{busy ? 'Saving names…' : 'Save names'}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => {
          setDraft(DEFAULT_AGENT_NAMES.join('\n')); setError(''); setMessage('Default list restored in the editor. Save names to apply it.')
        }}>Reset name list</button>
      </div>
      <p className="muted">Saved for future registrations; no restart needed. Source: {config.source}. Configuration: <code>{config.path}</code>.</p>
      {config.error && <p role="alert" className="danger-text">{config.error}</p>}
    </> : error ? <button type="button" className="secondary" onClick={() => void load()}>Retry agent names</button> : <p role="status">Loading agent names…</p>}
    {error && <p role="alert" className="danger-text">{error}</p>}
    {message && <p role="status">{message}</p>}
  </section>
}
