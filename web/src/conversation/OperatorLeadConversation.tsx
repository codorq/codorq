import React, { useState } from 'react'
import { formatTs } from '../utils'
import { adminSectionHash } from '../admin/adminSections'
import { ConversationView } from './ConversationView'
import {
  describeCaptureStatus,
  selectOperatorLeadMessages,
  toConversationPageView,
  type ConversationApiPage,
  type ConversationPageView
} from './conversationStream'

// The workspace-wide operator ↔ lead transcript, kept separate from Operator Feed alerts and the
// Activity Log because those answer "what happened" while this answers "what did we say".
//
// Deliberately a thin composition: the stream, its holes and its empty states belong to
// ConversationView, which every conversation reader shares. What is specific here is the default
// audience: the operator and whoever held lead.

type LoadParams = { namespace?: string; workspaceId: string; agentId?: string; query?: string; before?: string }

type Props = {
  workspaceId: string
  namespace?: string
  /** Injected so the view can be exercised without a network. */
  load?: (params: LoadParams) => Promise<ConversationPageView>
  pollMs?: number
}

async function fetchConversation(params: LoadParams): Promise<ConversationPageView> {
  // Filtered before the page limit, so a stretch of worker prose cannot fill the newest page.
  const search = new URLSearchParams({ workspaceId: params.workspaceId, audience: 'operator-lead' })
  if (params.namespace) search.set('namespace', params.namespace)
  if (params.query) search.set('q', params.query)
  if (params.before !== undefined) search.set('before', params.before)
  const res = await fetch(`/api/conversation?${search.toString()}`)
  if (!res.ok) throw new Error(`Conversation request failed (${res.status})`)
  return toConversationPageView(await res.json() as ConversationApiPage)
}

export function OperatorLeadConversation(props: Props) {
  return <OperatorLeadReader key={JSON.stringify([props.namespace, props.workspaceId])} {...props} />
}

function OperatorLeadReader({ workspaceId, namespace, load = fetchConversation, pollMs }: Props) {
  const [page, setPage] = useState<ConversationPageView | undefined>(undefined)

  const status = page?.captureStatus

  return (
    <div className="operator-lead-conversation">
      <div className="operator-lead-capture-status">
        <span
          className={`badge conversation-capture-${status ? (status.paused || !status.configured ? 'off' : (status.lastCaptureAt ? 'recording' : 'idle')) : 'unknown'}`}
        >
          {describeCaptureStatus(status)}
        </span>
        {status?.lastCaptureAt && <span className="muted">Last captured {formatTs(status.lastCaptureAt)}</span>}
        {status?.paused && <a href={`#${adminSectionHash('runtime')}`}>Open Admin › Runtime Config</a>}
      </div>

      <ConversationView
        workspaceId={workspaceId}
        namespace={namespace}
        onPageChange={setPage}
        title="Operator ↔ Lead Conversation"
        load={load}
        pollMs={pollMs}
        selectMessages={selectOperatorLeadMessages}
      />
    </div>
  )
}
