import { z } from 'zod'
import type { RuntimeLogger } from '../runtime/logger.js'
import type { AgentInstanceRecord } from './agents-service.js'
import { readStringValue } from './metadata-utils.js'
import { resolveLastActingAgentId } from './task-stage-routing.js'
import type { TaskStatus } from '../tasks/status.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'
import { TERMINAL_BINDING_STALE_WINDOW_MS } from './sessions.js'
import {
  buildUsageBaseline,
  evaluateUsageRelief,
  usageModelHash,
  usageReliefWatermarkMs,
  usageSampleIsCalibrated,
  type ContextUsageBaseline,
  type ContextUsageReliefState
} from './context-usage-relief.js'
import { resolveClaudeWindow, type StoredContextUsage } from './context-measurement.js'
import { codexUsageEvidenceAtMs } from './context-current-usage.js'
import type { WorkspaceRecord } from './workspaces.js'

// Pillar 2 Slice 5: runtime auto-compact POLICY. The runtime watches each live
// agent's context-usage pct (Slice 4, on the binding row) and drives an
// agent-mediated `codorq-compact:` directive before context degrades. Decision D2:
// the text directive is PRIMARY; direct command injection is Slice-6 escalation.
// Measurement-only stays untouched; this module only DECIDES + formats — the caller
// wires injection/alert/telemetry via deps so all policy logic stays here.

// Operator calibration (2026-08-05, task b6245160): compact must target ~10% remaining, not
// ~45%. The old 55/75 pair fired while an agent still had a third of its window left and
// interrupted work that would have finished; the operator's instruction is "agents should
// finish their tasks first". softPct leaves one graceful checkpoint (capture_checkpoint +
// memory_post_status + /compact) between the directive and the hard threshold: at ~200k that
// is ~20k tokens of runway, more than a checkpoint costs. leadSoftPct stays 10 points below
// softPct because lead sessions are the long ones and a lead that walls takes the whole
// workspace's routing with it.
// boundaryClearPct is deliberately far below softPct (task 335608b6): a pane at a task
// boundary should CLEAR, not compact. A clear costs nothing — no summarization model call, no
// lossy 6-8k prose summary carried forward, and no restore of every skill body the pane ever
// invoked — while a compact pays all three and still lands at 66-70k. It is only safe at a
// boundary, where the conversation holds nothing that is not already durable in Codorq, so the
// low threshold is coupled to the boundary predicate and must never be applied mid-task. It is
// also a floor, not just a trigger: below it the runtime recommends nothing, because a clear
// invalidates the pane's prompt cache and a pane holding 25-30k has nothing worth reclaiming.
// Product default moved to 60/60 (task 613efd11): the operator ran the codorq-runtime workspace at
// 60 as an override first, and the runway it leaves (a checkpoint plus a compact well before the
// hard wall) is what the fleet actually needed.
//
// `mode` is the operator's choice of how far Codorq goes (task ecf52da7):
// - disabled: nothing. No directive, cycle, command or operator item; usage stays visible.
// - advisory: the agent is asked to checkpoint and acknowledge a lifecycle cycle; the compact or
//   clear itself is left to the operator, who gets one item per acknowledged cycle.
// - automatic: as advisory, but once the exact cycle is acknowledged against a written checkpoint
//   the runtime drives the family's capability-allowlisted command at a receptive boundary.
// Advisory is the default because it is the most Codorq may do without an operator opting in to
// keystrokes. `hardWallRecovery` is the separately visible emergency override for a pane already
// stalled at its limit, which cannot checkpoint at all: it lets advisory mode still drive recovery
// there, and never applies to a disabled family.
export const CONTEXT_LIFECYCLE_MODES = ['disabled', 'advisory', 'automatic'] as const
export type ContextLifecycleMode = typeof CONTEXT_LIFECYCLE_MODES[number]

export const CONTEXT_POLICY_FAMILIES = ['claude', 'codex', 'antigravity', 'opencode'] as const
export type ContextPolicyFamily = typeof CONTEXT_POLICY_FAMILIES[number]

export const DEFAULT_CONTEXT_POLICY = {
  mode: 'advisory',
  hardWallRecovery: true,
  softPct: 60,
  hardPct: 90,
  cooldownMinutes: 20,
  leadSoftPct: 60,
  boundaryClearPct: 45,
  waitingCompactPct: 80
} as const

// Product preset per family, layered between the workspace default and an explicit family
// override (task 47f62a17). Claude compacts and clears cheaply, so the operator wants it relieved at
// 50% while working or waiting, and cleared at 50% only after real completion. Other families keep
// the workspace default. An explicit family override still wins, field by field.
export const FAMILY_CONTEXT_POLICY_PRESETS: Partial<Record<ContextPolicyFamily, ContextPolicyOverride>> = {
  claude: { softPct: 50, leadSoftPct: 50, waitingCompactPct: 50, boundaryClearPct: 50 }
}

export const ContextPolicySchema = z.object({
  mode: z.enum(CONTEXT_LIFECYCLE_MODES),
  hardWallRecovery: z.boolean(),
  softPct: z.number().min(0).max(100),
  hardPct: z.number().min(0).max(100),
  cooldownMinutes: z.number().nonnegative(),
  // Lead sessions are the 8h+ sessions dominating usage, so they get their own soft threshold.
  leadSoftPct: z.number().min(0).max(100),
  boundaryClearPct: z.number().min(0).max(100),
  // While a contributed task still awaits review, QA, findings or rework, ordinary compact waits
  // until usage reaches this threshold, so the author keeps its context (task 9aca3dc1). The hard
  // threshold is evaluated first, so a value at or above hardPct simply leaves the hard path in charge.
  waitingCompactPct: z.number().min(0).max(100)
}).strict()
/** The policy one family actually runs under: the workspace default with its override applied. */
export type ContextPolicy = z.infer<typeof ContextPolicySchema>

export type ContextPolicyOverride = Partial<ContextPolicy>

/** What is stored on the workspace: a default plus sparse per-family overrides. */
export type WorkspaceContextPolicy = ContextPolicy & {
  families: Partial<Record<ContextPolicyFamily, ContextPolicyOverride>>
}

export const CONTEXT_POLICY_KEYS = ['mode', 'hardWallRecovery', 'softPct', 'leadSoftPct', 'hardPct', 'cooldownMinutes', 'boundaryClearPct', 'waitingCompactPct'] as const
export const CONTEXT_POLICY_MAX_COOLDOWN_MINUTES = 24 * 60

const PCT_KEYS = ['softPct', 'leadSoftPct', 'hardPct', 'boundaryClearPct', 'waitingCompactPct'] as const

export type ContextPolicyValidation =
  | { ok: true; policy: WorkspaceContextPolicy }
  | { ok: false; errors: Record<string, string> }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isContextPolicyFamily(value: string): value is ContextPolicyFamily {
  return (CONTEXT_POLICY_FAMILIES as readonly string[]).includes(value)
}

// One field set, validated the same way at the workspace level and inside a family override.
// `prefix` names the field in the error so the Admin form can put it next to the right input.
function validatePolicyFields(input: Record<string, unknown>, prefix: string, errors: Record<string, string>): ContextPolicyOverride {
  const out: Record<string, unknown> = {}
  for (const key of PCT_KEYS) {
    if (input[key] === undefined) continue
    const value = input[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
      errors[`${prefix}${key}`] = `${prefix}${key} must be a whole number between 0 and 100.`
      continue
    }
    out[key] = value
  }
  if (input.cooldownMinutes !== undefined) {
    const value = input.cooldownMinutes
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > CONTEXT_POLICY_MAX_COOLDOWN_MINUTES) {
      errors[`${prefix}cooldownMinutes`] = `${prefix}cooldownMinutes must be a whole number between 0 and ${CONTEXT_POLICY_MAX_COOLDOWN_MINUTES}.`
    } else {
      out.cooldownMinutes = value
    }
  }
  if (input.mode !== undefined) {
    if (typeof input.mode !== 'string' || !(CONTEXT_LIFECYCLE_MODES as readonly string[]).includes(input.mode)) {
      errors[`${prefix}mode`] = `${prefix}mode must be one of ${CONTEXT_LIFECYCLE_MODES.join(', ')}.`
    } else {
      out.mode = input.mode
    }
  }
  if (input.hardWallRecovery !== undefined) {
    if (typeof input.hardWallRecovery !== 'boolean') errors[`${prefix}hardWallRecovery`] = `${prefix}hardWallRecovery must be true or false.`
    else out.hardWallRecovery = input.hardWallRecovery
  }
  return out as ContextPolicyOverride
}

function validateThresholdOrder(policy: ContextPolicy, prefix: string, errors: Record<string, string>): void {
  if (policy.hardPct <= policy.softPct) {
    errors[`${prefix}hardPct`] = `${prefix}hardPct (${policy.hardPct}) must be greater than softPct (${policy.softPct}).`
  }
  if (policy.hardPct <= policy.leadSoftPct) {
    const existing = errors[`${prefix}hardPct`]
    errors[`${prefix}hardPct`] = `${existing ? `${existing} ` : ''}${prefix}hardPct (${policy.hardPct}) must be greater than leadSoftPct (${policy.leadSoftPct}).`
  }
}

