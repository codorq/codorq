import { useState } from 'react'
import type { InboxItem } from './operator-inbox'
import { fetchJson } from '../utils'
import type { Approval } from './types'

/** Bounded Cockpit rows retain the workspace Overview's direct operator decision actions. */
export function OperatorDecisionActions({ item, onOpen, onResolved }: { item: InboxItem; onOpen: () => void; onResolved: (approval: Approval) => void }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const resolve = async (status: 'approved' | 'denied') => {
    if (!item.approval || busy) return
    setBusy(true)
    setMessage('')
    setFailed(false)
    try {
      const { approval } = await fetchJson<{ approval: Approval }>('/api/operator-actions/resolve', { method: 'POST', body: { approvalId: item.approval.id, status } })
      setMessage(`Approval ${status}.`)
      onResolved(approval)
    } catch (error) {
      setFailed(true)
      setMessage(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }
  return <span className="operator-inbox-item-actions">
    {item.approval ? <>
      <button className="feed-btn-approve" disabled={busy} onClick={() => void resolve('approved')}>Approve</button>
      <button className="feed-btn-deny" disabled={busy} onClick={() => void resolve('denied')}>Deny</button>
    </> : <button className="secondary cockpit-band-row-action" data-route-focus-key={`cockpit-action:${item.key}`} onClick={onOpen}>Open action</button>}
    {message && <span role={failed ? 'alert' : 'status'}>{message}</span>}
  </span>
}
