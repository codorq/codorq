import * as React from 'react'
import { useRef, useState } from 'react'
import { formatTs } from '../utils'
import { RetireAgentAction } from './RetireAgentAction'
import { formatRelativeAge, type AttentionSignal } from './types'
import {
  AGENT_ISSUE_IMPACT,
  AGENT_ISSUE_TITLES,
  agentHealthLabel,
  serviceHealthLabel,
  type RuntimeHealth
} from './runtimeHealth'

const DETAIL_ID = 'cockpit-runtime-detail'
export const RUNTIME_HEALTH_MANUAL_HREF = '/docs/user/USER_MANUAL.html#cockpit-runtime-health'

type Props = {
  // 'page' renders the details as the Cockpit Health view, without the header toggles or close controls.
  presentation?: 'popover' | 'page'
  namespace?: string
  health: RuntimeHealth
  scopeLabel: string
  nowMs: number
  checking: boolean
  onRecheck: () => void
  onRetirementRefresh?: () => void
  onInspectAgent: (signal: AttentionSignal) => void
  taskTitle: (taskId: string) => string | undefined
}

const serviceClass = (state: RuntimeHealth['service']['state']) =>
  state === 'connected' ? 'cockpit-runtime-live' : (state === 'checking' || state === 'unknown') ? 'cockpit-runtime-unknown' : 'cockpit-runtime-degraded'
const agentClass = (state: RuntimeHealth['agents']['state']) =>
  state === 'ok' ? 'cockpit-runtime-live' : state === 'unknown' ? 'cockpit-runtime-unknown' : 'cockpit-runtime-degraded'

const age = (iso: string | undefined, nowMs: number) => {
  const ms = iso ? nowMs - Date.parse(iso) : Number.NaN
  return Number.isFinite(ms) ? `${formatRelativeAge(Math.max(0, ms))} ago` : 'unknown'
}