// Operator-facing validation for Admin/API writes. resolveContextPolicy stays lenient on read so a
// stale row can never take the policy down; a write, by contrast, must be exact: integers in
// range, a hard threshold strictly above both soft thresholds for the default and for every family
// once its override is applied, and no unknown keys. A family set to null drops its override; a
// family key set to null drops only that field.
export function validateContextPolicyInput(raw: unknown, current: WorkspaceContextPolicy): ContextPolicyValidation {
  const errors: Record<string, string> = {}
  if (!isPlainObject(raw)) {
    return { ok: false, errors: { policy: 'policy must be an object with the keys to change.' } }
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'families' && !(CONTEXT_POLICY_KEYS as readonly string[]).includes(key)) errors[key] = `unknown key "${key}".`
  }
  const { families: currentFamilies, ...currentDefault } = current
  const nextDefault: ContextPolicy = { ...currentDefault, ...validatePolicyFields(raw, '', errors) }
  const nextFamilies: WorkspaceContextPolicy['families'] = { ...currentFamilies }
  if (raw.families !== undefined) {
    if (!isPlainObject(raw.families)) {
      errors.families = 'families must be an object keyed by agent family.'
    } else {
      for (const [family, override] of Object.entries(raw.families)) {
        const prefix = `families.${family}.`
        if (!isContextPolicyFamily(family)) {
          errors[`families.${family}`] = `unknown family "${family}"; expected one of ${CONTEXT_POLICY_FAMILIES.join(', ')}.`
          continue
        }
        if (override === null) {
          delete nextFamilies[family]
          continue
        }
        if (!isPlainObject(override)) {
          errors[`families.${family}`] = `families.${family} must be an object of overrides, or null to inherit.`
          continue
        }
        for (const key of Object.keys(override)) {
          if (!(CONTEXT_POLICY_KEYS as readonly string[]).includes(key)) errors[`${prefix}${key}`] = `unknown key "${prefix}${key}".`
        }
        // A key set to null returns that one field to inheritance; keys left out keep their override.
        const unset = Object.keys(override).filter((key) => override[key] === null)
        const set = Object.fromEntries(Object.entries(override).filter(([, value]) => value !== null))
        const merged: Record<string, unknown> = { ...nextFamilies[family], ...validatePolicyFields(set, prefix, errors) }
        for (const key of unset) delete merged[key]
        if (Object.keys(merged).length > 0) nextFamilies[family] = merged as ContextPolicyOverride
        else delete nextFamilies[family]
      }
    }
  }
  if (Object.keys(errors).length === 0) {
    validateThresholdOrder(nextDefault, '', errors)
    for (const family of CONTEXT_POLICY_FAMILIES) {
      const preset = FAMILY_CONTEXT_POLICY_PRESETS[family]
      if (nextFamilies[family] || preset) validateThresholdOrder({ ...nextDefault, ...preset, ...nextFamilies[family] }, `families.${family}.`, errors)
    }
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  const parsed = ContextPolicySchema.safeParse(nextDefault)
  if (!parsed.success) return { ok: false, errors: { policy: parsed.error.issues.map((issue) => issue.message).join('; ') } }
  return { ok: true, policy: { ...parsed.data, families: nextFamilies } }
}

// Keeps only the fields that parse, so one bad value in a stored override costs that field rather
// than the whole family, and a row written before a key existed still reads.
function readLenientFields(raw: Record<string, unknown>): ContextPolicyOverride {
  const out: Record<string, unknown> = {}
  const shape = ContextPolicySchema.shape
  for (const key of CONTEXT_POLICY_KEYS) {
    if (raw[key] === undefined) continue
    const parsed = shape[key].safeParse(raw[key])
    if (parsed.success) out[key] = parsed.data
  }
  return out as ContextPolicyOverride
}

// Read contextPolicy from workspace metadata, merging over defaults; anything invalid falls back
// to the defaults so a bad config can never skew the policy. The pre-mode boolean is still honoured
// on read: `enabled: false` was an explicit operator choice to stop everything, and reading it as
// the advisory default would switch lifecycle handling back on behind that operator's back.
export function resolveContextPolicy(metadata: Record<string, unknown> | null | undefined): WorkspaceContextPolicy {
  const raw = isPlainObject(metadata) ? metadata.contextPolicy : undefined
  if (!isPlainObject(raw)) return { ...DEFAULT_CONTEXT_POLICY, families: {} }
  const fields = readLenientFields(raw)
  if (fields.mode === undefined && raw.enabled === false) fields.mode = 'disabled'
  const merged = { ...DEFAULT_CONTEXT_POLICY, ...fields }
  const parsed = ContextPolicySchema.safeParse(merged)
  const base: ContextPolicy = parsed.success ? parsed.data : { ...DEFAULT_CONTEXT_POLICY }
  const families: WorkspaceContextPolicy['families'] = {}
  if (isPlainObject(raw.families)) {
    for (const [family, override] of Object.entries(raw.families)) {
      if (!isContextPolicyFamily(family) || !isPlainObject(override)) continue
      const overrideFields = readLenientFields(override)
      if (Object.keys(overrideFields).length > 0) families[family] = overrideFields
    }
  }
  return { ...base, families }
}

/**
 * The policy one agent family runs under. An unknown family gets the workspace default: every
 * family is covered by the operator's default choice, and a new client must not be able to opt
 * itself out of it by having a name nobody has written an override for yet.
 */
export function resolveFamilyContextPolicy(policy: WorkspaceContextPolicy, family: string | null | undefined): ContextPolicy {
  const { families, ...base } = policy
  const key = typeof family === 'string' ? family.trim().toLowerCase() : ''
  const override = isContextPolicyFamily(key) ? families[key] : undefined
  const preset = isContextPolicyFamily(key) ? FAMILY_CONTEXT_POLICY_PRESETS[key] : undefined
  // A stored override can be individually valid and still invert the thresholds once merged; the
  // family then runs on the next layer down rather than on an order no write would have accepted.
  const inverted = (p: ContextPolicy) => p.hardPct <= p.softPct || p.hardPct <= p.leadSoftPct
  const effective = { ...base, ...preset, ...override }
  if (!inverted(effective)) return effective
  const presetOnly = { ...base, ...preset }
  return inverted(presetOnly) ? base : presetOnly
}

// Which binding rows a context path may act on. Both context paths run on the 120s idle-wake
// tick, so requiring 'live' meant a binding was eligible only if its heartbeat happened to land
// in the 10s before the tick — and a pane mid-turn (exactly the state that burns context) does
// not heartbeat at all. That silently starved both paths: no directive, and no skip event either,
// because the loop `continue`d before recording anything. 'replaced' and 'transport_dead' stay
// excluded so a dead or handed-over pane is never injected into.
//
// Freshness is asserted here rather than read out of the status. The status used to encode it,
// because toTerminalBindingRecord derived 'transport_dead' from a heartbeat older than 60s — but
// that also condemned live quiet panes, so the derivation now stops at 'stale' (task 26b77f27).
// This path still needs the original guarantee, that the heartbeat is fresher than the tick
// interval: a pane that has not reported for minutes may already belong to someone else.
export function bindingIsEligibleForContextPolicy(
  binding: Pick<TerminalBindingRecord, 'status' | 'lastHeartbeatAt'>
): boolean {
  if (binding.status !== 'live' && binding.status !== 'stale') return false
  // A row with no heartbeat at all keeps the status verdict; there is no age to judge it by.
  if (!binding.lastHeartbeatAt) return true
  return Date.now() - new Date(binding.lastHeartbeatAt).getTime() <= TERMINAL_BINDING_STALE_WINDOW_MS
}

// 'escalate' (Slice 6) is the hard-threshold direct-command injection: it fires ONLY when
// a prior directive was already sent (we are inside its cooldown) yet the agent is still
// at/above hard with no pct drop and has not been escalated already. The soft/hard text
// directive stays the primary path (Decision D2).
// 'clear' (task 335608b6) is the task-boundary path: re-onboard from durable state instead of
// paying for a compact. It is agent-mediated like soft/hard and never escalates to a driven
// keystroke, because a mis-timed clear discards unpersisted reasoning while a mis-timed compact
// only costs tokens.
export type ContextPolicyAction = 'none' | 'soft' | 'hard' | 'escalate' | 'clear'

/**
 * A pane the context policy is currently protecting. Protection is a property of where the
 * pane sits against its thresholds, not of whether a directive happened to be injected on
 * this tick: a directive already sent and still inside its cooldown leaves the pane above
 * the threshold with an outstanding instruction, which is exactly when an ordinary work wake
 * does the most damage.
 */
export type ContextProtectionState = {
  action: ContextPolicyAction
  pct: number
  threshold: number | null
  reason: string
  /** At or above hardPct: protection outranks actionable work of any kind. */
  hard: boolean
}

// A handoff or successful QA is not whole-task completion. Any contributed nonterminal task keeps
// the conversation context that may be needed to answer findings, review, QA, or integration.
const TERMINAL_TASK_STAGES = new Set(['done', 'cancelled'])

// The keys a completed stage writes when it hands work on. Presence of any one means the pane's
// last durable act persisted its outcome, which is exactly the property that makes the
// conversation disposable.
const PERSISTED_HANDOFF_KEYS = ['evidence', 'handoff', 'qaEvidence', 'reviewEvidence', 'implementationNotes']

export interface TaskBoundaryState {
  atBoundary: boolean
  reason: string
}

