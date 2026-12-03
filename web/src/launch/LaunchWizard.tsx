import { useState } from 'react'
import { SidePanel } from '../components'
import {
  LAUNCH_FAMILIES,
  SELECTABLE_LAUNCH_ROLES,
  emptyRosterRow,
  emptyWorkspaceDraft,
  workspaceStepErrors,
  rosterStepErrors,
  canLaunch,
  type RosterDraft,
  type WorkspaceDraft,
  type LaunchFamily,
  type LaunchRole
} from './wizard-state'
import { launchWorkspace, type LaunchResult, type LaunchBinding } from './launch-api'

type WizardStep = 'workspace' | 'roster' | 'review' | 'result'

const STEP_LABELS: Record<WizardStep, string> = {
  workspace: 'Workspace',
  roster: 'Roster',
  review: 'Review',
  result: 'Result'
}

const STEP_ORDER: WizardStep[] = ['workspace', 'roster', 'review', 'result']

export function LaunchWizard({
  open,
  onClose,
  onLaunched
}: {
  open: boolean
  onClose: () => void
  onLaunched?: (workspaceId: string) => void
}) {
  const [step, setStep] = useState<WizardStep>('workspace')
  const [workspace, setWorkspace] = useState<WorkspaceDraft>(emptyWorkspaceDraft())
  const [roster, setRoster] = useState<RosterDraft[]>([emptyRosterRow()])
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState<LaunchResult | null>(null)

  const resetAll = () => {
    setStep('workspace')
    setWorkspace(emptyWorkspaceDraft())
    setRoster([emptyRosterRow()])
    setResult(null)
    setSubmitting(false)
  }

  // Dismissing keeps an unfinished draft for the next open: a modal panel also closes on an outside
  // click, which must not silently discard a filled-in workspace and roster.
  const handleClose = () => {
    if (submitting) return
    if (step === 'result') resetAll()
    onClose()
  }

  const launch = async () => {
    if (!canLaunch(workspace, roster)) return
    setSubmitting(true)
    setResult(null)
    const res = await launchWorkspace({ workspace, roster, launchMode: 'now' })
    setResult(res)
    setStep('result')
    setSubmitting(false)
    if (res.ok && onLaunched) onLaunched(res.workspaceId)
  }

  const stepIndex = STEP_ORDER.indexOf(step)

  return (
    <SidePanel open={open} title="Launch workspace" onClose={handleClose} manageFocus>
      <div className="launch-wizard">
        <ol className="launch-wizard-steps">
          {STEP_ORDER.map((s, i) => (
            <li key={s} className={`launch-wizard-step${s === step ? ' is-active' : ''}${i < stepIndex ? ' is-done' : ''}`}>
              <span className="launch-wizard-step-number">{i + 1}</span>
              <span className="launch-wizard-step-label">{STEP_LABELS[s]}</span>
            </li>
          ))}
        </ol>

        {step === 'workspace' && (
          <WorkspaceStep
            value={workspace}
            onChange={setWorkspace}
            onNext={() => setStep('roster')}
          />
        )}
        {step === 'roster' && (
          <RosterStep
            roster={roster}
            onChange={setRoster}
            onBack={() => setStep('workspace')}
            onNext={() => setStep('review')}
          />
        )}
        {step === 'review' && (
          <ReviewStep
            workspace={workspace}
            roster={roster}
            submitting={submitting}
            onBack={() => setStep('roster')}
            onLaunch={() => void launch()}
          />
        )}
        {step === 'result' && (
          <ResultStep
            result={result}
            onRestart={resetAll}
            onClose={handleClose}
          />
        )}
      </div>
    </SidePanel>
  )
}

