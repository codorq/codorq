import * as React from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { conversationContentParts } from '../../../src/core/conversation-image-references.js'
import type { ConversationAttachmentView } from '../../../src/core/conversation-attachments.js'
import { SafeMarkdown } from '../shared/SafeMarkdown'
import { conversationAttachmentText, CLIPBOARD_IMAGE_LABEL } from './attachmentText'

function ConversationImage({ attachment, ordinal }: { attachment?: ConversationAttachmentView; ordinal: number }) {
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const url = attachment?.status === 'available' && attachment.url?.startsWith('/api/conversation/attachments/') ? attachment.url : undefined
  useEffect(() => { setFailed(false); setOpen(false) }, [url])
  useEffect(() => {
    if (!open) return
    const portal = document.createElement('div')
    document.body.append(portal)
    const siblings = Array.from(document.body.children).filter(node => node !== portal && node instanceof HTMLElement) as HTMLElement[]
    const previous = siblings.map(node => ({ node, inert: node.inert }))
    previous.forEach(({ node }) => { node.inert = true })
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    setHost(portal)
    return () => {
      previous.forEach(({ node, inert }) => { node.inert = inert })
      document.body.style.overflow = overflow
      portal.remove()
      setHost(null)
      if (trigger.current?.isConnected) trigger.current.focus()
    }
  }, [open])
  useEffect(() => { if (host) closeButton.current?.focus() }, [host])
  if (!url || failed) return <p className="muted conversation-image-unavailable">{CLIPBOARD_IMAGE_LABEL}</p>
  const label = `Image ${ordinal + 1}`
  return <>
    <button ref={trigger} type="button" className="conversation-image-thumbnail" aria-label={`Preview ${label.toLowerCase()}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <img src={url} alt={`${label} from conversation`} loading="lazy" onError={() => { setFailed(true); setOpen(false) }} />
      <span>{label} · Preview</span>
    </button>
    {open && host && createPortal(<div className="modal-backdrop conversation-image-backdrop" onClick={() => setOpen(false)}>
      <div className="modal-panel conversation-image-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); setOpen(false) }
        if (event.key === 'Tab') { event.preventDefault(); closeButton.current?.focus() }
      }}>
        <div className="section-head-inline"><h3 id={titleId}>{label}</h3><button ref={closeButton} className="secondary" type="button" onClick={() => setOpen(false)}>Close</button></div>
        <img className="conversation-image-preview" src={url} alt={`${label} from conversation, enlarged`} onError={() => { setFailed(true); setOpen(false) }} />
      </div>
    </div>, host)}
  </>
}

export function ConversationMessageBody({ content, attachments }: { content: string; attachments?: ConversationAttachmentView[] }) {
  return <div className="conversation-message-body">{conversationContentParts(content).map((part, index) => part.kind === 'text'
    ? <SafeMarkdown key={`text-${index}`} className="conversation-message-text" text={conversationAttachmentText(part.text)} />
    : <ConversationImage key={`image-${part.ordinal}`} ordinal={part.ordinal} attachment={attachments?.find(attachment => attachment.ordinal === part.ordinal)} />)}</div>
}