export interface BoundaryTaskInput {
  id?: string
  status: string
  updatedAt?: string | null
  metadata?: Record<string, unknown> | null
}

export const CONTEXT_RESET_USAGE_MAX_AGE_MS = 5 * 60_000
/**
 * Existing ready compact cycles obey the same effective waiting-task threshold as newly evaluated
 * cycles, and, like the decision, never retain at or above the hard threshold.
 */
export function contextRetentionCompactDeferralReason(input: {
  pct: number
  waitingCompactPct: number
  hardPct: number
  boundary?: TaskBoundaryState | null
  taskVisibilityComplete: boolean
  isLead?: boolean
  leadSoftPct?: number
}): string | null {
  const effectiveThreshold = input.isLead && typeof input.leadSoftPct === 'number'
    ? Math.min(input.leadSoftPct, input.hardPct)
    : Math.min(input.waitingCompactPct, input.hardPct)
  if (input.pct >= effectiveThreshold) return null
  if (!input.taskVisibilityComplete) return 'task_visibility_unknown'
  return input.boundary?.reason === 'unfinished_contributed_task' ? 'unfinished_task_retention' : null
}

/**
 * A reset command is only safe when the usage sample still belongs to the current client
 * session/reset epoch. Re-reading an old transcript can refresh measuredAt without refreshing
 * sourceEventAt, so both timestamps are checked. Lifecycle cycles additionally require a
 * comparable post-checkpoint sample from the same calibrated source/window/model.
 */
export function contextResetUsageIsFresh(input: {
  sample?: StoredContextUsage | null
  model?: string | null
  nowMs: number
  fenceAtMs?: number
  baseline?: ContextUsageBaseline | null
  checkpointAt?: string | null
  automaticCodexCompact?: boolean
}): boolean {
  const { sample, nowMs } = input
  if (!usageSampleIsCalibrated(sample)) return false
  const measuredAt = Date.parse(sample.measuredAt)
  const sourceEventAt = Date.parse(sample.sourceEventAt)
  // Age is judged on the event, or on the runtime's later quiescence proof of that same event. The
  // fence and baseline below keep using the real event time (task 5ca7025c).
  const evidenceAt = codexUsageEvidenceAtMs(sample)
  const verifiedAt = evidenceAt > sourceEventAt ? evidenceAt : measuredAt
  if (![measuredAt, sourceEventAt, evidenceAt].every(Number.isFinite) || measuredAt > nowMs || evidenceAt > nowMs ||
    nowMs - verifiedAt > CONTEXT_RESET_USAGE_MAX_AGE_MS || nowMs - evidenceAt > CONTEXT_RESET_USAGE_MAX_AGE_MS) return false
  if (Number.isFinite(input.fenceAtMs) && sourceEventAt <= input.fenceAtMs!) return false

  if (input.automaticCodexCompact) {
    // The family supplies the command. Authorization still needs a calibrated
    // current-session event after the exact checkpoint, even across a window change.
    const checkpointAt = Date.parse(input.checkpointAt ?? '')
    return sample.source === 'codex-rollout' && Number.isFinite(checkpointAt) &&
      sourceEventAt > checkpointAt && measuredAt >= checkpointAt &&
      (!input.baseline || sourceEventAt > Date.parse(input.baseline.sourceEventAt))
  }

  if (input.baseline) {
    const checkpointAt = Date.parse(input.checkpointAt ?? '')
    const modelHash = usageModelHash(input.model)
    if (!Number.isFinite(checkpointAt) || !modelHash || input.baseline.modelHash !== modelHash ||
      sample.source !== input.baseline.source || sample.windowTokens !== input.baseline.windowTokens ||
      sourceEventAt <= Date.parse(input.baseline.sourceEventAt) || sourceEventAt <= checkpointAt || measuredAt < checkpointAt) return false
  }
  return true
}

// A pane is at a task boundary only when all contributed tasks are terminal and its latest task
// write persisted a handoff. An unfinished task keeps the context needed for later stages.
export function evaluateTaskBoundaryState(tasks: BoundaryTaskInput[]): TaskBoundaryState {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return { atBoundary: false, reason: 'no_agent_tasks' }
  }
  if (tasks.some((task) => !TERMINAL_TASK_STAGES.has(String(task.status)))) {
    return { atBoundary: false, reason: 'unfinished_contributed_task' }
  }
  const latest = [...tasks].sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  )[0]
  const metadata = latest?.metadata && typeof latest.metadata === 'object' ? latest.metadata : null
  const persisted = !!metadata && PERSISTED_HANDOFF_KEYS.some((key) => {
    const value = (metadata as Record<string, unknown>)[key]
    return !!value && (typeof value !== 'object' || Object.keys(value as object).length > 0)
  })
  if (!persisted) return { atBoundary: false, reason: 'no_persisted_handoff' }
  return { atBoundary: true, reason: 'boundary_no_active_stage_with_handoff' }
}

// Attribute the full contribution lineage, not only the latest assignment/stage actor. Routing to
// another reviewer or clearing a pin must not erase an earlier contributor's open-task veto.
export function taskBoundaryStatesByAgent(
  tasks: BoundaryTaskInput[],
  complete = true,
  openFindings: Array<{ taskId: string; authorAgentId: string }> = []
): Map<string, TaskBoundaryState> {
  const byAgent = new Map<string, BoundaryTaskInput[]>()
  for (const task of tasks) {
    const metadata = task.metadata && typeof task.metadata === 'object' ? task.metadata : null
    const agentIds = new Set<string>()
    const routing = metadata?.routing && typeof metadata.routing === 'object' && !Array.isArray(metadata.routing)
      ? metadata.routing as Record<string, unknown>
      : null
    const execution = metadata?.execution && typeof metadata.execution === 'object' && !Array.isArray(metadata.execution)
      ? metadata.execution as Record<string, unknown>
      : null
    const add = (value: unknown): void => {
      const id = readStringValue(value)
      if (id) agentIds.add(id)
    }
    for (const key of [
      'assignedAgentId', 'implementationAssignedAgentId', 'implementerAgentId', 'lastImplementerAgentId',
      'reviewAssignedAgentId', 'reviewerAgentId', 'lastReviewerAgentId',
      'qaAssignedAgentId', 'qaAgentId', 'lastQaAgentId', 'integrationOwnerAgentId',
      'lastActivityActorAgentId', 'authorAgentId', 'createdByAgentId', 'creatorAgentId'
    ]) {
      add(metadata?.[key])
      add(routing?.[key])
    }
    add(execution?.lastActivityActorAgentId)
    const lastActingAgentId = resolveLastActingAgentId(String(task.status) as TaskStatus, metadata)
    add(lastActingAgentId)
    for (const actorKey of ['sourceSodActors', 'sodActors']) {
      const rawActors = metadata?.[actorKey]
      const sourceActors = rawActors && typeof rawActors === 'object' && !Array.isArray(rawActors)
        ? rawActors as Record<string, unknown>
        : null
      for (const key of ['implementers', 'reviewers']) {
        if (Array.isArray(sourceActors?.[key])) for (const id of sourceActors[key] as unknown[]) add(id)
      }
    }
    const taskFindings = openFindings.filter((finding) => finding.taskId === task.id)
    for (const finding of taskFindings) add(finding.authorAgentId)
    for (const agentId of agentIds) {
      const list = byAgent.get(agentId)
      const attributedTask = taskFindings.length ? { ...task, status: 'blocked' } : task
      if (list) list.push(attributedTask)
      else byAgent.set(agentId, [attributedTask])
    }
  }
  const out = new Map<string, TaskBoundaryState>()
  for (const [agentId, list] of byAgent) {
    out.set(agentId, complete
      ? evaluateTaskBoundaryState(list)
      : { atBoundary: false, reason: 'task_visibility_incomplete' })
  }
  return out
}

export interface ContextPolicyDecision {
  action: ContextPolicyAction
  pct: number
  threshold: number | null
  reason: string
}