function WorkspaceStep({
  value,
  onChange,
  onNext
}: {
  value: WorkspaceDraft
  onChange: (next: WorkspaceDraft) => void
  onNext: () => void
}) {
  const errors = workspaceStepErrors(value)
  const update = (patch: Partial<WorkspaceDraft>) => onChange({ ...value, ...patch })

  return (
    <div className="launch-wizard-body">
      <h4>Workspace details</h4>
      <label className="launch-field">
        <span>Title</span>
        <input
          type="text"
          value={value.title}
          placeholder="My new workspace"
          onChange={e => update({ title: e.target.value })}
        />
      </label>
      <label className="launch-field">
        <span>Primary path</span>
        <input
          type="text"
          value={value.primaryPath}
          placeholder="~/work/project"
          onChange={e => update({ primaryPath: e.target.value })}
        />
      </label>
      <label className="launch-field">
        <span>Namespace</span>
        <input
          type="text"
          value={value.namespace}
          placeholder="work"
          onChange={e => update({ namespace: e.target.value })}
        />
      </label>
      <label className="launch-field">
        <span>Worktree strategy</span>
        <select value={value.worktreeStrategy} onChange={e => update({ worktreeStrategy: e.target.value })}>
          <option value="shared">shared</option>
          <option value="per-agent">per-agent</option>
        </select>
      </label>

      {errors.length > 0 && (
        <ul className="launch-wizard-errors">
          {errors.map((err, i) => <li key={i}>{err}</li>)}
        </ul>
      )}

      <div className="launch-wizard-actions">
        <button
          className="primary"
          disabled={errors.length > 0}
          onClick={onNext}
        >
          Next
        </button>
      </div>
    </div>
  )
}

