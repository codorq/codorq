import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { fetchJson } from '../utils'
import { AgentName } from '../shared/agentNames'
import { outcomeLabel } from '../shared/outcomeLabels'
import { SettingInfo } from '../settings/SettingInfo'
import { TIMING_HELP } from '../settings/timingHelp'
import { WorkspaceListNotice, type WorkspaceListState } from './WorkspaceListNotice'

export type ContextLifecycleMode = 'disabled' | 'advisory' | 'automatic'
export const CONTEXT_POLICY_FAMILIES = ['claude', 'codex', 'antigravity', 'opencode'] as const
export type ContextPolicyFamily = typeof CONTEXT_POLICY_FAMILIES[number]

export interface ContextPolicyValues {
  mode: ContextLifecycleMode
  hardWallRecovery: boolean
  softPct: number
  leadSoftPct: number
  hardPct: number
  cooldownMinutes: number
  boundaryClearPct: number
  waitingCompactPct: number
}

export interface ContextPolicyView {
  workspaceId: string
  policy: ContextPolicyValues & { families: Partial<Record<ContextPolicyFamily, Partial<ContextPolicyValues>>> }
  defaults: ContextPolicyValues
  /** Product presets a family inherits before its own override; absent on older runtimes. */
  familyPresets?: Partial<Record<ContextPolicyFamily, Partial<ContextPolicyValues>>>
  effective: Record<ContextPolicyFamily, ContextPolicyValues>
  commandCapabilities: Record<ContextPolicyFamily, { compact: boolean; clear: boolean }>
  source: 'default' | 'workspace'
  configuredKeys: string[]
  applyMode: 'next-idle-tick'
}

type ThresholdKey = 'softPct' | 'leadSoftPct' | 'hardPct' | 'cooldownMinutes' | 'boundaryClearPct' | 'waitingCompactPct'

/** Every value is a string so a family field can be blank, which means "inherit the default". */
export interface ContextPolicyFieldsDraft {
  mode: string
  hardWallRecovery: string
  softPct: string
  leadSoftPct: string
  hardPct: string
  cooldownMinutes: string
  boundaryClearPct: string
  waitingCompactPct: string
}

export interface ContextPolicyDraft {
  workspace: ContextPolicyFieldsDraft
  families: Record<ContextPolicyFamily, ContextPolicyFieldsDraft>
}

export const CONTEXT_LIFECYCLE_MODE_OPTIONS: Array<{ value: ContextLifecycleMode; label: string; help: string }> = [
  { value: 'disabled', label: 'Disabled', help: 'No directive, command or operator item. Context usage stays visible and ordinary task wakes continue.' },
  { value: 'advisory', label: 'Advisory (checkpoint only)', help: 'The agent checkpoints and acknowledges; you get one item to run /compact or /clear yourself.' },
  { value: 'automatic', label: 'Automatic after checkpoint', help: 'After the exact acknowledged checkpoint the runtime runs the command at an idle boundary, for families whose command is allowlisted.' }
]

export const CONTEXT_POLICY_FIELDS: Array<{ key: ThresholdKey; label: string; help: string; max: number }> = [
  { key: 'softPct', label: 'Soft threshold (%)', help: 'Worker crosses this: checkpoint directive for a compact.', max: 100 },
  { key: 'leadSoftPct', label: 'Lead soft threshold (%)', help: 'Same directive for the workspace lead.', max: 100 },
  { key: 'hardPct', label: 'Hard threshold (%)', help: 'Directive delivery overrides busy-pane guards; must be above both soft thresholds.', max: 100 },
  { key: 'cooldownMinutes', label: 'Cooldown (minutes)', help: 'An unanswered cycle is replaced only after this long.', max: 1440 },
  { key: 'boundaryClearPct', label: 'Boundary clear threshold (%)', help: 'At a task boundary above this the directive is for a clear instead.', max: 100 },
  { key: 'waitingCompactPct', label: 'Waiting-task compact threshold (%)', help: 'While a contributed task awaits review, QA, findings or rework, compact waits until this; clear waits for completion.', max: 100 }
]

const FIELD_KEYS: Array<keyof ContextPolicyFieldsDraft> = ['mode', 'hardWallRecovery', 'softPct', 'leadSoftPct', 'hardPct', 'cooldownMinutes', 'boundaryClearPct', 'waitingCompactPct']

function fieldsDraft(values: Partial<ContextPolicyValues>): ContextPolicyFieldsDraft {
  const out = {} as ContextPolicyFieldsDraft
  for (const key of FIELD_KEYS) out[key] = values[key] === undefined ? '' : String(values[key])
  return out
}

export function draftFromPolicy(policy: ContextPolicyView['policy']): ContextPolicyDraft {
  const families = {} as ContextPolicyDraft['families']
  for (const family of CONTEXT_POLICY_FAMILIES) families[family] = fieldsDraft(policy.families?.[family] ?? {})
  return { workspace: fieldsDraft(policy), families }
}