// Pure threshold decision. Lead uses leadSoftPct for the soft threshold; the hard
// threshold is shared. Within the cooldown window a re-fire is normally suppressed, EXCEPT
// the Slice-6 escalation: a prior directive that did not relieve context (still >= hard,
// pct did not drop below the pct at directive time) escalates ONCE to a direct command.
// No side effects.
export function evaluateContextPolicyDecision(input: {
  pct: number | null | undefined
  isLead: boolean
  family?: string | null
  policy: ContextPolicy
  // False for a status-line sample: that percentage is measured against the client's
  // effective auto-compact window, not the true model window, so it is not comparable
  // with these thresholds. Absent/true means a calibrated transcript or rollout sample.
  calibrated?: boolean
  // Absent means "boundary unknown", which resolves to the compact path (AC7).
  boundary?: TaskBoundaryState | null
  lastDirectiveAtMs?: number | null
  lastDirectivePct?: number | null
  lastDirectiveEscalated?: boolean
  nowMs: number
}): ContextPolicyDecision {
  const { policy, isLead, nowMs } = input
  const pct = typeof input.pct === 'number' && Number.isFinite(input.pct) ? input.pct : null
  if (pct === null) return { action: 'none', pct: 0, threshold: null, reason: 'no_context_usage' }
  // A session whose effective window is the small one reads ~79% at 158k used while the
  // true 1M window is only 15.8% full. Acting on that number is what fired directives at
  // a sixth of the real usage (defect a06ab34e), so an uncalibrated sample never decides.
  if (input.calibrated === false) return { action: 'none', pct, threshold: null, reason: 'uncalibrated_source' }
  // A disabled family fires nothing: no soft/hard directive, no clear, and no hard-threshold
  // escalation. Usage stays measured and visible for the operator to act on.
  if (policy.mode === 'disabled') return { action: 'none', pct, threshold: null, reason: 'policy_disabled' }

  const softThreshold = isLead ? policy.leadSoftPct : policy.softPct

  // Which threshold fires is decided before the cooldown so the decision record always names it.
  // Leads retain coordination context; OpenCode uses compact-only context actions. Both
  // keep the normal soft/hard ladder at a boundary; other workers can clear there.
  let action: ContextPolicyAction
  let threshold: number
  let reason: string
  if (!isLead && input.family?.trim().toLowerCase() !== 'opencode' && input.boundary?.atBoundary === true) {
    if (pct < policy.boundaryClearPct) {
      return { action: 'none', pct, threshold: null, reason: 'below_clear_floor' }
    }
    // Codex /clear starts another chat. Until guarded new-chat identity continuity is
    // supported, automatic boundary relief uses its verified same-chat compact command.
    // Advisory keeps the manual clear request; policy never grants an unsupported reset.
    const compactBoundary = input.family?.trim().toLowerCase() === 'codex' && policy.mode === 'automatic'
    action = compactBoundary ? 'soft' : 'clear'
    threshold = policy.boundaryClearPct
    reason = compactBoundary ? 'boundary_compact_threshold' : 'boundary_clear_threshold'
  } else if (pct >= policy.hardPct) {
    action = 'hard'
    threshold = policy.hardPct
    reason = 'hard_threshold'
  } else if (!isLead && (input.boundary?.reason === 'unfinished_contributed_task' || input.boundary?.reason === 'task_visibility_incomplete')) {
    // An unfinished contribution is a context-retention state, and waitingCompactPct alone decides
    // when it compacts for non-lead workers: below it the pane keeps its context, at or above it a compact fires even
    // when the ordinary soft threshold is higher. It never becomes a clear.
    // Leads retain coordination context and strictly honor leadSoftPct instead.
    if (pct < policy.waitingCompactPct) return { action: 'none', pct, threshold: null, reason: 'unfinished_task_retention' }
    action = 'soft'
    threshold = policy.waitingCompactPct
    reason = 'waiting_compact_threshold'
  } else if (pct >= softThreshold) {
    action = 'soft'
    threshold = softThreshold
    reason = 'soft_threshold'
  } else {
    // A mid-task pane above the boundary threshold but below its own soft threshold is left
    // alone: the cheap clear is unavailable to it, and pulling it forward into an early compact
    // is the exact interruption the 80/90 recalibration removed (b6245160).
    return { action: 'none', pct, threshold: null, reason: 'below_soft' }
  }

  const cooldownMs = policy.cooldownMinutes * 60_000
  const inCooldown = typeof input.lastDirectiveAtMs === 'number' && cooldownMs > 0 && nowMs - input.lastDirectiveAtMs < cooldownMs
  if (inCooldown) {
    // Escalation gate: directive already sent (in cooldown) + still past hard + no pct drop
    // vs the directive-time pct + not already escalated -> direct compact command.
    const priorPct = typeof input.lastDirectivePct === 'number' && Number.isFinite(input.lastDirectivePct)
      ? input.lastDirectivePct
      : null
    const noDrop = priorPct !== null && pct >= priorPct
    // The escalation stays available to an ignored CLEAR directive too: driving /compact into a
    // boundary pane that never answered is more expensive than the clear it declined, but it is
    // the only remaining way to keep that pane off the hard wall.
    if (pct >= policy.hardPct && noDrop && !input.lastDirectiveEscalated) {
      return { action: 'escalate', pct, threshold: policy.hardPct, reason: 'hard_no_drop_escalation' }
    }
    return { action: 'none', pct, threshold, reason: 'cooldown' }
  }

  return { action, pct, threshold, reason }
}

// Family-appropriate direct compact command for the hard-threshold escalation (Slice 6).
// This legacy hard-wall recovery path can run without a checkpoint. Only Claude is
// admitted here; Codex compact is supported solely by the checkpoint-gated lifecycle below.
// Families without a verified compact
// command return null: the escalation is skipped and the text directive stays the ceiling
// for them (never inject an unverified keystroke into a non-Claude pane).
const FAMILY_COMPACT_COMMAND: Record<string, string> = {
  claude: '/compact'
}
export function resolveFamilyCompactCommand(family: string | null | undefined): string | null {
  if (!family || typeof family !== 'string') return null
  return FAMILY_COMPACT_COMMAND[family.trim().toLowerCase()] ?? null
}

// Same allowlist discipline for the boundary path: only a family whose clear command is verified
// gets a driven keystroke. A wrong guess here discards a conversation rather than wasting tokens.
const FAMILY_CLEAR_COMMAND: Record<string, string> = {
  claude: '/clear'
}
export function resolveFamilyClearCommand(family: string | null | undefined): string | null {
  if (!family || typeof family !== 'string') return null
  return FAMILY_CLEAR_COMMAND[family.trim().toLowerCase()] ?? null
}

/**
 * The cycle a directive belongs to, and who will run the command once it is acknowledged. The
 * directive must say which: telling an agent the runtime will compact a pane it never will is the
 * reassuring-but-false message these directives exist to replace.
 */
export interface LifecycleDirectiveCycle {
  id: string
  driver: 'runtime' | 'operator'
}

// Agent-mediated, family-portable directive. The agent performs the semantic save itself (only it
// knows what matters) and acknowledges the exact cycle in the same capture_checkpoint call. It is
// never asked to run the slash command: a client command is not a tool an agent can call, and
// asking anyway produced a live loop where the agent checkpointed, could not act, and was
// re-prompted every cooldown while context only rose (task ad0d02b8).
export function formatCompactDirective(pct: number, cycle?: LifecycleDirectiveCycle, family = 'claude'): string {
  const nn = Math.round(pct)
  if (family.trim().toLowerCase() === 'codex') {
    const fields = cycle ? `; contextLifecycleCycleId ${cycle.id}; contextLifecycleAction compact` : ''
    return `codorq-compact: ${nn}%: capture_checkpoint + memory_post_status per Codorq skill${fields}. Check ${cycle ? 'written/ready' : 'written; no cycle'}. Await ${cycle?.driver ?? 'operator'} reset.`
  }
  // Claude panes clip a composer taller than a few rows ("↑ N more"), and a clipped composer can
  // never be verified or submitted (task 94088f41). The Codorq skill carries the checkpoint
  // contract, so the directive names only what the agent cannot know: usage, cycle, action, driver.
  if (!cycle) {
    return `codorq-compact: ${nn}% — capture_checkpoint + memory_post_status per Codorq skill. No lifecycle cycle: await operator reset.`
  }
  return `codorq-compact: ${nn}% — capture_checkpoint per Codorq skill; contextLifecycleCycleId ${cycle.id}, contextLifecycleAction compact. Await ${cycle.driver} reset.`
}

// Task-boundary directive: the pane's conversation is disposable, so it re-onboards from durable
// state instead of buying a summary. The order matters as much as it does for compact — the
// checkpoint must be written BEFORE the conversation goes away, because a clear is not lossy only
// if what was worth keeping is already stored. `c` is named explicitly because it is the
// documented re-onboarding path: identity comes from the terminal binding, the active goal and
// next steps from the per-agent checkpoint and the workspace brief.
export function formatClearDirective(pct: number, family = 'claude', cycle?: LifecycleDirectiveCycle): string {
  const nn = Math.round(pct)
  if (family.trim().toLowerCase() === 'codex') {
    // The loaded skill owns the full checkpoint contract. Keep this nudge
    // visible in Codex's small composer and separate checkpoint/reset authority.
    const cycleFields = cycle ? ` (contextLifecycleCycleId ${cycle.id}; contextLifecycleAction clear)` : ''
    return `codorq-clear: context at ${nn}%, between tasks — capture_checkpoint + memory_post_status per Codorq skill${cycleFields}. Wait for runtime/operator reset; then re-onboard with c.`
  }
  // The agent's half is the checkpoint; the clear belongs to the runtime or the operator, because a
  // client slash command is not a tool an agent can call (task ad0d02b8). Kept within three composer
  // rows of a 74-column pane, like the compact directive (tasks cc318fd1, 94088f41).
  if (!cycle) {
    return `codorq-clear: ${nn}% — capture_checkpoint + memory_post_status per Codorq skill. No lifecycle cycle: await operator /clear, then c.`
  }
  return `codorq-clear: ${nn}% — capture_checkpoint per Codorq skill; contextLifecycleCycleId ${cycle.id}, contextLifecycleAction clear. Await ${cycle.driver} /clear, then c.`
}

/**
 * The command the runtime may drive for one family and action, or null. This one table is the
 * capability allowlist: automatic mode only ever drives what is listed here, so enabling a family
 * once its native command contract is established is a table entry. Codex compact stays in
 * the same chat and uses explicit native reset evidence; clear stays unsupported because it
 * starts another chat and needs guarded new-chat continuity, not a guessed alias.
 */
