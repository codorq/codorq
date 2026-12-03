import * as React from 'react'
import { useState } from 'react'
import { formatTs } from '../utils'
import { describeHistoryBreak, HISTORY_BREAK_COPY, type HistoryBreakView } from './conversationStream'

export function noticeFingerprint(notice: HistoryBreakView): string {
  return JSON.stringify([notice.cause, notice.id, notice.occurredAt, notice.latestOccurredAt, notice.withheldCount])
}

/** Browser-profile preference only; it grants no access to withheld content. */
export function HistoryNotice({ notice, scope }: { notice: HistoryBreakView; scope?: string }) {
  const fingerprint = noticeFingerprint(notice)
  const key = scope ? `codorq:conversation-notices:v1:${scope}` : undefined
  const [acknowledged, setAcknowledged] = useState(() => {
    try {
      const stored: unknown = key ? JSON.parse(window.localStorage.getItem(key) || '[]') : []
      return Array.isArray(stored) && stored.includes(fingerprint)
    } catch { return false }
  })
  const [error, setError] = useState('')
  const change = (ack: boolean) => {
    if (!key) return
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(key) || '[]')
      const notices = Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string') : []
      window.localStorage.setItem(key, JSON.stringify(ack ? [...new Set([...notices, fingerprint])] : notices.filter((value) => value !== fingerprint)))
      setAcknowledged(ack)
      setError('')
    } catch { setError('Could not save this preference. The notice remains available.') }
  }
  const details = <>
    <strong>{HISTORY_BREAK_COPY[notice.cause].label}</strong>
    <span className="muted">{formatTs(notice.occurredAt)}{notice.latestOccurredAt && notice.latestOccurredAt !== notice.occurredAt ? ` – ${formatTs(notice.latestOccurredAt)}` : ''}</span>
    <p>{describeHistoryBreak(notice)}</p>
    {key && notice.cause === 'withheld-legacy' && <button type="button" className="secondary" onClick={() => change(!acknowledged)}>{acknowledged ? 'Show notice again' : 'Acknowledge notice'}</button>}
    {error && <p role="alert">{error}</p>}
  </>
  return <div className={`conversation-break conversation-break-${notice.cause}${acknowledged ? ' conversation-break-acknowledged' : ''}`} role="note">
    {acknowledged ? <details><summary>History gap · acknowledged</summary>{details}</details> : details}
  </div>
}
