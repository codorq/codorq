import * as React from 'react'
import type { ReactNode } from 'react'
import type { FlowKpis, FlowStage, TaskSnapshotMetrics } from '../../../src/core/task-metrics.js'
import { formatTs } from '../utils'
import {
  activityWindowLabel,
  boundBand,
  type ActivityWindow,
  type AllWorkspaceFlow,
  type Band,
  type ExecutionBands,
  type ExecutionRow,
  type SignalBands
} from './essentials'
import type { InboxItem } from './operator-inbox'
import { formatRelativeAge } from './types'

export type BandState = 'loading' | 'error' | 'ready'

type ViewAll = { label: string; href: string; onClick: () => void }
/** Retained data whose refresh failed or is overdue: still shown, never as current. */
export type StaleProgress = { lastSuccessAt: string; error?: string; onRetry: () => void }
type FlowLink = (stage: FlowStage | 'total') => ViewAll | undefined

type Props = {
  progressReport?: ReactNode
  nowMs: number
  signals: { state: BandState; bands?: SignalBands; error?: string; onRetry: () => void }
  execution: {
    state: BandState | 'unscoped'
    bands?: ExecutionBands
    windowMs?: number
    error?: string
    onRetry: () => void
    stalledViewAll?: ViewAll
    executingViewAll?: ViewAll
  }
  release: {
    state: BandState | 'unscoped'
    label: string
    snapshot?: TaskSnapshotMetrics
    metricsViewAll?: ViewAll
    flow?: FlowKpis
    flowLink?: FlowLink
    activeReleaseNames?: string[]
    stale?: StaleProgress
  }
  /** All mode: progress across the namespace's workspaces, chosen by recent activity. */
  allProgress?: {
    state: BandState
    data?: AllWorkspaceFlow
    asOf?: string
    error?: string
    onRetry: () => void
    stale?: StaleProgress
    window: ActivityWindow
    onWindowChange: (window: ActivityWindow) => void
    rowLink: (workspaceId: string, stage: FlowStage | 'total') => ViewAll
    onOpenWorkspace: (workspaceId: string) => void
    /** The full per-workspace table, `#home/progress`; the band itself lists at most five. */
    viewAll?: ViewAll
  }
  lead: {
    displayName?: string
    leadState?: string
    conversation?: ViewAll
  }
  needsYouViewAll: ViewAll
  leadViewAll: ViewAll
  agentLabel: (agentId: string) => string
  onOpenSignal: (item: InboxItem) => void
  onOpenTask: (taskId: string) => void
  /** Replaces a row's default Open control, for example in-place approval decisions. */
  renderSignalAction?: (item: InboxItem) => ReactNode
  /** Shown under Needs you, for example items a release scope leaves out. */
  needsYouNotice?: ReactNode
  /** A release scope is active: rows tied to no task are labelled workspace-wide. */
  releaseScoped?: boolean
}

const age = (sinceAt: string | undefined, nowMs: number) => {
  const ms = sinceAt ? nowMs - Date.parse(sinceAt) : Number.NaN
  return Number.isFinite(ms) && ms >= 0 ? formatRelativeAge(ms) : 'unknown'
}

function ViewAllLink({ viewAll, bandKey }: { viewAll?: ViewAll; bandKey: string }) {
  if (!viewAll) return null
  return (
    <a
      className="cockpit-band-viewall"
      href={viewAll.href}
      data-route-focus-key={`cockpit-band-${bandKey}`}
      onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); viewAll.onClick() }}
    >
      {viewAll.label} →
    </a>
  )
}

function BandSection({ bandKey, title, viewAll, children }: { bandKey: string; title: ReactNode; viewAll?: ViewAll; children: ReactNode }) {
  const headingId = `cockpit-band-${bandKey}-title`
  return (
    <section className="cockpit-band" aria-labelledby={headingId} data-testid={`cockpit-band-${bandKey}`}>
      <header className="cockpit-band-header">
        <h2 id={headingId} className="cockpit-band-title">{title}</h2>
        <ViewAllLink viewAll={viewAll} bandKey={bandKey} />
      </header>
      {children}
    </section>
  )
}

function BandStatus({ state, error, onRetry, loadingLabel }: { state: BandState; error?: string; onRetry: () => void; loadingLabel: string }) {
  if (state === 'loading') return <p className="muted cockpit-band-state" role="status">{loadingLabel}</p>
  return (
    <p className="cockpit-band-state" role="alert">
      Unavailable{error ? `: ${error}` : ''}. <button type="button" onClick={onRetry}>Retry</button>
    </p>
  )
}