export function resolveLifecycleCommand(family: string | null | undefined, action: 'compact' | 'clear'): string | null {
  // Native contract: https://learn.chatgpt.com/docs/developer-commands?surface=cli
  // Do not enable the unrelated uncheckpointed hard-wall recovery allowlist.
  if (typeof family === 'string' && family.trim().toLowerCase() === 'codex') return action === 'compact' ? '/compact' : null
  return action === 'clear' ? resolveFamilyClearCommand(family) : resolveFamilyCompactCommand(family)
}

export interface ContextOverflowRiskCheck {
  id: string
  severity: 'high' | 'medium'
  kind: 'context_overflow_risk' | 'context_uncalibrated_coverage' | 'context_lifecycle_awaiting_operator'
  title: string
  detail: string
}

function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`
}

/** Missing frozen evidence requires a fresh cycle, never an inferred baseline or reset. */
export function contextLifecycleRecoveryAdvice(outcome: string | undefined): string | null {
  const missing = outcome === 'awaiting_operator:recovery_model_missing' ? 'The observed agent model is missing.'
    : outcome === 'awaiting_operator:recovery_baseline_missing' ? 'The cycle has no comparable issuing usage sample.'
      : outcome === 'awaiting_operator:recovery_checkpoint_missing' ? 'The cycle has no written checkpoint timestamp.' : null
  return missing ? `${missing} Verify the observed model and obtain a calibrated current usage sample, then have the operator or current workspace lead retry this exact cycle. ` +
    'The replacement requires its own written checkpoint. Unknown evidence stays unknown; no automatic reset or completion is authorized by this recovery item.' : null
}

/**
 * A Claude cycle parked, or about to park, for missing model or baseline evidence whose agent record
 * and binding now carry both. The runtime then retries it the way a lead `retry` does (task e8cfee56).
 * Evidence that is still missing, and a missing checkpoint, keep today's parking.
 */
export function lifecycleRecoveryEvidencePresent(
  cycle: Pick<ContextLifecycleCycleView, 'status' | 'lastOutcome' | 'checkpointAt' | 'baselineUsage'>,
  agentModel: string | null | undefined,
  sample: StoredContextUsage | null | undefined
): boolean {
  const parked = cycle.status === 'awaiting_operator' &&
    (cycle.lastOutcome === 'awaiting_operator:recovery_model_missing' || cycle.lastOutcome === 'awaiting_operator:recovery_baseline_missing')
  const wouldPark = cycle.status === 'ready' && Boolean(cycle.checkpointAt) && !cycle.baselineUsage
  if (!(parked || wouldPark) || !sample) return false
  // Require a recognized, calibrated Claude model compatible with the binding sample's window.
  const resolved = resolveClaudeWindow(agentModel)
  if (!resolved.calibrated) return false
  if (typeof sample.windowTokens === 'number' && resolved.windowTokens !== sample.windowTokens) return false
  return buildUsageBaseline(sample, agentModel) !== null
}

/** A checkpointed cycle the runtime keeps deferring is surfaced instead of looping silently. */
export const CONTEXT_LIFECYCLE_DEFERRED_VISIBLE_MS = 10 * 60_000

/**
 * One operator item per acknowledged cycle the runtime will not execute (finding 47d1b345).
 * Derived from the cycle row, so it cannot be emitted twice and disappears the moment the cycle is
 * resolved, retried, retired, or replaced. Checkpoint acknowledgement never expires it.
 */
export function deriveContextLifecycleChecks(input: {
  cycles: Array<Pick<ContextLifecycleCycleView, 'id' | 'agentId' | 'action' | 'tmuxPaneId' | 'status' | 'acknowledgedAt' | 'issuedAt' | 'lastOutcome' | 'pct' | 'family'> & Partial<Pick<ContextLifecycleCycleView, 'bindingId' | 'sessionId' | 'mode' | 'checkpointAt' | 'deferredReason' | 'deferredSince'>>>
  agents: Array<Pick<AgentInstanceRecord, 'id' | 'displayName'> & Partial<Pick<AgentInstanceRecord, 'sessionId' | 'status'>>>
  nowMs: number
  bindings?: TerminalBindingRecord[]
  policy?: WorkspaceContextPolicy
}): ContextOverflowRiskCheck[] {
  const labelById = new Map(input.agents.map((a) => [a.id, a.displayName || a.id]))
  const out: ContextOverflowRiskCheck[] = []
  for (const cycle of input.cycles) {
    const binding = input.bindings?.find(b => b.id === cycle.bindingId && b.agentId === cycle.agentId && b.sessionId === cycle.sessionId && (!cycle.tmuxPaneId || b.tmuxPaneId === cycle.tmuxPaneId) && (b.status === 'live' || b.status === 'stale'))
    if (input.bindings && !binding) continue
    const agent = input.agents.find(a => a.id === cycle.agentId)
    if (input.bindings && (!agent || (agent.sessionId && agent.sessionId !== cycle.sessionId) || (agent.status && agent.status !== 'active' && agent.status !== 'idle'))) continue
    if (input.policy) {
      const mode = resolveFamilyContextPolicy(input.policy, cycle.family).mode
      if (mode === 'disabled' || (mode === 'automatic' && isLegacyModelGatedCodexCompact(cycle))) continue
    }
    if (cycle.status === 'pending' && lifecycleDeliveryIsUncertain(cycle)) {
      const label = labelById.get(cycle.agentId) || cycle.agentId
      out.push({
        id: `context_lifecycle_awaiting_operator:${cycle.id}`, severity: 'medium',
        kind: 'context_lifecycle_awaiting_operator',
        title: `Inspect lifecycle delivery for ${label} (${cycle.tmuxPaneId || 'unknown pane'})`,
        detail: `Cycle ${cycle.id} has uncertain prompt delivery (${cycle.lastOutcome || 'checkpoint instruction attempt did not settle'}). ` +
          'Automatic re-pasting is stopped to avoid duplicate input. Inspect the composer, then submit the intact prompt by hand or resolve with retry/retire. ' +
          'This is not a written checkpoint and does not authorize a compact or clear command.'
      })
      continue
    }
    const deferredSince = Date.parse(cycle.deferredSince ?? '')
    if (cycle.status === 'ready' && cycle.lastOutcome?.startsWith('deferred:') &&
        (!cycle.deferredReason || cycle.deferredReason === cycle.lastOutcome) &&
        Number.isFinite(deferredSince) && input.nowMs - deferredSince > CONTEXT_LIFECYCLE_DEFERRED_VISIBLE_MS) {
      const label = labelById.get(cycle.agentId) || cycle.agentId
      const pane = cycle.tmuxPaneId || 'unknown pane'
      const reason = cycle.lastOutcome.slice('deferred:'.length)
      out.push({
        id: `context_lifecycle_awaiting_operator:${cycle.id}`, severity: 'medium', kind: 'context_lifecycle_awaiting_operator',
        title: `/${cycle.action} for ${label} (${pane}) deferred ${formatAge(input.nowMs - deferredSince)}: ${reason}`,
        detail: `Cycle ${cycle.id} is checkpointed and ready, but the runtime keeps deferring the /${cycle.action} command (${reason}). ` +
          'It keeps retrying on every tick and never delivers into a busy pane or over operator input. Inspect the pane, or resolve the cycle with retry or retire. Ordinary work continues.'
      })
      continue
    }
    const awaitingReset = cycle.status === 'command_delivered' && cycle.action === 'compact'
    if (cycle.status !== 'awaiting_operator' && !awaitingReset) continue
    const label = labelById.get(cycle.agentId) || cycle.agentId
    const recovery = contextLifecycleRecoveryAdvice(cycle.lastOutcome)
    if (recovery && cycle.status === 'awaiting_operator') {
      out.push({
        id: `context_lifecycle_awaiting_operator:${cycle.id}`, severity: 'medium', kind: 'context_lifecycle_awaiting_operator',
        title: `Repair context evidence for ${label} (${cycle.tmuxPaneId || 'unknown pane'})`,
        detail: `Cycle ${cycle.id}: ${recovery} Ordinary work continues.`
      })
      continue
    }
    const since = cycle.acknowledgedAt || cycle.issuedAt
    const age = formatAge(input.nowMs - Date.parse(since))
    const pane = cycle.tmuxPaneId || 'unknown pane'
    const sample = binding?.contextUsage
    const sampleAt = Date.parse(sample?.sourceEventAt || sample?.measuredAt || '')
    const hard = sample?.calibrated !== false && typeof sample?.pct === 'number' && sample.pct >= (input.policy ? resolveFamilyContextPolicy(input.policy, cycle.family).hardPct : DEFAULT_CONTEXT_POLICY.hardPct) && Number.isFinite(sampleAt) && sampleAt <= input.nowMs && input.nowMs - sampleAt <= TERMINAL_BINDING_STALE_WINDOW_MS
    out.push({
      id: `context_lifecycle_awaiting_operator:${cycle.id}`,
      severity: hard ? 'high' : 'medium',
      kind: 'context_lifecycle_awaiting_operator',
      title: awaitingReset
        ? `Verify /compact completion for ${label} (${pane}), checkpointed ${age} ago`
        : `Run /${cycle.action} for ${label} (${pane}), checkpointed ${age} ago`,
      detail:
        `${binding?.contextUsage ? `Latest usage ${binding.contextUsage.pct.toFixed(2)}% (sample ${binding.contextUsage.sourceEventAt || binding.contextUsage.measuredAt}). ` : 'Current usage unavailable. '}` +
        `Agent ${label} (${cycle.agentId}, ${cycle.family}) in pane ${pane} acknowledged lifecycle cycle ${cycle.id} ` +
        `at ${Math.round(cycle.pct)}% against a written checkpoint ${age} ago. ` +
        (awaitingReset ? 'The compact command was submitted, but no reset receipt has been observed; verify the actual client boundary before completing it. ' : `The runtime will not run /${cycle.action} `) +
        `(${cycle.lastOutcome ?? 'operator action required'}), so the pane is waiting for you. After verifying the actual reset, resolve the ` +
        'cycle with complete if no verified client reset receipt reconciles it automatically. Missing boundaries, old events or process/session mismatches remain unresolved; use retry to issue a fresh cycle or retire to drop it. Ordinary work continues; bounded operator reminders do not request another checkpoint.'
    })
  }
  return out
}

/** The cycle fields a derived check reads; kept structural so this module stays storage-free. */
export function isLegacyModelGatedCodexCompact(cycle: Pick<ContextLifecycleCycleView, 'family' | 'action' | 'status' | 'acknowledgedAt' | 'lastOutcome'> &
  Partial<Pick<ContextLifecycleCycleView, 'mode' | 'checkpointAt'>>): boolean {
  return cycle.family === 'codex' && cycle.action === 'compact' && cycle.mode === 'automatic' &&
    cycle.status === 'awaiting_operator' && Boolean(cycle.checkpointAt && cycle.acknowledgedAt) &&
    (cycle.lastOutcome === 'awaiting_operator:recovery_model_missing' || cycle.lastOutcome === 'awaiting_operator:recovery_baseline_missing')
}

export interface ContextLifecycleCycleView {
  // Missing issuance authority in a legacy view must never imply automatic permission.
  mode?: ContextLifecycleMode
  threshold?: number
  id: string
  agentId: string
  bindingId: string
  sessionId: string
  tmuxPaneId?: string
  family: string
  action: 'compact' | 'clear'
  status: string
  pct: number
  issuedAt: string
  deliveredAt?: string
  instructionReserved?: boolean
  acknowledgedAt?: string
  checkpointAt?: string
  completedAt?: string
  lastOutcome?: string
  deferredReason?: string
  deferredSince?: string
  operatorRemindedAt?: string
  hardNotifiedAt?: string
  baselineUsage?: ContextUsageBaseline
  usageRelief?: ContextUsageReliefState
  updatedAt?: string
}

/** Accept only a fresh event from the exact pane/session, after the cycle was issued. */
export function freshPendingCycleUsagePct(
  cycle: ContextLifecycleCycleView,
  agent: AgentInstanceRecord,
  binding: TerminalBindingRecord,
  nowMs: number
): number | undefined {
  const issuedAt = Date.parse(cycle.issuedAt)
  const sample = binding.contextUsage
  if (!Number.isFinite(issuedAt) || !cycle.tmuxPaneId || cycle.tmuxPaneId !== binding.tmuxPaneId ||
    cycle.bindingId !== binding.id || cycle.agentId !== agent.id || binding.agentId !== agent.id ||
    cycle.sessionId !== binding.sessionId || cycle.sessionId !== agent.sessionId ||
    agent.workspaceId !== binding.workspaceId || cycle.family !== agent.family ||
    !usageSampleIsCalibrated(sample)) return undefined

  const sourceAt = Date.parse(sample.sourceEventAt)
  const measuredAt = Date.parse(sample.measuredAt)
  if (sourceAt <= issuedAt || nowMs - sourceAt > TERMINAL_BINDING_STALE_WINDOW_MS ||
    !Number.isFinite(measuredAt) || measuredAt < sourceAt || measuredAt > nowMs) return undefined

  const baseline = cycle.baselineUsage
  if (baseline && (sample.source !== baseline.source || sample.windowTokens !== baseline.windowTokens ||
    usageModelHash(agent.model) !== baseline.modelHash ||
    sourceAt <= Date.parse(baseline.sourceEventAt))) return undefined
  return sample.pct
}

// Derived, stateless consistency alert: every live agent at/above the hard threshold
// surfaces a context_overflow_risk check to lead/operator (via the workspace brief).
// Independent of the directive cooldown, so the risk stays visible while it persists.
export function deriveContextOverflowRiskChecks(input: {
  bindings: Array<Pick<TerminalBindingRecord, 'agentId' | 'status' | 'contextUsage'>>
  agents: Array<Pick<AgentInstanceRecord, 'id' | 'displayName' | 'model'> & { family?: string }>
  /** A flat policy is a workspace with no family overrides. */
  policy: ContextPolicy & { families?: WorkspaceContextPolicy['families'] }
}): ContextOverflowRiskCheck[] {
  const workspacePolicy: WorkspaceContextPolicy = { ...input.policy, families: input.policy.families ?? {} }
  const labelById = new Map(input.agents.map((a) => [a.id, a.displayName || a.id]))
  const modelById = new Map(input.agents.map((a) => [a.id, a.model]))
  const familyById = new Map(input.agents.map((a) => [a.id, a.family]))
  const out: ContextOverflowRiskCheck[] = []
  for (const binding of input.bindings) {
    if (binding.status !== 'live') continue
    // Same gate as evaluateContextPolicyDecision: an uncalibrated status-line percentage is
    // measured against the client's effective window, so a 158k/1M session reads 79% and
    // would raise a high-severity alert whose text promises a directive the policy now
    // refuses to send — a false alarm at a sixth of real usage (finding 7e9e92b3).
    //
    // Skipping the pct-based alarm is still right. Skipping SILENTLY was not: the pane then
    // has no context management at all and nothing says so, which trades a loud wrong number
    // for a quiet absent one (task 724e5af3). So the sample raises a different condition
    // instead — one that never cites pct, because pct is exactly what is untrustworthy here.
    if (binding.contextUsage?.calibrated === false) {
      const label = labelById.get(binding.agentId) || binding.agentId
      const model = modelById.get(binding.agentId)
      out.push({
        id: `context_uncalibrated_coverage:${binding.agentId}`,
        // Deliberately below context_overflow_risk's 'high': this is an absence of coverage,
        // not an imminent overflow, and it persists until someone confirms a window. Ranking
        // it equal would let a standing condition crowd out live risks.
        severity: 'medium',
        kind: 'context_uncalibrated_coverage',
        title: model
          ? `Context unmanaged: ${label} runs an unrecognised model`
          : `Context unmanaged: ${label} has no recorded model`,
        detail:
          `Agent ${label} (${binding.agentId}) reports model ${model ? `"${model}"` : '(none recorded)'}, ` +
          'which matches neither the 1M nor the 200k window list in src/core/context-measurement.ts. ' +
          'Its context samples are marked calibrated:false, so the runtime deliberately issues no ' +
          'compact or clear directive for this pane and it can fill its window with no warning. ' +
          'Resolve by confirming the window with the operator and adding the identity to the correct ' +
          'list under the admission rule — not by guessing, which is the defect class 1b840e28 was about.'
      })
      continue
    }
    const pct = binding.contextUsage?.pct
    const family = familyById.get(binding.agentId)
    const policy = resolveFamilyContextPolicy(workspacePolicy, family)
    if (typeof pct !== 'number' || pct < policy.hardPct) continue
    const label = labelById.get(binding.agentId) || binding.agentId
    const nn = Math.round(pct)
    out.push({
      id: `context_overflow_risk:${binding.agentId}`,
      severity: 'high',
      kind: 'context_overflow_risk',
      title: `Context overflow risk: ${label} at ${nn}%`,
      // The alert stays for a disabled family, because the risk is real, but it must not claim a
      // directive is on its way when the operator switched them off.
      detail: policy.mode === 'disabled'
        ? `Agent ${label} (${binding.agentId}) context usage is ${nn}% (>= hard threshold ${policy.hardPct}%). Codorq context lifecycle handling is disabled for ${family ?? 'this family'}, so no directive or command will be sent; act on the pane manually.`
        : `Agent ${label} (${binding.agentId}) context usage is ${nn}% (>= hard threshold ${policy.hardPct}%). A codorq-compact directive is being issued; if the next heartbeat does not show a drop, escalate.`
    })
  }
  return out
}

// Per-agent record of the last compact directive: when it was sent, the pct measured at
// that time (to detect a subsequent no-drop), and whether it has already been escalated
// (so escalation fires at most once per directive cycle).
export interface LastContextDirective {
  atMs: number
  pct: number
  escalated: boolean
}

export interface ContextPolicyDeps {
  now(): number
  getLastDirective(agentId: string): LastContextDirective | undefined
  setLastDirective(agentId: string, value: LastContextDirective): void
  // Task-boundary state for one agent. Absent (or an undefined answer) means "unknown", which
  // resolves to the compact path — a caller that cannot see the task graph never triggers a clear.
  getTaskBoundaryState?(agentId: string): TaskBoundaryState | undefined
  // Durable lifecycle cycles (task ecf52da7). Absent means the caller has no store: directives then
  // go out without a cycle and say so, and nothing is ever driven.
  lifecycle?: ContextLifecycleDeps
  // Injects the directive text into the agent's pane REUSING the existing wake/check-in
  // busy-gating, so it only lands at a turn boundary (never mid-turn). Returns the
  // delivery outcome so cooldown only starts on a successful send.
  injectCompactDirectiveAsync(input: {
    cycleId?: string
    driver?: LifecycleDirectiveCycle['driver']
    agent: AgentInstanceRecord
    binding: TerminalBindingRecord
    prompt: string
    pct: number
    threshold: number
    action: ContextPolicyAction
    leadHandoffRecovery?: boolean
  }): Promise<{ ok: boolean; reason?: string; cycleOutcomeHandled?: boolean }>
  recordCompactDirectiveEventAsync(input: {
    agent: AgentInstanceRecord
    binding: TerminalBindingRecord
    pct: number
    threshold: number
    action: ContextPolicyAction
    outcome: string
  }): Promise<void>
  runtimeLogger?: RuntimeLogger
}

export interface ContextLifecycleDeps {
  /** Open cycles for the workspace, read once per tick. */
  openCycles: ContextLifecycleCycleView[]
  /** Null when the binding carries no runtime session, which a cycle cannot be bound without. */
  createCycleAsync(input: {
    agent: AgentInstanceRecord
    binding: TerminalBindingRecord
    action: 'compact' | 'clear'
    mode: ContextLifecycleMode
    threshold: number
    pct: number
  }): Promise<ContextLifecycleCycleView | null>
  markDeliveredAsync(cycleId: string): Promise<void>
  supersedeAsync(cycleId: string, outcome: string): Promise<void>
  retireUndeliveredForUsageAsync?(cycle: ContextLifecycleCycleView): Promise<boolean>
  recordOutcomeAsync(cycleId: string, outcome: string): Promise<void>
  remindOperatorAsync?(input: { cycle: ContextLifecycleCycleView; agent: AgentInstanceRecord; binding: TerminalBindingRecord; intervalMs: number; hard: boolean; nowMs: number }): Promise<void>
  /** Records the pending relief progress (first qualifying sample, or the latest clearing one) of an awaiting cycle. */
  recordUsageReliefAsync?(cycleId: string, state: ContextUsageReliefState): Promise<void>
  /** False when the cycle was no longer awaiting, so the caller must not treat it as released. */
  releaseForUsageReliefAsync?(cycleId: string, state: ContextUsageReliefState): Promise<boolean>
}

/** Whether the runtime, rather than the operator, will run the command once the cycle is acknowledged. */
export function lifecycleDriver(mode: ContextLifecycleMode, family: string | null | undefined, action: 'compact' | 'clear', issuedMode: ContextLifecycleMode | undefined): 'runtime' | 'operator' {
  // Issuance authority is immutable. A policy change can restrict a cycle, but
  // cannot upgrade an old manual request or infer authority from a missing mode.
  return mode === 'automatic' && issuedMode === 'automatic' && resolveLifecycleCommand(family, action) ? 'runtime' : 'operator'
}

export function lifecycleDeliveryIsUncertain(cycle: Pick<ContextLifecycleCycleView, 'lastOutcome' | 'instructionReserved'>): boolean {
  return Boolean(cycle.instructionReserved) ||
    /^deferred:(?:delivery_failed|prompt_unsubmitted|prompt_consumed_without_submitted_turn|prompt_insertion_unverified|prompt_ownership_unverified|prompt_ownership_changed|delivery_write_failed|delivery_verification_failed)$/.test(cycle.lastOutcome ?? '')
}

// Budget preflight writes nothing. Keep its exact cycle retryable without hammering a narrow
// composer each scheduler tick; a shorter directive or resized pane can recover on the next try.
const COMPOSER_BUDGET_RETRY_MS = 30_000

// Orchestration: evaluate every live agent (INCLUDING the lead — leads are the primary
// target) against its family's policy, and deliver at most one lifecycle cycle per pane.
// Injection + busy-gating are reused via deps; the hard-threshold alert is derived
// separately (deriveContextOverflowRiskChecks) so it is not entangled with cooldown.
//
// No path here drives a keystroke. A compact or clear is only ever run by the ready-cycle
// executor, after the exact cycle was acknowledged against a written checkpoint; the old
// hard-no-drop escalation, which pasted /compact into a pane that never checkpointed, now
// marks the cycle for the operator instead.
export async function evaluateAndInjectContextPolicyAsync(
  deps: ContextPolicyDeps,
  input: {
    workspace: Pick<WorkspaceRecord, 'metadata' | 'leadAgentId'> | null | undefined
    bindings: TerminalBindingRecord[]
    agents: AgentInstanceRecord[]
  }
): Promise<Map<string, ContextProtectionState>> {
  const workspacePolicy = resolveContextPolicy(input.workspace?.metadata)
  const nowMs = deps.now()
  const agentById = new Map(input.agents.map((a) => [a.id, a]))
  const leadAgentId = input.workspace?.leadAgentId
  const protection = new Map<string, ContextProtectionState>()
  const openCycles = deps.lifecycle?.openCycles ?? []

  for (const binding of input.bindings) {
    const open = openCycles.find((cycle) => cycle.agentId === binding.agentId && cycle.bindingId === binding.id &&
      cycle.sessionId === binding.sessionId && cycle.sessionId === agentById.get(binding.agentId)?.sessionId &&
      ['pending', 'ready', 'awaiting_operator', 'command_delivered'].includes(cycle.status))
    // A quiet pane still owes its manual operator action; heartbeat age is not dismissal.
    if (!bindingIsEligibleForContextPolicy(binding) && !(open?.status === 'awaiting_operator' && (binding.status === 'live' || binding.status === 'stale'))) continue
    const agent = agentById.get(binding.agentId)
    if (!agent || (agent.status !== 'active' && agent.status !== 'idle')) continue

    const policy = resolveFamilyContextPolicy(workspacePolicy, agent.family)
    // Disabled means no lifecycle side effect of any kind for this family — including a protection
    // hold, which would otherwise withhold ordinary task wakes from a pane the operator asked
    // Codorq to leave alone.
    if (policy.mode === 'disabled') continue

    const reset = openCycles.find((cycle) => cycle.agentId === agent.id && cycle.bindingId === binding.id &&
      ((cycle.status === 'completed' && cycle.lastOutcome?.startsWith('completed:observed_')) ||
        (cycle.status === 'superseded' && cycle.lastOutcome === 'superseded:compacted_after_checkpoint')))
    const resetAt = reset?.completedAt ? Date.parse(reset.completedAt) : NaN
    // A relief watermark only says pressure was last observed low at that time. It fences older
    // samples like a reset does, but the reset finder above stays native-only, so nothing reads it
    // as proof that a /clear or /compact ran.
    const reliefAt = openCycles.reduce((latest, cycle) => cycle.agentId === agent.id && cycle.bindingId === binding.id
      ? Math.max(latest, usageReliefWatermarkMs(cycle.usageRelief) || -Infinity) : latest, -Infinity)
    const fenceAt = Math.max(Number.isFinite(resetAt) ? resetAt : -Infinity, reliefAt)
    // Acknowledging a checkpoint does not perform the reset. Keep the same cycle actionable
    // for the operator before the non-pending-cycle early return, regardless of usage/fingerprint.
    if (open?.status === 'awaiting_operator') {
      if (policy.mode === 'automatic' && isLegacyModelGatedCodexCompact(open)) continue
      if (binding.sessionId !== open.sessionId || agent.sessionId !== open.sessionId) continue
      const intervalMs = Math.max(1, policy.cooldownMinutes) * 60_000
      const lastReminder = Date.parse(open.operatorRemindedAt || open.acknowledgedAt || open.issuedAt)
      const sample = binding.contextUsage
      const sampleAt = Date.parse(sample?.sourceEventAt || sample?.measuredAt || '')
      const hard = sample?.calibrated !== false && typeof sample?.pct === 'number' && sample.pct >= policy.hardPct &&
        Number.isFinite(sampleAt) && sampleAt <= nowMs && nowMs - sampleAt <= TERMINAL_BINDING_STALE_WINDOW_MS &&
        (!Number.isFinite(fenceAt) || sampleAt > fenceAt)
      if (open.baselineUsage && (!open.tmuxPaneId || open.tmuxPaneId === binding.tmuxPaneId) &&
        deps.lifecycle?.recordUsageReliefAsync && deps.lifecycle.releaseForUsageReliefAsync) {
        const step = evaluateUsageRelief({
          baseline: open.baselineUsage,
          relief: open.usageRelief,
          sample,
          model: agent.model,
          boundaryClearPct: policy.boundaryClearPct,
          fenceAtMs: Math.max(fenceAt, Date.parse(open.checkpointAt ?? '') || -Infinity, Date.parse(open.acknowledgedAt ?? '') || -Infinity),
          nowMs
        })
        if (step.kind === 'release' && await deps.lifecycle.releaseForUsageReliefAsync(open.id, step.state)) continue
        if (step.kind === 'record_first' || step.kind === 'clear') await deps.lifecycle.recordUsageReliefAsync(open.id, step.state)
      }
      if ((Number.isFinite(lastReminder) && nowMs - lastReminder >= intervalMs) || (hard && !open.hardNotifiedAt)) {
        await deps.lifecycle?.remindOperatorAsync?.({ cycle: open, agent, binding, intervalMs, hard, nowMs })
      }
      // Manual pending cycles never gate normal work or ask for a second checkpoint.
      continue
    }
    // Explicit source boundaries fence pre-reset samples, including late/reordered heartbeats.
    // They cannot dismiss a later manual request or prevent its usage-independent reminders.
    if (Number.isFinite(fenceAt) && (!binding.contextUsage ||
      !Number.isFinite(Date.parse(binding.contextUsage.sourceEventAt ?? '')) || Date.parse(binding.contextUsage.sourceEventAt ?? '') <= fenceAt ||
      Date.parse(binding.contextUsage.sourceEventAt ?? '') > nowMs)) continue
    // The in-memory cooldown is lost on restart; a delivered cycle carries the same facts durably.
    let recordedLast = deps.getLastDirective(agent.id)
    // Resolution happens in request-scoped MemoryService instances. Their local map cannot
    // clear the scheduler's copy; the exact durable disposition fences only older cooldowns.
    const disposition = openCycles.find(cycle => cycle.agentId === agent.id && cycle.bindingId === binding.id &&
      cycle.sessionId === binding.sessionId && cycle.family === agent.family && cycle.tmuxPaneId === binding.tmuxPaneId &&
      ((cycle.status === 'superseded' && /^superseded:(retry|retire)_by_(operator|lead:.+)$/.test(cycle.lastOutcome ?? '')) ||
        (cycle.status === 'completed' && /^completed:manual_by_(operator|lead:.+)$/.test(cycle.lastOutcome ?? ''))))
    const dispositionAt = Date.parse(disposition?.updatedAt ?? '')
    if (disposition && Number.isFinite(dispositionAt) && dispositionAt <= nowMs && (!recordedLast || recordedLast.atMs <= dispositionAt)) {
      recordedLast = disposition.lastOutcome?.startsWith('superseded:retry_by_') ? undefined
        : disposition.status === 'completed' ? { atMs: dispositionAt, pct: disposition.pct, escalated: false }
          : recordedLast ?? (disposition.deliveredAt ? { atMs: Date.parse(disposition.deliveredAt), pct: disposition.pct, escalated: false } : undefined)
    }
    const resetLast = Number.isFinite(resetAt) && (!recordedLast || recordedLast.atMs < resetAt)
      ? { atMs: resetAt, pct: reset!.pct, escalated: false } : recordedLast
    const deliveredLast = open?.deliveredAt && open.family === agent.family && open.tmuxPaneId === binding.tmuxPaneId
      ? { atMs: Date.parse(open.deliveredAt), pct: open.pct, escalated: (open.lastOutcome ?? '').startsWith('escalated') }
      : undefined
    // A historical disposition/reset is a floor, not a replacement for a later delivery.
    // Keep the selected delivery's percentage/escalation evidence together with its timestamp;
    // on a tie retain the existing floor rather than inventing causal ordering.
    const last = deliveredLast && Number.isFinite(deliveredLast.atMs) && deliveredLast.atMs <= nowMs &&
      (!resetLast || deliveredLast.atMs > resetLast.atMs) ? deliveredLast : resetLast
    const decision = evaluateContextPolicyDecision({
      pct: binding.contextUsage?.pct,
      calibrated: binding.contextUsage?.calibrated,
      isLead: (!!leadAgentId && agent.id === leadAgentId) || agent.roles?.includes('lead') === true,
      family: agent.family,
      policy,
      boundary: deps.getTaskBoundaryState?.(agent.id) ?? null,
      lastDirectiveAtMs: last?.atMs ?? null,
      lastDirectivePct: last?.pct ?? null,
      lastDirectiveEscalated: last?.escalated ?? false,
      nowMs
    })
    // Record protection before acting on the decision, so a pane stays protected even when the
    // directive itself is skipped this tick (a busy pane, an injection failure, a cycle already
    // in hand).
    //
    // Cooldown is where the hard threshold earns its distinction. A directive already sent and
    // still in cooldown leaves an unanswered instruction outstanding, and at or above hardPct the
    // pane has no runway left, so protection must persist for the whole cooldown. Below hardPct it
    // must not: cooldownMinutes defaults to 20, and holding an 80% pane off all work for twenty
    // minutes because it ignored one soft directive costs more throughput than the directive saves.
    // Once the soft directive has gone out, a soft pane goes back to being workable.
    const hard = decision.pct >= policy.hardPct
    const protectedByCooldown = decision.action === 'none' && decision.reason === 'cooldown' && hard
    if (decision.action !== 'none' || protectedByCooldown) {
      protection.set(agent.id, {
        action: decision.action,
        pct: decision.pct,
        threshold: decision.threshold,
        reason: decision.reason,
        hard
      })
    }
    if (decision.action === 'none') {
      if (open && open.status === 'pending' && !open.deliveredAt && !open.acknowledgedAt &&
        !open.checkpointAt && !lifecycleDeliveryIsUncertain(open) &&
        (decision.reason === 'below_soft' || decision.reason === 'below_clear_floor') &&
        typeof open.threshold === 'number') {
        const freshPct = freshPendingCycleUsagePct(open, agent, binding, nowMs)
        if (freshPct !== undefined && freshPct < open.threshold) {
          await deps.lifecycle?.retireUndeliveredForUsageAsync?.(open)
        }
      }
      continue
    }

    const threshold = decision.threshold ?? 0

    // A cycle past its acknowledgement belongs to the executor or the operator. Prompting the
    // agent again would only spend the context this is meant to protect (finding 47d1b345), and
    // the cycle row already says why nothing is sent, so no per-tick event is written either.
    if (open && open.status !== 'pending') continue
    // A failed delivery may already have inserted text. Persist this fence in
    // the cycle row so even a restart cannot append the same prompt each tick.
    // Busy/input-gated refusals did not paste anything and remain retryable.
    if (open && lifecycleDeliveryIsUncertain(open)) continue
    if (open?.lastOutcome === 'deferred:prompt_exceeds_composer_budget') {
      const attemptedAt = Date.parse(open.updatedAt ?? '')
      if (Number.isFinite(attemptedAt) && nowMs - attemptedAt < COMPOSER_BUDGET_RETRY_MS) continue
    }

    if (decision.action === 'escalate') {
      // The directive went out, the pane is past hard and has not moved. Before cycles this pasted
      // /compact straight into the pane; that is exactly the unconsented, un-checkpointed keystroke
      // the lifecycle contract forbids, so it becomes an operator-visible outcome instead.
      if (last) deps.setLastDirective(agent.id, { atMs: last.atMs, pct: decision.pct, escalated: true })
      if (open) await deps.lifecycle!.recordOutcomeAsync(open.id, 'escalated:unanswered_at_hard')
      await deps.recordCompactDirectiveEventAsync({
        agent, binding, pct: decision.pct, threshold, action: 'escalate', outcome: 'escalated:operator_attention'
      })
      continue
    }

    const lifecycleAction = decision.action === 'clear' ? 'clear' : 'compact'
    let cycle: ContextLifecycleCycleView | null = null
    if (open && !open.deliveredAt && open.action === lifecycleAction) {
      // A directive that never reached the pane is retried under the same cycle: a busy pane must
      // neither receive two prompts nor burn a cycle per tick it stays busy.
      // Keep its original mode/threshold/age as issuance evidence. Current policy
      // still decides whether to notify; driver selection intersects both modes.
      cycle = open
    } else {
      if (open) await deps.lifecycle!.supersedeAsync(open.id, open.deliveredAt ? 'superseded:unanswered_past_cooldown' : 'superseded:action_changed')
      cycle = deps.lifecycle
        ? await deps.lifecycle.createCycleAsync({ agent, binding, action: lifecycleAction, mode: policy.mode, threshold, pct: decision.pct })
        : null
    }
    const directiveCycle = cycle ? { id: cycle.id, driver: lifecycleDriver(policy.mode, agent.family, lifecycleAction, cycle.mode) } : undefined

    let result: Awaited<ReturnType<ContextPolicyDeps['injectCompactDirectiveAsync']>>
    try {
      result = await deps.injectCompactDirectiveAsync({
        cycleId: cycle?.id,
        driver: directiveCycle?.driver,
        agent,
        binding,
        prompt: decision.action === 'clear'
          ? formatClearDirective(decision.pct, agent.family, directiveCycle)
          : formatCompactDirective(decision.pct, directiveCycle, agent.family),
        pct: decision.pct,
        threshold,
        action: decision.action
      })
    } catch (err) {
      deps.runtimeLogger?.warn('memory-service', 'context-compact-inject-failed', {
        agentId: agent.id,
        error: err instanceof Error ? err.message : String(err)
      })
      continue
    }

    // Cooldown starts only on a successful send; a busy-gated skip retries next tick.
    if (result.ok) {
      deps.setLastDirective(agent.id, { atMs: nowMs, pct: decision.pct, escalated: false })
      if (cycle && !result.cycleOutcomeHandled) await deps.lifecycle!.markDeliveredAsync(cycle.id)
    } else if (cycle && !result.cycleOutcomeHandled) {
      await deps.lifecycle!.recordOutcomeAsync(cycle.id, `deferred:${result.reason ?? 'unknown'}`)
    }

    await deps.recordCompactDirectiveEventAsync({
      agent,
      binding,
      pct: decision.pct,
      threshold,
      action: decision.action,
      outcome: result.ok ? (cycle ? 'sent' : 'sent:no_cycle') : `skipped:${result.reason ?? 'unknown'}`
    })
  }

  return protection
}