function RosterStep({
  roster,
  onChange,
  onBack,
  onNext
}: {
  roster: RosterDraft[]
  onChange: (next: RosterDraft[]) => void
  onBack: () => void
  onNext: () => void
}) {
  const errors = rosterStepErrors(roster)
  const updateRow = (i: number, patch: Partial<RosterDraft>) => {
    const next = roster.slice()
    next[i] = { ...next[i], ...patch }
    onChange(next)
  }
  const removeRow = (i: number) => onChange(roster.filter((_, idx) => idx !== i))
  const addRow = () => onChange([...roster, emptyRosterRow()])

  return (
    <div className="launch-wizard-body">
      <h4>Agent roster</h4>
      <p className="muted">Add one row per agent. Display names must be unique within the workspace. Lead role is opt-in only.</p>

      <table className="launch-roster-table">
        <thead>
          <tr>
            <th>Family</th>
            <th>Model</th>
            <th>Role</th>
            <th>Display name</th>
            <th>Startup prompt</th>
            <th>Open now</th>
            <th aria-label="actions"></th>
          </tr>
        </thead>
        <tbody>
          {roster.map((row, i) => (
            <tr key={i} className="launch-roster-row">
              <td>
                <select value={row.family} onChange={e => updateRow(i, { family: e.target.value as LaunchFamily })}>
                  {LAUNCH_FAMILIES.map(f => <option key={f} value={f}>{f}</option>)}
                </select>
              </td>
              <td>
                <input
                  type="text"
                  value={row.model}
                  placeholder="(default)"
                  onChange={e => updateRow(i, { model: e.target.value })}
                />
              </td>
              <td>
                <select value={row.role} onChange={e => updateRow(i, { role: e.target.value as LaunchRole })}>
                  {SELECTABLE_LAUNCH_ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                </select>
              </td>
              <td>
                <input
                  type="text"
                  value={row.displayName}
                  placeholder="claude-1"
                  onChange={e => updateRow(i, { displayName: e.target.value })}
                />
              </td>
              <td>
                <input
                  type="text"
                  value={row.startupPrompt}
                  placeholder="(optional)"
                  onChange={e => updateRow(i, { startupPrompt: e.target.value })}
                />
              </td>
              <td className="launch-roster-checkbox-cell">
                <input
                  type="checkbox"
                  checked={row.openImmediately}
                  onChange={e => updateRow(i, { openImmediately: e.target.checked })}
                />
              </td>
              <td>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => removeRow(i)}
                  disabled={roster.length === 1}
                  title="Remove agent"
                >
                  ✕
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <button type="button" className="secondary launch-roster-add" onClick={addRow}>+ Add agent</button>

      {errors.length > 0 && (
        <ul className="launch-wizard-errors">
          {errors.map((err, i) => <li key={i}>{err}</li>)}
        </ul>
      )}

      <div className="launch-wizard-actions">
        <button className="secondary" onClick={onBack}>Back</button>
        <button className="primary" disabled={errors.length > 0} onClick={onNext}>Next</button>
      </div>
    </div>
  )
}

function ReviewStep({
  workspace,
  roster,
  submitting,
  onBack,
  onLaunch
}: {
  workspace: WorkspaceDraft
  roster: RosterDraft[]
  submitting: boolean
  onBack: () => void
  onLaunch: () => void
}) {
  const blocked = !canLaunch(workspace, roster) || submitting

  return (
    <div className="launch-wizard-body">
      <h4>Review and launch</h4>

      <section className="launch-review-section">
        <h5>Workspace</h5>
        <dl className="launch-review-dl">
          <dt>Title</dt><dd>{workspace.title}</dd>
          <dt>Primary path</dt><dd><code>{workspace.primaryPath}</code></dd>
          <dt>Namespace</dt><dd>{workspace.namespace}</dd>
          <dt>Worktree strategy</dt><dd>{workspace.worktreeStrategy || 'shared'}</dd>
        </dl>
      </section>

      <section className="launch-review-section">
        <h5>Roster ({roster.length})</h5>
        <ul className="launch-review-roster">
          {roster.map((row, i) => (
            <li key={i}>
              <strong>{row.displayName}</strong>
              <span className="chip family-chip">{row.family}</span>
              {row.model && <span className="chip model-chip">{row.model}</span>}
              <span className="chip role-chip">{row.role}</span>
              {row.openImmediately && <span className="chip">open immediately</span>}
            </li>
          ))}
        </ul>
      </section>

      <div className="launch-wizard-actions">
        <button className="secondary" onClick={onBack} disabled={submitting}>Back</button>
        <button className="primary" disabled={blocked} onClick={onLaunch}>
          {submitting ? 'Launching…' : 'Launch'}
        </button>
      </div>
    </div>
  )
}

function ResultStep({
  result,
  onRestart,
  onClose
}: {
  result: LaunchResult | null
  onRestart: () => void
  onClose: () => void
}) {
  if (!result) return <div className="launch-wizard-body"><p>Awaiting launch result…</p></div>

  if (!result.ok) {
    return (
      <div className="launch-wizard-body">
        {result.kind === 'tmux-not-installed' ? (
          <div className="launch-error launch-error-tmux">
            <h4>tmux is not installed</h4>
            <p>The launch endpoint needs tmux on PATH to compose a pane layout for your roster.</p>
            <p>
              Install tmux from{' '}
              <a href="https://github.com/tmux/tmux/wiki/Installing" target="_blank" rel="noreferrer">github.com/tmux/tmux</a>
              {' '}— typically <code>brew install tmux</code> on macOS.
            </p>
            <p className="muted">No workspace, agents, or bindings were created.</p>
          </div>
        ) : (
          <div className="launch-error">
            <h4>Launch failed</h4>
            <p>{result.message}</p>
          </div>
        )}
        <div className="launch-wizard-actions">
          <button className="secondary" onClick={onRestart}>Start over</button>
          <button className="primary" onClick={onClose}>Close</button>
        </div>
      </div>
    )
  }

  return (
    <div className="launch-wizard-body">
      <h4>Workspace launched</h4>
      <p>Workspace id: <code>{result.workspaceId}</code></p>

      {result.degraded === 'tmux-only' && (
        <div className="launch-warning">
          <strong>WezTerm not available — running in tmux-only mode.</strong>
          <p>Bindings were saved without a WezTerm window id. You can attach manually with <code>tmux attach</code>.</p>
          <p>
            Install WezTerm to enable the integrated pane layout:{' '}
            <a href="https://wezfurlong.org/wezterm/installation.html" target="_blank" rel="noreferrer">
              wezfurlong.org/wezterm/installation
            </a>
            .
          </p>
          {result.warnings.length > 0 && (
            <ul>
              {result.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          )}
        </div>
      )}

      <section className="launch-review-section">
        <h5>Bindings ({result.bindings.length})</h5>
        <ul className="launch-bindings-list">
          {result.bindings.map(renderBinding)}
        </ul>
      </section>

      <div className="launch-wizard-actions">
        <button className="secondary" onClick={onRestart}>Launch another</button>
        <button className="primary" onClick={onClose}>Open cockpit</button>
      </div>
    </div>
  )
}

function renderBinding(binding: LaunchBinding) {
  return (
    <li key={binding.id}>
      <code>{binding.paneTitle || binding.agentId}</code>
      <span className="muted"> • tmux <code>{binding.tmuxSessionName}.{binding.tmuxPaneIndex}</code></span>
      {binding.weztermWindowId && <span className="muted"> • wezterm <code>{binding.weztermWindowId}</code></span>}
    </li>
  )
}