function StaleNotice({ stale }: { stale: StaleProgress }) {
  return (
    <p className="cockpit-band-state" role="alert" data-testid="cockpit-progress-stale">
      Last successful data from {formatTs(stale.lastSuccessAt)} shown. {stale.error ? `Refresh failed: ${stale.error}.` : 'Refresh is overdue.'}{' '}
      <button type="button" onClick={stale.onRetry}>Retry</button>
    </p>
  )
}

function shownOf<T>(band: Band<T>): string {
  return band.total > band.rows.length ? `${band.rows.length} of ${band.total} shown` : ''
}

function SignalRows({ band, nowMs, onOpen, renderAction, emptyLabel, releaseScoped }: {
  band: Band<InboxItem>
  releaseScoped?: boolean
  nowMs: number
  onOpen: (item: InboxItem) => void
  renderAction?: (item: InboxItem) => ReactNode
  emptyLabel: string
}) {
  if (band.total === 0) return <p className="muted cockpit-band-empty">{emptyLabel}</p>
  return (
    <>
      <ul className="cockpit-band-rows">
        {band.rows.map((item) => (
          <li key={item.key} className="cockpit-band-row">
            <span className={`cockpit-band-glyph attention-sev-${item.severity}`} aria-label={`${item.severity} severity`}>
              {item.severity === 'critical' || item.severity === 'high' ? '▲' : '●'}
            </span>
            <span className="cockpit-band-row-main">
              <span className="cockpit-band-row-title">{item.title}</span>
              {releaseScoped && !item.taskId ? <span className="cockpit-band-row-context cockpit-band-row-scope">Workspace-wide</span> : null}
              {item.needsClarification ? <span className="cockpit-band-row-context">Needs clarification</span> : null}
              {item.taskContext ? <span className="muted cockpit-band-row-context">{item.taskContext}</span> : null}
              {item.approval ? <span className="muted cockpit-band-row-context cockpit-band-row-context-full">{item.detail} · Approval ID: {item.approval.id}</span> : null}
            </span>
            <span className="muted cockpit-band-row-age">{item.detectedAt ? `age ${age(item.detectedAt, nowMs)}` : ''}</span>
            {renderAction ? renderAction(item) : (
              <button type="button" className="cockpit-band-row-action" onClick={() => onOpen(item)}>
                {item.primaryAction?.label || 'Open'}
              </button>
            )}
          </li>
        ))}
      </ul>
      {shownOf(band) ? <p className="muted cockpit-band-more">{shownOf(band)}</p> : null}
    </>
  )
}

function ExecutionRows({ band, nowMs, verb, agentLabel, onOpenTask, emptyLabel }: {
  band: Band<ExecutionRow>
  nowMs: number
  verb: string
  agentLabel: (agentId: string) => string
  onOpenTask: (taskId: string) => void
  emptyLabel: string
}) {
  if (band.total === 0) return <p className="muted cockpit-band-empty">{emptyLabel}</p>
  return (
    <>
      <ul className="cockpit-band-rows">
        {band.rows.map((row) => (
          <li key={row.taskId} className="cockpit-band-row">
            <span className="muted cockpit-band-row-age">{row.status.replace(/_/g, ' ')}, {verb} {age(row.sinceAt, nowMs)}</span>
            <span className="cockpit-band-row-main">
              <button type="button" className="link-button cockpit-band-row-title" onClick={() => onOpenTask(row.taskId)}>
                {row.title}
              </button>
              <span className="muted cockpit-band-row-context">({row.taskId.slice(0, 8)})</span>
            </span>
            <span className="muted cockpit-band-row-agent">{row.assignedAgentId ? agentLabel(row.assignedAgentId) : 'unassigned'}</span>
          </li>
        ))}
      </ul>
      {shownOf(band) ? <p className="muted cockpit-band-more">{shownOf(band)}</p> : null}
    </>
  )
}

/** A release scope leaves out decisions tied to other releases' tasks; never hide them silently. */
export function ReleaseScopeHiddenNotice({ count, onShowAll }: { count: number; onShowAll: () => void }) {
  return (
    <p className="muted cockpit-band-more release-scope-hidden">
      {count} {count === 1 ? 'decision belongs' : 'decisions belong'} to tasks outside this release and {count === 1 ? 'is' : 'are'} not shown here.{' '}
      <button type="button" className="link-button" onClick={onShowAll}>Show all releases</button>
    </p>
  )
}

const unscopedNote = <p className="muted cockpit-band-empty">Choose a workspace to see its claims.</p>