function patchFields(
  draft: ContextPolicyFieldsDraft,
  prefix: string,
  required: boolean,
  errors: Record<string, string>
): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (draft.mode) patch.mode = draft.mode
  else if (required) errors[`${prefix}mode`] = 'Mode is required.'
  else patch.mode = null
  if (draft.hardWallRecovery) patch.hardWallRecovery = draft.hardWallRecovery === 'true'
  else if (!required) patch.hardWallRecovery = null
  for (const field of CONTEXT_POLICY_FIELDS) {
    const text = draft[field.key].trim()
    if (!text) {
      if (required) errors[`${prefix}${field.key}`] = `${field.label} is required.`
      else patch[field.key] = null
      continue
    }
    const value = Number(text)
    if (!Number.isFinite(value)) {
      errors[`${prefix}${field.key}`] = `${field.label} must be a number.`
      continue
    }
    patch[field.key] = value
  }
  return patch
}

/**
 * Turns the form draft into the API patch. Numbers are sent as numbers so the server's integer
 * and range checks are the ones that decide; anything that is not a number at all is reported
 * here so the operator sees the field, not a generic HTTP error. A family left entirely blank is
 * sent as null, which removes its override so it inherits the workspace default again; a blank
 * field in an overridden family is sent as null, which returns that field alone to inheritance.
 */
export function patchFromDraft(draft: ContextPolicyDraft): { patch?: Record<string, unknown>; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const patch = patchFields(draft.workspace, '', true, errors)
  const families: Record<string, unknown> = {}
  for (const family of CONTEXT_POLICY_FAMILIES) {
    const override = patchFields(draft.families[family], `families.${family}.`, false, errors)
    families[family] = Object.values(override).some((value) => value !== null) ? override : null
  }
  patch.families = families
  return Object.keys(errors).length > 0 ? { errors } : { patch, errors }
}

function modeLabel(mode: string): string {
  return CONTEXT_LIFECYCLE_MODE_OPTIONS.find((option) => option.value === mode)?.label ?? mode
}

interface FormProps {
  view: ContextPolicyView
  draft: ContextPolicyDraft
  errors: Record<string, string>
  busy: boolean
  message?: string | null
  onChange: (next: ContextPolicyDraft) => void
  onSave: () => void
  onReset: () => void
}

function FieldError({ id, error, help }: { id: string; error?: string; help: string }) {
  return error
    ? <span id={`${id}-error`} className="danger-text" role="alert">{error}</span>
    : <span id={`${id}-help`} className="muted">{help}</span>
}

