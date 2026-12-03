import * as React from 'react'
import { formatTs } from '../utils.js'
import { projectReleaseReport } from './release-report-model.js'

export type ReleaseReportModel = ReturnType<typeof projectReleaseReport>
export type ReleaseReportProps = {
  model?: ReleaseReportModel
  state: 'ready' | 'loading' | 'error' | 'stale'
  error?: string
  asOf?: string
  scopeLabel: string
  hideNotices?: boolean
  full?: boolean
  onRetry: () => void
  agentLabel?: (id: string) => string | undefined
  taskLink: (taskId: string) => { href: string; onClick: () => void }
  fullLink?: { href: string; onClick: () => void }
}
const follow = (event: React.MouseEvent<HTMLAnchorElement>, action: () => void) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  event.preventDefault()
  action()
}

export function ReleaseReport({ model, state, error, asOf, scopeLabel, full = false, onRetry, agentLabel, taskLink, fullLink, hideNotices = false }: ReleaseReportProps) {
  if (!model || state === 'loading' || state === 'error') return <section className="release-status-report" aria-label="Release status report">
    <h3>Release status</h3>
    <p role={state === 'error' ? 'alert' : 'status'}>{state === 'error' ? `Release report unavailable${error ? `: ${error}` : ''}.` : 'Loading release status…'} {state === 'error' && <button type="button" onClick={onRetry}>Retry</button>}</p>
  </section>
  return <section className={`release-status-report ${full ? 'release-status-report-full' : ''}`} aria-label="Release status report">
    <header className="release-report-header"><h3>Release status</h3>{!full && fullLink && <a href={fullLink.href} onClick={event => follow(event, fullLink.onClick)}>Full report in Metrics</a>}</header>
    <p className="muted release-report-scope">{scopeLabel} · {model.total} executable leaves · {model.containers} summaries / containers · refreshed {asOf ? formatTs(asOf) : 'time unavailable'}</p>
    {!hideNotices && <ReleaseReportNotices model={model} state={state} error={error} onRetry={onRetry} full={full} />}
    <p className="release-report-delivery">{model.tested} tested, awaiting delivery: {model.deliveryEvidence.integrated.length} integrated, awaiting remaining gates · {model.deliveryEvidence.integrationUnverified.length} integration unverified</p>
    <p className="muted release-report-evidence">Recorded evidence: {model.deliveryEvidence.recordedMainInclusions} main inclusions · {model.completeDeliveryReceipts} complete delivery receipts · {model.deploymentReceipts} deployments.</p>
    <p className="muted release-report-evidence">{model.done} recorded complete ({model.deliveryEvidence.localCompleted.length} local/non-repository) · {model.deliveryEvidence.historicalUnverified.length} historical completion records without complete delivery proof. Current main and live version need fresh verification; task status and historical receipts do not establish either.</p>
    {[{ label: 'Integrated, awaiting remaining gates', rows: model.deliveryEvidence.integrated },
      { label: 'Integration unverified', rows: model.deliveryEvidence.integrationUnverified },
      { label: 'Historical completion, delivery unverified', rows: model.deliveryEvidence.historicalUnverified }].filter(group => group.rows.length).map(group => <details className="release-report-delivery-detail" key={group.label}>
        <summary>{group.label} ({group.rows.length})</summary>
        <p className="muted">{group.label === 'Integration unverified' ? 'No matching candidate-bound integration evidence is recorded. This does not prove the source is absent from main.' : 'Integration evidence is historical; remaining delivery proof and closure are separate.'}</p>
        <ul>{group.rows.slice(0, full ? undefined : 1).map(row => {
          const link = taskLink(row.task.id)
          return <li key={row.task.id}><a href={link.href} onClick={event => follow(event, link.onClick)}>{row.task.title}</a><span className="muted">{row.integration ? `Recorded ${row.integration.targetRef} at ${row.integration.targetCommit} (${row.integration.source === 'source_integration' ? 'source integration receipt' : 'delivery integration receipt'}${row.integration.reportedBy ? `, reported by ${row.integration.reportedBy}` : ''}). ` : ''}Remaining: {row.remaining.join(', ') || 'complete delivery proof verification'}.</span></li>
        })}</ul>
        {!full && group.rows.length > 1 && <p className="muted">1 of {group.rows.length} shown; open the full report for all tasks.</p>}
      </details>)}
    {model.deliveryEvidence.retainedSources.length > 0 && <details className="release-report-delivery-detail">
      <summary>Retained task sources ({model.deliveryEvidence.retainedSources.length})</summary>
      <p className="muted">These source copies remain present. Delivery completion does not remove their cleanup follow-up or prove installation.</p>
      <ul>{model.deliveryEvidence.retainedSources.slice(0, full ? undefined : 1).map(row => {
        const link = taskLink(row.task.id)
        return <li key={row.task.id}>
          <a href={link.href} onClick={event => follow(event, link.onClick)}>{row.task.title}</a>
          <span className="muted">Source: {row.worktreePath || 'path missing'}. Reason: {row.reason || 'missing'}. Owner: {row.ownerAgentId
            ? <span title={row.ownerAgentId}>{agentLabel?.(row.ownerAgentId) || row.ownerAgentId}</span>
            : 'missing'}. Next cleanup action/trigger: {row.nextAction || 'missing'}.</span>
          {row.shared && <span className="muted">Accepted source commit <code>{row.shared.acceptedSourceCommit}</code>. Recorded shared HEAD <code>{row.shared.observedHead}</code> and tree <code>{row.shared.observedTree}</code> as of {row.shared.observedAt}.</span>}
        </li>
      })}</ul>
      {!full && model.deliveryEvidence.retainedSources.length > 1 && <p className="muted">1 of {model.deliveryEvidence.retainedSources.length} shown; open the full report for all retained sources.</p>}
    </details>}
    <div className="release-report-lanes">
      {model.lanes.map(lane => {
        const rows = lane.rows.slice(0, full ? undefined : 1)
        const list = <ul>{rows.map(row => {
          const link = taskLink(row.task.id)
          return <li key={row.task.id}><a href={link.href} onClick={event => follow(event, link.onClick)}>{row.task.title}</a><span className="muted">{row.agent} · {row.next}</span></li>
        })}</ul>
        return full && lane.rows.length ? <details key={lane.label}><summary>{lane.label} ({lane.rows.length})</summary>{list}</details>
          : <div key={lane.label} className={`release-report-lane${!lane.rows.length ? ' release-report-lane-empty' : ''}`}><h4>{lane.label} <span>({lane.rows.length})</span></h4>{lane.rows.length > 0 && list}{!full && lane.rows.length > 1 && <span className="muted">1 of {lane.rows.length} shown</span>}</div>
      })}
    </div>

  </section>
}