// Disjoint stages: with `done` they sum to the executable leaf total.
const FLOW_KPIS: Array<[FlowStage, string]> = [
  ['tested', 'tested, awaiting delivery'],
  ['ready', 'ready'],
  ['inProgress', 'in progress'],
  ['reviewQa', 'in review or QA'],
  ['rework', 'rework (changes required or QA failed)'],
  ['blocked', 'blocked'],
  ['draft', 'draft']
]

function KpiCount({ count, label, viewAll }: { count: number; label: string; viewAll?: ViewAll }) {
  if (!viewAll) return <span className="cockpit-flow-count">{count}</span>
  return (
    <a
      className="cockpit-flow-count"
      href={viewAll.href}
      aria-label={`${count} ${label}, open in Tasks`}
      onClick={(event) => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); viewAll.onClick() }}
    >
      {count}
    </a>
  )
}

function FlowSummary({ flow, link }: { flow: FlowKpis; link?: FlowLink }) {
  return (
    <div className="cockpit-flow" data-testid="cockpit-flow-kpis">
      <p className="cockpit-flow-headline">
        <strong className="cockpit-flow-percent">{flow.donePercent === undefined ? '—' : `${flow.donePercent}%`}</strong> done:{' '}
        <KpiCount count={flow.done} label="done" viewAll={link?.('done')} /> of{' '}
        <KpiCount count={flow.leafTotal} label="executable leaves" viewAll={link?.('total')} /> executable leaves
        {flow.leafTotal === 0 ? <span className="muted"> (nothing to measure yet)</span> : null}
      </p>
      <ul className="cockpit-flow-kpis">
        {FLOW_KPIS.map(([stage, label]) => (
          <li key={stage}><KpiCount count={flow[stage]} label={label} viewAll={link?.(stage)} /> {label}</li>
        ))}
      </ul>
      {flow.cancelled > 0 ? <p className="muted cockpit-band-more">{flow.cancelled} cancelled {flow.cancelled === 1 ? 'leaf is' : 'leaves are'} not counted.</p> : null}
    </div>
  )
}

const WINDOW_UNITS = [{ value: 'h', label: 'hours' }, { value: 'd', label: 'days' }] as const

function ActivityWindowControl({ window, onChange }: { window: ActivityWindow; onChange: (window: ActivityWindow) => void }) {
  return (
    <span className="cockpit-window-control">
      <select
        aria-label="Workspaces included"
        value={window ? 'active' : 'all'}
        onChange={(event) => onChange(event.target.value === 'all' ? null : { amount: 7, unit: 'd' })}
      >
        <option value="all">All workspaces</option>
        <option value="active">Active in the last</option>
      </select>
      {window ? (
        <>
          <input
            type="number"
            min={1}
            max={9999}
            aria-label="Activity window length"
            value={window.amount}
            onChange={(event) => {
              const amount = Number(event.target.value)
              if (Number.isInteger(amount) && amount >= 1 && amount <= 9999) onChange({ ...window, amount })
            }}
          />
          <select
            aria-label="Activity window unit"
            value={window.unit}
            onChange={(event) => onChange({ ...window, unit: event.target.value as 'h' | 'd' })}
          >
            {WINDOW_UNITS.map((unit) => <option key={unit.value} value={unit.value}>{unit.label}</option>)}
          </select>
        </>
      ) : null}
    </span>
  )
}

export type AllProgressProps = NonNullable<Props['allProgress']>