/** Presentational form; the container below owns loading and saving so this stays renderable in tests. */
export function ContextPolicyForm({ view, draft, errors, busy, message, onChange, onSave, onReset }: FormProps) {
  const ws = draft.workspace
  const setWorkspace = (key: keyof ContextPolicyFieldsDraft, value: string) => onChange({ ...draft, workspace: { ...ws, [key]: value } })
  const setFamily = (family: ContextPolicyFamily, key: keyof ContextPolicyFieldsDraft, value: string) =>
    onChange({ ...draft, families: { ...draft.families, [family]: { ...draft.families[family], [key]: value } } })
  const idBase = `context-policy-${view.workspaceId}`
  const modeHelp = CONTEXT_LIFECYCLE_MODE_OPTIONS.find((option) => option.value === ws.mode)?.help ?? ''
  // One family's overrides at a time; the others stay mounted, so a draft survives switching.
  const [familyTab, setFamilyTab] = useState<ContextPolicyFamily>(CONTEXT_POLICY_FAMILIES[0])
  const focusFamilyTab = (family: ContextPolicyFamily) => {
    setFamilyTab(family)
    document.getElementById(`${idBase}-${family}-tab`)?.focus()
  }
  // A rejected save must never leave its error inside a hidden family panel: mark the families
  // that have errors, open the first one, and list every error in a visible summary.
  const familiesWithErrors = CONTEXT_POLICY_FAMILIES.filter((family) =>
    Object.keys(errors).some((key) => key === `families.${family}` || key.startsWith(`families.${family}.`)))
  const fieldErrors = Object.entries(errors).filter(([key, message]) => key !== 'policy' && Boolean(message))
  useEffect(() => {
    if (familiesWithErrors.length > 0 && !familiesWithErrors.includes(familyTab)) setFamilyTab(familiesWithErrors[0])
  }, [errors])
  const revealError = (key: string) => {
    const [, family, field] = key.match(/^families\.([a-z]+)(?:\.(.+))?$/) || []
    if (family && (CONTEXT_POLICY_FAMILIES as readonly string[]).includes(family)) {
      setFamilyTab(family as ContextPolicyFamily)
      window.setTimeout(() => document.getElementById(`${idBase}-${family}-${field || 'mode'}`)?.focus(), 0)
      return
    }
    document.getElementById(`${idBase}-${key}`)?.focus()
  }
  const errorLabel = (key: string) => {
    const [, family, field] = key.match(/^families\.([a-z]+)(?:\.(.+))?$/) || [undefined, undefined, key]
    const name = field === 'mode' ? 'Mode'
      : field === 'hardWallRecovery' ? 'Hard-wall recovery'
        : CONTEXT_POLICY_FIELDS.find((entry) => entry.key === field)?.label ?? field ?? key
    return family ? `${family}: ${name}` : name
  }

  return (
    <form
      className="context-policy-form"
      aria-label={`Context policy for ${view.workspaceId}`}
      // Fields can sit in a hidden family panel, where the browser's own constraint check would
      // block Save with nothing to point at; the form's validation reports every error visibly.
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        onSave()
      }}
    >
      <p className="muted">
        Source: <code>{view.source === 'workspace' ? 'workspace override' : 'product defaults'}</code>
        {' · '}applies on the next idle-wake tick, no restart.
      </p>

      <fieldset className="context-policy-default">
        <legend>Workspace default</legend>
        <div className="context-policy-grid">
          <div className="context-policy-field">
            <label htmlFor={`${idBase}-mode`}>Lifecycle mode</label>
            <select
              id={`${idBase}-mode`}
              value={ws.mode}
              disabled={busy}
              aria-invalid={errors.mode ? true : undefined}
              aria-describedby={errors.mode ? `${idBase}-mode-error` : `${idBase}-mode-help`}
              onChange={(event) => setWorkspace('mode', event.target.value)}
            >
              {CONTEXT_LIFECYCLE_MODE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            <FieldError id={`${idBase}-mode`} error={errors.mode} help={`${modeHelp} Default ${modeLabel(view.defaults.mode)}.`} />
          </div>
          <div className="context-policy-field">
            <label className="context-policy-toggle">
              <input
                type="checkbox"
                checked={ws.hardWallRecovery === 'true'}
                disabled={busy || ws.mode === 'disabled'}
                onChange={(event) => setWorkspace('hardWallRecovery', event.target.checked ? 'true' : 'false')}
              />
              {' '}Hard-wall emergency recovery
            </label>
            <span className="muted">
              A pane already stalled at its context limit cannot checkpoint. When on, advisory mode still drives the recovery compact there; automatic always does; disabled never does.
            </span>
          </div>
        </div>
        {ws.mode === 'disabled' && (
          <p className="context-policy-disabled-note" role="status">
            Disabled: no directives, commands or operator items for families that inherit this. Context usage stays visible and ordinary task wakes continue.
          </p>
        )}
        <div className="context-policy-grid">
          {CONTEXT_POLICY_FIELDS.map((field) => {
            const id = `${idBase}-${field.key}`
            const error = errors[field.key]
            return (
              <div className="context-policy-field" key={field.key}>
                <span className="setting-with-info">
                  <label htmlFor={id}>{field.label}</label>
                  <SettingInfo help={TIMING_HELP[field.key]} />
                </span>
                <input
                  id={id}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={field.max}
                  step={1}
                  value={ws[field.key]}
                  disabled={busy}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? `${id}-error` : `${id}-help`}
                  onChange={(event) => setWorkspace(field.key, event.target.value)}
                />
                <FieldError id={id} error={error} help={`${field.help} Default ${view.defaults[field.key]}.`} />
              </div>
            )
          })}
        </div>
      </fieldset>

      <fieldset className="context-policy-families">
        <legend>Per-family overrides</legend>
        <p className="muted">Leave a field blank to inherit the family's product preset where one exists, otherwise the workspace default. The effective value is shown under each field.</p>
        <div className="context-policy-family-tabs" role="tablist" aria-label="Agent family">
          {CONTEXT_POLICY_FAMILIES.map((family, index) => {
            const overridden = Object.values(draft.families[family]).some((value) => value !== '')
            return (
              <button
                key={family}
                type="button"
                role="tab"
                id={`${idBase}-${family}-tab`}
                aria-selected={familyTab === family}
                aria-controls={`${idBase}-${family}-panel`}
                tabIndex={familyTab === family ? 0 : -1}
                className="secondary"
                onClick={() => setFamilyTab(family)}
                onKeyDown={(event) => {
                  const last = CONTEXT_POLICY_FAMILIES.length - 1
                  const next = event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
                    : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
                      : event.key === 'Home' ? 0
                        : event.key === 'End' ? last
                          : -1
                  if (next < 0) return
                  event.preventDefault()
                  focusFamilyTab(CONTEXT_POLICY_FAMILIES[next])
                }}
              >
                {family}
                {familiesWithErrors.includes(family)
                  ? <span className="context-policy-family-error"> · has errors</span>
                  : overridden && <span className="context-policy-family-marker"> · overridden</span>}
              </button>
            )
          })}
        </div>
        {CONTEXT_POLICY_FAMILIES.map((family) => {
          const fd = draft.families[family]
          const effective = view.effective[family]
          const capability = view.commandCapabilities[family]
          const drivable = [capability.compact ? '/compact' : null, capability.clear ? '/clear' : null].filter(Boolean)
          const preset: Partial<ContextPolicyValues> = view.familyPresets?.[family] ?? {}
          const familyId = `${idBase}-${family}`
          const prefix = `families.${family}.`
          return (
            <div
              className="context-policy-family"
              key={family}
              data-family={family}
              role="tabpanel"
              id={`${idBase}-${family}-panel`}
              aria-labelledby={`${idBase}-${family}-tab`}
              hidden={familyTab !== family}
            >
              <p className="muted context-policy-capability">
                {drivable.length > 0
                  ? `Automatic mode can drive ${drivable.join(' and ')} for this family.`
                  : 'No command is allowlisted for this family: automatic mode leaves the compact or clear to the operator.'}
              </p>
              <div className="context-policy-grid">
                <div className="context-policy-field">
                  <label htmlFor={`${familyId}-mode`}>Mode</label>
                  <select
                    id={`${familyId}-mode`}
                    value={fd.mode}
                    disabled={busy}
                    aria-invalid={errors[`${prefix}mode`] ? true : undefined}
                    onChange={(event) => setFamily(family, 'mode', event.target.value)}
                  >
                    <option value="">Inherit ({modeLabel(ws.mode)})</option>
                    {CONTEXT_LIFECYCLE_MODE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                  <FieldError id={`${familyId}-mode`} error={errors[`${prefix}mode`]} help={`Effective: ${modeLabel(effective.mode)}.`} />
                </div>
                <div className="context-policy-field">
                  <label htmlFor={`${familyId}-hardWallRecovery`}>Hard-wall recovery</label>
                  <select
                    id={`${familyId}-hardWallRecovery`}
                    value={fd.hardWallRecovery}
                    disabled={busy}
                    onChange={(event) => setFamily(family, 'hardWallRecovery', event.target.value)}
                  >
                    <option value="">Inherit ({ws.hardWallRecovery === 'true' ? 'on' : 'off'})</option>
                    <option value="true">On</option>
                    <option value="false">Off</option>
                  </select>
                  <FieldError id={`${familyId}-hardWallRecovery`} error={errors[`${prefix}hardWallRecovery`]} help={`Effective: ${effective.hardWallRecovery ? 'on' : 'off'}.`} />
                </div>
                {CONTEXT_POLICY_FIELDS.map((field) => {
                  const id = `${familyId}-${field.key}`
                  const error = errors[`${prefix}${field.key}`]
                  return (
                    <div className="context-policy-field" key={field.key}>
                      <label htmlFor={id}>{field.label}</label>
                      <input
                        id={id}
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={field.max}
                        step={1}
                        value={fd[field.key]}
                        placeholder={preset[field.key] !== undefined ? String(preset[field.key]) : ws[field.key]}
                        disabled={busy}
                        aria-invalid={error ? true : undefined}
                        aria-describedby={error ? `${id}-error` : `${id}-help`}
                        onChange={(event) => setFamily(family, field.key, event.target.value)}
                      />
                      <FieldError id={id} error={error} help={`Effective ${effective[field.key]}${preset[field.key] !== undefined && fd[field.key] === '' ? ` (${family} preset)` : ''}.`} />
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
      </fieldset>

      {errors.policy && <p className="danger-text" role="alert">{errors.policy}</p>}
      {fieldErrors.length > 0 && (
        <div className="context-policy-error-summary danger-text" role="alert">
          <p>{fieldErrors.length === 1 ? 'Fix this field before saving:' : `Fix these ${fieldErrors.length} fields before saving:`}</p>
          <ul>
            {fieldErrors.map(([key, message]) => (
              <li key={key}>
                <button type="button" className="link-button" onClick={() => revealError(key)}>{errorLabel(key)}</button>
                {' '}{message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {message && <p className="muted" role="status">{message}</p>}
      <div className="button-row">
        <button type="submit" disabled={busy} aria-busy={busy}>{busy ? 'Saving...' : 'Save context policy'}</button>
        <button type="button" className="secondary" disabled={busy} onClick={onReset}>Reset to loaded values</button>
      </div>
    </form>
  )
}

export interface ContextLifecycleCycleRow {
  id: string
  agentId: string
  /** The agent's callsign when the runtime still knows it. */
  agentDisplayName?: string
  displayName?: string
  tmuxPaneId?: string
  family: string
  action: 'compact' | 'clear'
  status: string
  pct: number
  issuedAt: string
  acknowledgedAt?: string
  lastOutcome?: string
}

const LIFECYCLE_OUTCOME_KINDS: Record<string, string> = {
  directive_delivered: 'Directive delivered',
  deferred: 'Deferred',
  awaiting_operator: 'Waiting for the operator'
}

const LIFECYCLE_OUTCOME_REASONS: Record<string, string> = {
  target_busy_agent_work_visible: 'the agent was busy',
  prompt_insertion_unverified: 'delivery not confirmed',
  advisory_mode: 'advisory mode, run it yourself'
}

/** A lifecycle outcome code such as `deferred:target_busy_agent_work_visible`, in words. */
export function describeLifecycleOutcome(outcome: string | undefined): string {
  if (!outcome) return '—'
  const [kind, ...rest] = outcome.split(':')
  const reason = rest.join(':')
  const kindText = LIFECYCLE_OUTCOME_KINDS[kind] || kind.replace(/_/g, ' ')
  if (!reason) return kindText
  return `${kindText} (${LIFECYCLE_OUTCOME_REASONS[reason] || reason.replace(/_/g, ' ')})`
}

/** Open cycles with the three dispositions; complete only once there is a checkpoint to stand on. */
export function ContextLifecycleCycles({ cycles, busy, onResolve }: {
  cycles: ContextLifecycleCycleRow[]
  busy: boolean
  onResolve: (cycleId: string, resolution: 'retry' | 'retire' | 'complete') => void
}) {
  if (cycles.length === 0) return <p className="muted">No open lifecycle cycles.</p>
  return (
    <div className="context-lifecycle-scroll" role="region" aria-label="Open lifecycle cycles" tabIndex={0}>
      <table className="context-lifecycle-cycles">
        <thead>
          <tr><th>Agent</th><th>Pane</th><th>Action</th><th>Status</th><th>Usage</th><th>Last outcome</th><th><span className="visually-hidden">Actions</span></th></tr>
        </thead>
        <tbody>
          {cycles.map((cycle) => (
            <tr key={cycle.id}>
              <td><AgentName id={cycle.agentId} displayName={cycle.agentDisplayName || cycle.displayName} /> <span className="muted">({cycle.family})</span></td>
              <td>{cycle.tmuxPaneId ?? '—'}</td>
              <td>/{cycle.action}</td>
              <td>{cycle.status.replace(/_/g, ' ')}</td>
              <td>{Math.round(cycle.pct)}%</td>
              <td className="muted" title={cycle.lastOutcome}>{outcomeLabel(cycle.lastOutcome)}</td>
              <td className="button-row">
                {cycle.status !== 'pending' && (
                  <button type="button" disabled={busy} onClick={() => onResolve(cycle.id, 'complete')}>Mark done</button>
                )}
                <button type="button" className="secondary" disabled={busy} onClick={() => onResolve(cycle.id, 'retry')}>Retry</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => onResolve(cycle.id, 'retire')}>Retire</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

interface PanelProps {
  namespace?: string
  workspaces: Array<{ id: string; title: string }>
  workspacesState: WorkspaceListState
  selectedWorkspaceId?: string
}

interface BulkPolicySummary {
  namespace: string
  revision: string
  count: number
  inactiveCount: number
  uniformMode: ContextLifecycleMode | null
  mixed: boolean
  targets: Array<{ id: string; status: string; effective: Record<ContextPolicyFamily, ContextLifecycleMode> | null; error: string | null }>
}

interface BulkPolicyResult {
  namespace: string
  outcome: 'complete' | 'partial' | 'preflight_failed'
  count: number
  error?: string
  results: Array<{ id: string; outcome: string; writeState: string; stage?: string; error?: string }>
}

const BULK_MODE_LABELS: Record<ContextLifecycleMode, string> = { automatic: 'Automatic', advisory: 'Manual', disabled: 'Off' }

export function ContextPolicyPanel({ namespace = 'work', workspaces, workspacesState, selectedWorkspaceId }: PanelProps) {
  const [workspaceId, setWorkspaceId] = useState<string>(selectedWorkspaceId || '')
  const [view, setView] = useState<ContextPolicyView | null>(null)
  const [draft, setDraft] = useState<ContextPolicyDraft | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [cycles, setCycles] = useState<ContextLifecycleCycleRow[]>([])
  const [cyclesWorkspaceId, setCyclesWorkspaceId] = useState('')
  const [cycleError, setCycleError] = useState<string | null>(null)
  const [bulkSummary, setBulkSummary] = useState<BulkPolicySummary | null>(null)
  const [bulkMode, setBulkMode] = useState<ContextLifecycleMode>('advisory')
  const [bulkError, setBulkError] = useState<string | null>(null)
  const [bulkResult, setBulkResult] = useState<BulkPolicyResult | null>(null)
  const [bulkLoading, setBulkLoading] = useState(false)
  const [mutationPending, setMutationPending] = useState(false)
  const [editorStale, setEditorStale] = useState(false)
  const mutationLock = useRef<symbol | null>(null)
  const bulkGeneration = useRef(0)
  const namespaceRef = useRef(namespace)
  const draftRef = useRef(draft)
  const viewRef = useRef(view)
  // Refs close the same-turn window before React renders disabled controls.
  draftRef.current = draft
  viewRef.current = view
  const dirty = () => Boolean(draftRef.current && viewRef.current &&
    JSON.stringify(draftRef.current) !== JSON.stringify(draftFromPolicy(viewRef.current.policy)))
  const acquireMutation = () => {
    if (mutationLock.current) return null
    const token = Symbol('context-policy-mutation')
    mutationLock.current = token
    setMutationPending(true)
    return token
  }
  const releaseMutation = (token: symbol) => {
    if (mutationLock.current !== token) return
    mutationLock.current = null
    setMutationPending(false)
  }

  const targetAvailable = Boolean(workspaceId && workspaces.some((ws) => ws.id === workspaceId))
  const currentTarget = useRef(workspaceId)
  const cycleGeneration = useRef(0)
  const targetState = useRef({ namespace, workspaceId, available: targetAvailable, generation: 0 })
  const mutationGeneration = useRef(0)
  const currentAvailable = useRef(targetAvailable)
  useLayoutEffect(() => {
    const previous = targetState.current
    if (previous.namespace !== namespace || previous.workspaceId !== workspaceId || previous.available !== targetAvailable) {
      targetState.current = { namespace, workspaceId, available: targetAvailable, generation: previous.generation + 1 }
    }
    namespaceRef.current = namespace
    currentTarget.current = workspaceId
    currentAvailable.current = targetAvailable
  }, [namespace, workspaceId, targetAvailable])

  const loadBulk = useCallback(async () => {
    const origin = namespace
    const generation = ++bulkGeneration.current
    const current = () => namespaceRef.current === origin && generation === bulkGeneration.current
    setBulkLoading(true)
    setBulkSummary(null)
    try {
      const loaded = await fetchJson<BulkPolicySummary>(`/api/admin/workspaces/context-policy/bulk?namespace=${encodeURIComponent(origin)}`)
      if (!current()) return
      if (loaded.namespace !== origin || !Array.isArray(loaded.targets) || !/^[a-f0-9]{64}$/.test(loaded.revision)) throw new Error('Bulk summary is unavailable or belongs to another namespace.')
      setBulkSummary(loaded)
      setBulkError(null)
    } catch (error) {
      if (current()) setBulkError(`Bulk mode unavailable. ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (current()) setBulkLoading(false)
    }
  }, [namespace])

  useEffect(() => {
    setBulkResult(null)
    setBulkError(null)
    void loadBulk()
    return () => { bulkGeneration.current += 1 }
  }, [loadBulk])

  const loadCycles = useCallback(async (id: string) => {
    if (currentTarget.current !== id || !currentAvailable.current) return
    const generation = ++cycleGeneration.current
    const targetGeneration = targetState.current.generation
    const current = () => generation === cycleGeneration.current && targetGeneration === targetState.current.generation && currentTarget.current === id && currentAvailable.current
    try {
      const loaded = await fetchJson<{ cycles: ContextLifecycleCycleRow[] }>(`/api/context-lifecycle?workspaceId=${encodeURIComponent(id)}&namespace=${encodeURIComponent(namespaceRef.current)}`)
      if (!current()) return
      setCycles(loaded.cycles)
      setCyclesWorkspaceId(id)
      setCycleError(null)
    } catch (err) {
      if (!current()) return
      setCycleError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    cycleGeneration.current += 1
    setCycles([])
    setCyclesWorkspaceId('')
    setCycleError(null)
    setView(null)
    setDraft(null)
    setErrors({})
    setMessage(null)
    setEditorStale(false)
    if (!workspaceId || !targetAvailable) { setBusy(false); return }
    let cancelled = false
    const targetGeneration = targetState.current.generation
    const current = () => !cancelled && targetGeneration === targetState.current.generation
    setBusy(true)
    setErrors({})
    setMessage(null)
    fetchJson<ContextPolicyView>(`/api/admin/workspaces/context-policy?workspaceId=${encodeURIComponent(workspaceId)}&namespace=${encodeURIComponent(namespace)}`)
      .then((loaded) => {
        if (!current()) return
        if (loaded.workspaceId !== workspaceId) throw new Error('Loaded context policy does not match the selected workspace.')
        setView(loaded)
        setDraft(draftFromPolicy(loaded.policy))
      })
      .catch((err) => {
        if (!current()) return
        setErrors({ policy: err instanceof Error ? err.message : String(err) })
      })
      .finally(() => {
        if (current()) setBusy(false)
      })
    void loadCycles(workspaceId)
    return () => {
      cancelled = true
      cycleGeneration.current += 1
    }
  }, [namespace, workspaceId, targetAvailable, loadCycles])

  const reloadSelectedPolicy = async () => {
    if (!currentAvailable.current || !currentTarget.current) { setEditorStale(false); return }
    const id = currentTarget.current
    const origin = namespaceRef.current
    const generation = targetState.current.generation
    const beforeDraft = JSON.stringify(draftRef.current)
    const current = () => targetState.current.generation === generation && namespaceRef.current === origin && currentTarget.current === id && currentAvailable.current
    if (dirty()) throw new Error('Unsaved edits retained. Discard them explicitly before reloading the selected policy.')
    setEditorStale(true)
    const loaded = await fetchJson<ContextPolicyView>(`/api/admin/workspaces/context-policy?workspaceId=${encodeURIComponent(id)}&namespace=${encodeURIComponent(origin)}`)
    if (!current()) throw new Error('Selected scope changed during reconciliation. Reload the selected policy.')
    if (loaded.workspaceId !== id || JSON.stringify(draftRef.current) !== beforeDraft || dirty()) throw new Error('Selected policy changed during reconciliation; the draft was retained.')
    setView(loaded)
    setDraft(draftFromPolicy(loaded.policy))
    setEditorStale(false)
  }

  const applyBulk = async () => {
    if (!bulkSummary || bulkSummary.namespace !== namespace || !bulkSummary.count || bulkLoading || busy || editorStale || dirty() || mutationLock.current) return
    const token = acquireMutation()
    if (!token) return
    const origin = namespace
    const current = () => namespaceRef.current === origin
    const expectedRevision = bulkSummary.revision
    setBulkSummary(null) // Never reuse a revision after a mutation attempt.
    setBulkResult(null)
    setBulkError(null)
    setEditorStale(true)
    try {
      const result = await fetchJson<BulkPolicyResult>(`/api/admin/workspaces/context-policy/bulk?namespace=${encodeURIComponent(origin)}`, {
        method: 'POST', headers: { 'x-operator-authority': 'true' }, body: { mode: bulkMode, expectedRevision }
      })
      if (!current()) return
      if (result.namespace !== origin || !Array.isArray(result.results)) throw new Error('Bulk response scope is invalid; outcome unknown.')
      setBulkResult(result)
      await reloadSelectedPolicy()
      await loadBulk()
    } catch (error) {
      if (current()) setBulkError(`Outcome needs reconciliation. ${error instanceof Error ? error.message : String(error)} No automatic retry; refresh read-only before another Apply.`)
    } finally {
      // A namespace change must not let a newly loaded editor adopt an in-flight snapshot.
      if (!current()) setEditorStale(true)
      releaseMutation(token)
    }
  }

  const reconcileSelected = async () => {
    const token = acquireMutation()
    if (!token) return
    try { await reloadSelectedPolicy() }
    catch (error) { setErrors({ policy: String(error) }) }
    finally { releaseMutation(token) }
  }

  const save = async () => {
    if (!view || !draft || !targetAvailable || view.workspaceId !== workspaceId || busy || editorStale || mutationLock.current) return
    const { patch, errors: draftErrors } = patchFromDraft(draft)
    if (!patch) {
      setErrors(draftErrors)
      return
    }
    const token = acquireMutation()
    if (!token) return
    const operation = ++mutationGeneration.current
    const targetGeneration = targetState.current.generation
    const current = () => mutationGeneration.current === operation && targetState.current.generation === targetGeneration && currentTarget.current === workspaceId && currentAvailable.current
    setBusy(true)
    setErrors({})
    setMessage(null)
    try {
      const saved = await fetchJson<ContextPolicyView>(`/api/admin/workspaces/context-policy?namespace=${encodeURIComponent(namespace)}`, {
        method: 'POST',
        body: { workspaceId: view.workspaceId, policy: patch }
      })
      if (!current()) return
      if (saved.workspaceId !== workspaceId) throw new Error('Saved context policy response does not match the selected workspace.')
      setView(saved)
      setDraft(draftFromPolicy(saved.policy))
      setMessage('Saved. The runtime applies it on the next idle-wake tick.')
      void loadBulk()
    } catch (err) {
      if (current()) {
        const text = err instanceof Error ? err.message : String(err)
        setErrors(parseServerErrors(text))
      }
    } finally {
      if (current()) setBusy(false)
      releaseMutation(token)
    }
  }

  const resolve = async (cycleId: string, resolution: 'retry' | 'retire' | 'complete') => {
    if (busy || !targetAvailable || cyclesWorkspaceId !== workspaceId || mutationLock.current) return
    const token = acquireMutation()
    if (!token) return
    const operation = ++mutationGeneration.current
    const targetGeneration = targetState.current.generation
    const current = () => mutationGeneration.current === operation && targetState.current.generation === targetGeneration && currentTarget.current === workspaceId && currentAvailable.current
    setBusy(true)
    try {
      await fetchJson(`/api/context-lifecycle/resolve?namespace=${encodeURIComponent(namespace)}`, {
        method: 'POST',
        headers: { 'x-operator-authority': 'true' },
        body: { workspaceId, cycleId, resolution }
      })
      if (current()) await loadCycles(workspaceId)
    } catch (err) {
      if (current()) setCycleError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) setBusy(false)
      releaseMutation(token)
    }
  }

  return (
    <section className="context-policy-panel" aria-labelledby="context-policy-heading">
      <h3 id="context-policy-heading">Context policy</h3>
      <section aria-labelledby="bulk-context-policy-heading">
        <h4 id="bulk-context-policy-heading">Apply context mode to all workspaces</h4>
        <p>Namespace: <code>{namespace}</code>. All groups and statuses, including paused and archived workspaces. Future workspaces are not overridden.</p>
        <p role="status">{bulkLoading ? 'Loading bulk summary…' : bulkSummary?.namespace === namespace
          ? `${bulkSummary.count} workspaces (${bulkSummary.inactiveCount} inactive). Current: ${bulkSummary.uniformMode ? BULK_MODE_LABELS[bulkSummary.uniformMode] : bulkSummary.mixed ? 'Mixed' : 'Unavailable'}.`
          : 'Bulk summary unavailable. Individual editing remains available.'}</p>
        <label htmlFor="bulk-context-mode">Mode for all workspaces</label>{' '}
        <select id="bulk-context-mode" value={bulkMode} disabled={mutationPending} onChange={event => setBulkMode(event.target.value as ContextLifecycleMode)}>
          {(['automatic', 'advisory', 'disabled'] as const).map(mode => <option key={mode} value={mode}>{BULK_MODE_LABELS[mode]}</option>)}
        </select>{' '}
        <button type="button" disabled={mutationPending || busy || editorStale || bulkLoading || dirty() || !bulkSummary || bulkSummary.namespace !== namespace || !bulkSummary.count} onClick={() => void applyBulk()}>
          Apply {BULK_MODE_LABELS[bulkMode]} to {bulkSummary?.namespace === namespace ? bulkSummary.count : 0} workspaces
        </button>{' '}
        <button type="button" className="secondary" disabled={mutationPending || bulkLoading} onClick={() => { void loadBulk() }}>Refresh summary</button>
        <p className="muted">Replaces existing explicit family modes; preserves thresholds and hard-wall flags. Manual leaves ordinary resets to the operator; an enabled hard-wall emergency recovery can still act. Off suppresses lifecycle handling. Automatic still requires the issued cycle's authority and family allowlist; already dispatched commands cannot be undone.</p>
        {dirty() && <p role="status">Save or explicitly discard individual edits before bulk Apply.</p>}
        {bulkError && <p role="alert">{bulkError}</p>}
        {bulkResult && bulkResult.namespace === namespace && <div role="status">
          <p>{bulkResult.outcome === 'complete' && !bulkError && !editorStale && !mutationPending ? `Applied to all ${bulkResult.count} workspaces (including unchanged rows).` : 'Bulk apply is incomplete or needs reconciliation.'} {bulkResult.error}</p>
          <ul>{bulkResult.results.map(row => <li key={row.id}>{row.id}: {row.outcome}, write {row.writeState}{row.stage ? ` (${row.stage})` : ''}{row.error ? ` — ${row.error}` : ''}</li>)}</ul>
        </div>}
      </section>
      <p className="muted">Per-workspace and per-family control of checkpoint, compact and clear lifecycle handling. The target below is independent after selection; global scope: {selectedWorkspaceId || 'all workspaces'}.</p>
      <div className="form-grid">
        <label htmlFor="context-policy-workspace">Workspace:</label>
        <select id="context-policy-workspace" value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)} disabled={busy || mutationPending}>
          <option value="">— select workspace —</option>
          {workspaceId && !targetAvailable && <option value={workspaceId}>Unavailable workspace ({workspaceId})</option>}
          {workspaces.map((ws) => <option key={ws.id} value={ws.id}>{ws.title} ({ws.id})</option>)}
        </select>
      </div>
      <WorkspaceListNotice state={workspacesState} count={workspaces.length} />
      {workspaceId && !targetAvailable && workspacesState === 'ready' && <p role="alert">The selected workspace is unavailable. Select an available workspace.</p>}
      {view && draft && targetAvailable && view.workspaceId === workspaceId && (
        <ContextPolicyForm
          view={view}
          draft={draft}
          errors={errors}
          busy={busy || mutationPending || editorStale}
          message={message}
          onChange={(next) => { if (!mutationLock.current) { draftRef.current = next; setDraft(next) } }}
          onSave={() => void save()}
          onReset={() => {
            if (mutationLock.current) return
            draftRef.current = draftFromPolicy(view.policy)
            setDraft(draftFromPolicy(view.policy))
            setErrors({})
            setMessage(null)
          }}
        />
      )}
      {!view && errors.policy && <p className="danger-text" role="alert">{errors.policy}</p>}
      {editorStale && <p role="alert">The selected policy needs read-only reconciliation. Individual Save is blocked. {dirty() && view && <button type="button" disabled={mutationPending} onClick={() => { draftRef.current = draftFromPolicy(view.policy); setDraft(draftRef.current) }}>Discard individual edits</button>}{' '}<button type="button" disabled={mutationPending || busy || dirty()} onClick={() => { void reconcileSelected() }}>Reload selected policy</button></p>}
      {workspaceId && targetAvailable && (
        <section className="context-lifecycle-section" aria-labelledby="context-lifecycle-heading">
          <h4 id="context-lifecycle-heading">Open lifecycle cycles</h4>
          {cycleError && <p className="danger-text" role="alert">{cycleError}</p>}
          <ContextLifecycleCycles cycles={cyclesWorkspaceId === workspaceId ? cycles : []} busy={busy || mutationPending} onResolve={(id, resolution) => void resolve(id, resolution)} />
        </section>
      )}
    </section>
  )
}

/**
 * The server answers a rejected save with "Invalid context policy: <messages>" where each message
 * starts with its field name, including the families.<family>. prefix for an override. Mapping them
 * back onto the fields keeps the error next to the input.
 */
export function parseServerErrors(message: string): Record<string, string> {
  const body = message.replace(/^Invalid context policy:\s*/, '')
  const keys = ['mode', 'hardWallRecovery', ...CONTEXT_POLICY_FIELDS.map((field) => field.key)].join('|')
  const families = CONTEXT_POLICY_FAMILIES.join('|')
  // A message begins with the field it is about; a field named later in the sentence ("must be
  // greater than softPct") is only its explanation, so split at sentence starts, not at mentions.
  const fieldStart = new RegExp(`^((?:families\\.(?:${families})\\.)?(?:${keys}))\\b`)
  const out: Record<string, string> = {}
  for (const sentence of body.split(new RegExp(`(?<=\\.)\\s+(?=(?:families\\.)?[a-zA-Z])`))) {
    const match = sentence.match(fieldStart)
    if (match && !out[match[1]]) out[match[1]] = sentence.trim()
  }
  if (Object.keys(out).length === 0) out.policy = message
  return out
}
