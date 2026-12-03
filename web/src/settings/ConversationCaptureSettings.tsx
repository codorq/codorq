import * as React from 'react'
import { useEffect, useState } from 'react'
import type { ConversationCaptureSetting } from '../../../src/core/conversation-capture-setting.js'
import { fetchJson } from '../utils.js'
import { SettingInfo } from './SettingInfo.js'

const CAPTURE_HELP = {
  title: 'Conversation capture',
  purpose: 'Stores operator and agent prose from each agent transcript for the Operator ↔ Lead Conversation view. Capture runs locally after each agent response and never calls a language model, so it uses no model tokens. It costs local CPU, transcript reads, database writes and disk space for stored messages and attachments. Tokens are only spent if stored conversation text is later put into an agent context; Codorq does not do that on its own.',
  unit: 'on or off',
  defaultValue: 'On',
  range: 'One switch for every agent in every workspace that uses this Codorq data directory. The runtime and the agents must share the same CODORQ_DIR.',
  disable: 'Turning it off stops new capture from the next response. Stored history is kept and stays readable; normal retention still applies.',
  applies: 'Applies from the next agent response; no restart is needed. Turning it back on continues each transcript from where it was last read, so conversation from while it was off may still appear, subject to retention.'
}

type CaptureConfig = ConversationCaptureSetting & { applyMode?: string }

export function ConversationCaptureSettings() {
  const [config, setConfig] = useState<CaptureConfig | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const load = async () => {
    setError('')
    try {
      const result = await fetchJson<{ config: { conversationCapture: CaptureConfig } }>('/api/admin/config')
      setConfig(result.config.conversationCapture)
    } catch (error) {
      setError(error instanceof Error ? error.message : 'The conversation capture setting could not be loaded.')
    }
  }
  useEffect(() => { void load() }, [])

  const save = async (enabled: boolean) => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await fetchJson<{ config: { conversationCapture: CaptureConfig } }>('/api/admin/config', {
        method: 'POST', headers: { 'x-codorq-operator': 'true' }, body: { conversationCaptureEnabled: enabled }
      })
      setConfig(result.config.conversationCapture)
      setMessage(enabled
        ? 'Saved. Capture is on for all agents in all workspaces from the next response.'
        : 'Saved. Capture is off for all agents in all workspaces from the next response. Stored history is kept.')
    } catch (error) {
      setError(error instanceof Error ? error.message : 'The conversation capture setting could not be saved.')
    } finally { setBusy(false) }
  }

  return <section className="conversation-capture-settings" aria-label="Conversation capture">
    <div className="setting-with-info">
      <h4>Conversation capture</h4>
      <SettingInfo help={CAPTURE_HELP} />
    </div>
    {config ? <>
      <label>
        <input type="checkbox" checked={config.enabled} disabled={busy}
          onChange={event => void save(event.target.checked)} />
        {' '}Conversation capture (all agents, all workspaces)
      </label>
      <p className="muted">Local work only; no model tokens. Applies from the next response; stored history is kept when off. Source: {config.source}. Configuration: <code>{config.path}</code>.</p>
      {config.error && <p role="alert" className="danger-text">{config.error}</p>}
    </> : error ? <button type="button" className="secondary" onClick={() => void load()}>Retry conversation capture setting</button> : <p role="status">Loading conversation capture setting…</p>}
    {error && <p role="alert" className="danger-text">{error}</p>}
    {message && <p role="status">{message}</p>}
  </section>
}