export function RuntimeHealthStatus({ presentation = 'popover', namespace, health, scopeLabel, nowMs, checking, onRecheck, onRetirementRefresh, onInspectAgent, taskTitle }: Props) {
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLButtonElement | null>(null)
  const toggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    opener.current = event.currentTarget
    setOpen((current) => !current)
  }
  const close = () => {
    setOpen(false)
    opener.current?.focus()
  }
  const { service, agents } = health

  return (
    <>
      {presentation === 'popover' && <div className="cockpit-header-status">
        <button type="button" className="cockpit-runtime-toggle" aria-expanded={open} aria-controls={DETAIL_ID} onClick={toggle}>
          <span className="muted">Runtime:</span> <span className={serviceClass(service.state)}>{serviceHealthLabel(service.state)}</span>
        </button>
        <button type="button" className="cockpit-runtime-toggle" aria-expanded={open} aria-controls={DETAIL_ID} onClick={toggle}>
          <span className="muted">Agents:</span> <span className={agentClass(agents.state)}>{agentHealthLabel(agents)}</span>
        </button>
      </div>}
      {presentation === 'page' || open ? (
        <section
          id={DETAIL_ID}
          className="cockpit-runtime-detail"
          aria-label="Runtime and agent health"
          onKeyDown={(event) => { if (presentation === 'popover' && event.key === 'Escape') { event.stopPropagation(); close() } }}
        >
          <div className="cockpit-runtime-detail-heading">
            <h2>Runtime and agent health</h2>
            {presentation === 'popover' && <button type="button" className="secondary cockpit-runtime-detail-close" aria-label="Close runtime and agent health" onClick={close}>×</button>}
          </div>
          <div className="cockpit-runtime-detail-part">
            <h3>Runtime service: {serviceHealthLabel(service.state)}</h3>
            <p className="muted">
              Whether the Codorq runtime answers this page. Scope: {scopeLabel}.{' '}
              Last answer: {service.lastAnswerAt ? `${formatTs(service.lastAnswerAt)} (${age(service.lastAnswerAt, nowMs)})` : 'none yet'}.
            </p>
            {service.state === 'unreachable' ? (
              <p role="alert">The runtime did not answer: {service.error}. Check that the Codorq runtime process is running, then recheck.</p>
            ) : null}
            {service.state === 'stale' ? (
              <p role="status">The last answer is older than three refresh intervals. Recheck; if it stays old, the runtime may be overloaded or stopped.</p>
            ) : null}
            {service.state === 'unknown' ? <p role="status">The probe timestamp is missing, invalid or ahead of this clock. Current freshness is unknown; recheck.</p> : null}
            <button type="button" onClick={onRecheck} disabled={checking}>{checking ? 'Checking…' : 'Recheck now'}</button>
            <p className="muted">Recheck now refreshes runtime and agent health in this scope. It does not recover or retire agents.</p>
          </div>
          <div className="cockpit-runtime-detail-part">
            <h3>Agents: {agentHealthLabel(agents)}</h3>
            {agents.state === 'unknown' ? (
              <p className="muted">Current agent health is unknown until a fresh, timestamped runtime answer is available.</p>
            ) : agents.state === 'ok' ? (
              <p className="muted">No agent in this scope has lost its connection, missed its heartbeat or been paused by its provider.</p>
            ) : (
              <ul className="cockpit-runtime-issues">
                {agents.issues.map(({ signal, kind }) => {
                  const retained = kind === 'provider_capacity' && signal.capacity?.subjectPresent === false
                  const canInspect = signal.subject.kind === 'agent' && (kind !== 'provider_capacity' || signal.capacity?.subjectPresent === true)
                  const title = signal.taskId ? taskTitle(signal.taskId) : undefined
                  return (
                    <li key={signal.id}>
                      <strong>{signal.subject.label}</strong>
                      <span className="muted"> · {signal.workspaceTitle || signal.workspaceId} · {retained ? 'Retained capacity pause' : signal.agentEndState === 'unknown' ? 'End reason unknown' : AGENT_ISSUE_TITLES[kind]} · since {age(signal.detectedAt, nowMs)}</span>
                      <p>{signal.reason}{title ? ` Working on: ${title}.` : ''}</p>
                      <p className="muted">{retained ? 'The capacity record remains unresolved, but no active agent is present to inspect. It is not a current live-agent failure.' : signal.agentEndState === 'unknown' ? 'No exit reason was recorded. The lead checks outstanding work before recovery or closing this record.' : AGENT_ISSUE_IMPACT[kind]}</p>
                      {kind === 'provider_capacity' && signal.capacity ? <p className="muted">
                        {signal.capacity.clearRequired ? 'Explicit clearance required.' : signal.capacity.nextRetryAt ? `Next retry: ${formatTs(signal.capacity.nextRetryAt)}.` : 'Retry time is not known; recheck for an update.'}
                        {retained && ' Clear is unavailable here without an active agent; the lead can inspect the retained family pause when an agent is available.'}
                      </p> : null}
                      {canInspect ? (
                        <button type="button" className="secondary" onClick={() => onInspectAgent(signal)}>Inspect {signal.subject.label}</button>
                      ) : null}
                      {namespace && canInspect && kind !== 'provider_capacity' ? (
                        <RetireAgentAction key={`${namespace}:${signal.workspaceId}:${signal.subject.id}`} namespace={namespace} signal={signal} onRefresh={onRetirementRefresh || onRecheck} />
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
          <p className="muted cockpit-runtime-detail-note">
            Operator decisions and clarifications are in Needs you; lead/runtime blockers are in Lead is handling. Task urgency does not make the runtime unhealthy.{' '}
            <a href={RUNTIME_HEALTH_MANUAL_HREF} target="_blank" rel="noopener noreferrer">What these states mean (opens in new tab)</a>
          </p>
          {presentation === 'popover' && <div className="cockpit-runtime-detail-footer">
            <button type="button" className="secondary" onClick={close}>Close</button>
          </div>}
        </section>
      ) : null}
    </>
  )
}