export function AllProgress({ progress, nowMs, bounded }: { progress: AllProgressProps; nowMs: number; bounded: boolean }) {
  const data = progress.data
  const rows = data && bounded ? boundBand(data.rows) : data && { total: data.rows.length, rows: data.rows }
  return (
    <>
      <div className="cockpit-flow-scope">
        <ActivityWindowControl window={progress.window} onChange={progress.onWindowChange} />
        {data ? (
          <span className="muted">
            {data.rows.length} of {data.workspaceCount} workspaces {progress.window ? activityWindowLabel(progress.window) : 'included'}
            {progress.asOf ? ` · as of ${formatTs(progress.asOf)}` : ''}
          </span>
        ) : null}
      </div>
      {progress.state !== 'ready' || !data
        ? <BandStatus state={progress.state === 'ready' ? 'loading' : progress.state} error={progress.error} onRetry={progress.onRetry} loadingLabel="Loading workspace progress…" />
        : (
          <>
            {progress.stale ? <StaleNotice stale={progress.stale} /> : null}
            <FlowSummary flow={data.totals} />
            {data.excludedWithObligations.length > 0 ? (
              <p className="cockpit-band-more" role="note" data-testid="cockpit-flow-excluded-obligations">
                Outside this window but still needing you:{' '}
                {data.excludedWithObligations.map((item, index) => (
                  <span key={item.workspaceId}>
                    {index > 0 ? ', ' : ''}
                    <button type="button" className="link-button" onClick={() => progress.onOpenWorkspace(item.workspaceId)}>{item.title}</button> ({item.count})
                  </span>
                ))}
                . Their items stay in Needs you.
              </p>
            ) : null}
            {data.unavailable.length > 0 ? (
              <p className="cockpit-band-more" role="alert">Progress unavailable for {data.unavailable.join(', ')}; the totals leave them out.</p>
            ) : null}
            {!rows || rows.total === 0 ? (
              <p className="muted cockpit-band-empty">No workspace has meaningful task activity in this window.</p>
            ) : (
              <div className="cockpit-flow-table-scroll" role="region" aria-label="Progress by workspace" tabIndex={0}>
                <table className="cockpit-flow-table">
                  <thead>
                    <tr>
                      <th scope="col">Workspace</th>
                      <th scope="col">Active release</th>
                      <th scope="col">Done</th>
                      <th scope="col">Leaves</th>
                      {FLOW_KPIS.filter(([stage]) => stage !== 'draft').map(([stage, label]) => (
                        <th key={stage} scope="col" title={label}>{SHORT_FLOW_LABELS[stage]}</th>
                      ))}
                      <th scope="col">Last activity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.rows.map((row) => (
                      <tr key={row.workspaceId}>
                        <th scope="row">
                          <button type="button" className="link-button" onClick={() => progress.onOpenWorkspace(row.workspaceId)}>{row.title}</button>
                        </th>
                        <td>{row.activeReleases.length ? row.activeReleases.map((release) => release.name).join(', ') : <span className="muted">none</span>}</td>
                        <td>
                          <KpiCount count={row.flow.done} label={`done in ${row.title}`} viewAll={progress.rowLink(row.workspaceId, 'done')} />
                          <span className="muted"> {row.flow.donePercent === undefined ? '' : `${row.flow.donePercent}%`}</span>
                        </td>
                        <td><KpiCount count={row.flow.leafTotal} label={`executable leaves in ${row.title}`} viewAll={progress.rowLink(row.workspaceId, 'total')} /></td>
                        {FLOW_KPIS.filter(([stage]) => stage !== 'draft').map(([stage, label]) => (
                          <td key={stage}><KpiCount count={row.flow[stage]} label={`${label} in ${row.title}`} viewAll={progress.rowLink(row.workspaceId, stage)} /></td>
                        ))}
                        <td className="muted">{row.flow.lastMeaningfulActivityAt ? age(row.flow.lastMeaningfulActivityAt, nowMs) : 'never'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {rows.total > rows.rows.length ? <p className="muted cockpit-band-more">{rows.rows.length} of {rows.total} workspaces shown, most recently active first.</p> : null}
              </div>
            )}
          </>
        )}
    </>
  )
}

const SHORT_FLOW_LABELS: Record<FlowStage, string> = {
  draft: 'Draft',
  ready: 'Ready',
  inProgress: 'In progress',
  reviewQa: 'Review/QA',
  rework: 'Rework',
  blocked: 'Blocked',
  tested: 'Tested',
  done: 'Done'
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** Recent activity is task-linked evidence inside the window, not proof that an agent is or is not working. */
export function activitySummary(active: number, claims: number, windowMs: number): string {
  const window = `${Math.round(windowMs / 1000)} s`
  if (claims === 0) return `No task is claimed right now; activity counts task-linked updates within ${window}.`
  return `${active} of ${plural(claims, 'claimed task', 'claimed tasks')} had task-linked activity within the last ${window}; ${claims - active} had none.`
}

export function CockpitBands(props: Props) {
  const { nowMs, signals, execution, release, lead } = props
  const needsYou = signals.bands?.needsYou
  const leadHandling = signals.bands?.leadHandling
  const ex = execution.bands
  const snapshot = release.snapshot
  return (
    <div className="cockpit-bands">
      <BandSection
        bandKey="release"
        title={release.state === 'unscoped' ? 'Progress across workspaces' : `Progress · ${release.label}`}
        viewAll={release.state === 'unscoped' ? props.allProgress?.viewAll : release.metricsViewAll}
      >
        {release.state === 'unscoped'
          ? props.allProgress ? <AllProgress progress={props.allProgress} nowMs={nowMs} bounded /> : <p className="muted cockpit-band-empty">Choose a workspace to see release progress.</p>
          : release.state !== 'ready' || !snapshot || !release.flow
            ? <BandStatus state={release.state === 'ready' ? 'loading' : release.state} error={execution.error} onRetry={execution.onRetry} loadingLabel="Loading release progress…" />
            : (
              <>
                <p className="muted cockpit-band-more">
                  Active release: {release.activeReleaseNames?.length ? release.activeReleaseNames.join(', ') : 'none'}
                  {' '}· as of {formatTs(snapshot.asOf)}
                </p>
                {release.stale ? <StaleNotice stale={release.stale} /> : null}
                <FlowSummary flow={release.flow} link={release.flowLink} />
                <p className="muted cockpit-band-kpis" data-testid="cockpit-release-kpis">
                  Delivery: {snapshot.deliveryProven} delivery-proven · {snapshot.recordedComplete} recorded complete ({snapshot.deliveryUnverified} delivery unverified)
                </p>
              </>
            )}
        {props.progressReport}
      </BandSection>

      <BandSection bandKey="needs-you" title={`Needs you${needsYou ? ` (${needsYou.total})` : ''}`} viewAll={needsYou?.total ? props.needsYouViewAll : undefined}>
        {signals.state !== 'ready' || !needsYou
          ? <BandStatus state={signals.state === 'ready' ? 'loading' : signals.state} error={signals.error} onRetry={signals.onRetry} loadingLabel="Loading operator decisions…" />
          : <SignalRows band={needsYou} nowMs={nowMs} onOpen={props.onOpenSignal} renderAction={props.renderSignalAction} emptyLabel="Nothing needs your decision." releaseScoped={props.releaseScoped} />}
        {props.needsYouNotice}
      </BandSection>

      <BandSection bandKey="stalled" title={`Claimed, no recent activity${ex ? ` (${ex.stalled.total})` : ''}`} viewAll={ex?.stalled.total ? execution.stalledViewAll : undefined}>
        {execution.state === 'unscoped' ? unscopedNote : execution.state !== 'ready' || !ex
          ? <BandStatus state={execution.state === 'ready' ? 'loading' : execution.state} error={execution.error} onRetry={execution.onRetry} loadingLabel="Loading claims…" />
          : <ExecutionRows band={ex.stalled} nowMs={nowMs} verb="last task activity" agentLabel={props.agentLabel} onOpenTask={props.onOpenTask} emptyLabel="Every claimed task has recent activity." />}
      </BandSection>

      <BandSection
        bandKey="executing"
        title={`Recent task activity${ex ? ` (${ex.executing.total})` : ''}`}
        viewAll={ex?.executing.total ? execution.executingViewAll : undefined}
      >
        {execution.state === 'unscoped' ? unscopedNote : execution.state !== 'ready' || !ex
          ? <BandStatus state={execution.state === 'ready' ? 'loading' : execution.state} error={execution.error} onRetry={execution.onRetry} loadingLabel="Loading claims…" />
          : <ExecutionRows band={ex.executing} nowMs={nowMs} verb="last task activity" agentLabel={props.agentLabel} onOpenTask={props.onOpenTask} emptyLabel="No claimed task has recent activity." />}
        {ex && execution.windowMs ? (
          <p className="muted cockpit-band-more" data-testid="cockpit-activity-summary">
            {activitySummary(ex.executing.total, ex.claims, execution.windowMs)} No recent activity does not prove an agent has stopped: it may be working without writing to Codorq.
          </p>
        ) : null}
      </BandSection>

      <BandSection bandKey="lead" title="Lead" viewAll={lead.conversation}>
        <p className="cockpit-band-lead-line">
          {lead.displayName
            ? <>{lead.displayName}<span className="muted">{lead.leadState ? ` · ${lead.leadState}` : ''}</span></>
            : <span className="muted">{{
              unscoped: 'Choose a workspace to see its lead.',
              loading: 'Loading lead…',
              error: 'Lead unavailable until the workspace loads.',
              ready: 'No current lead recorded.'
            }[execution.state]}</span>}
        </p>
        <details className="cockpit-band-lead-handling" data-testid="cockpit-lead-handling">
          <summary>Lead is handling{leadHandling ? ` (${leadHandling.total})` : ''}</summary>
          {signals.state !== 'ready' || !leadHandling
            ? <BandStatus state={signals.state === 'ready' ? 'loading' : signals.state} error={signals.error} onRetry={signals.onRetry} loadingLabel="Loading lead queue…" />
            : <SignalRows band={leadHandling} nowMs={nowMs} onOpen={props.onOpenSignal} renderAction={props.renderSignalAction} emptyLabel="The lead queue is empty." releaseScoped={props.releaseScoped} />}
          {leadHandling?.total ? <ViewAllLink viewAll={props.leadViewAll} bandKey="lead-handling" /> : null}
        </details>
      </BandSection>
    </div>
  )
}