/** Render once above the Metrics tabs, using the same resource and successful timestamp. */
export function ReleaseReportNotices({ model, state, error, onRetry, full = false }: Pick<ReleaseReportProps, 'model' | 'state' | 'error' | 'onRetry' | 'full'>) {
  if (!model) return <p role={state === 'error' ? 'alert' : 'status'}>{state === 'error' ? `Delivery and hold information unavailable: ${error || 'request failed'}.` : 'Loading delivery and hold information…'} {state === 'error' && <button type="button" onClick={onRetry}>Retry delivery report</button>}</p>
  return <div className="metrics-report-notices">
    {state === 'stale' && <p role="alert">Last successful delivery and hold data shown. {error || 'Refresh is overdue.'} <button type="button" onClick={onRetry}>Retry</button></p>}
    {model.operationalHolds.length > 0 && <div className="release-report-holds"><h4>Current operational holds</h4><ul>{model.operationalHolds.slice(0, full ? undefined : 3).map(hold => <li key={hold.id}>{hold.title}: {hold.status}<span className="muted">{hold.next}</span></li>)}</ul>{!full && model.operationalHolds.length > 3 && <p className="muted">3 of {model.operationalHolds.length} shown</p>}</div>}
    {model.agentHolds.length > 0 && <div className="release-report-holds"><h4>Agent-specific holds</h4><p className="muted">These affect the named agents; they do not establish a release-wide blocker.</p><ul>{model.agentHolds.slice(0, full ? undefined : 3).map(hold => <li key={hold.id}>{hold.title}: {hold.status}<span className="muted">{hold.next}</span></li>)}</ul>{!full && model.agentHolds.length > 3 && <p className="muted">3 of {model.agentHolds.length} shown</p>}</div>}
    {model.holds.length > 0 && <div className="release-report-holds"><h4>Current workspace holds</h4><ul>{model.holds.slice(0, full ? undefined : 3).map(hold => <li key={hold.id}>{hold.title}: {hold.status}<span className="muted">{hold.next}</span></li>)}</ul>{!full && model.holds.length > 3 && <p className="muted">3 of {model.holds.length} shown</p>}</div>}
  </div>
}
