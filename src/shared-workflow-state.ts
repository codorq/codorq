import type { TaskKind } from './shared-task-kinds.js'

export type WorkflowType = 'delivery' | 'review' | 'analysis'
export type WorkflowPhase = 'planning' | 'execution' | 'review' | 'analysis'
export type PlanningSlaSize = 'small' | 'medium' | 'large'
export type DeliveryPlanStatus = 'not_started' | 'in_progress' | 'approved' | 'changes_required'
export type ReviewStatus = 'not_started' | 'in_progress' | 'complete'
export type AnalysisStatus = 'not_started' | 'in_progress' | 'complete'

export interface WorkflowRosterEntry {
  family: string
  role: string
  label?: string
  intervalSec?: string | number
  model?: string
  profile?: string
}

export interface SummaryWorkflowState {
  workflow: WorkflowType
  phase: WorkflowPhase
  planStatus?: DeliveryPlanStatus
  reviewStatus?: ReviewStatus
  analysisStatus?: AnalysisStatus
  executionReady: boolean
  starterSpec?: string
  starterTitle?: string
  starterRoster?: WorkflowRosterEntry[]
  livingBrief?: string
}

export interface PlanningSlaWindow {
  size: PlanningSlaSize
  startAt: string
  decisionGateAt: string
  lockGateAt: string
  planningDeadlineAt: string
}

const PLANNING_SLA_MINUTES: Record<PlanningSlaSize, { decision: number; lock: number; deadline: number }> = {
  small: { decision: 10, lock: 20, deadline: 30 },
  medium: { decision: 30, lock: 60, deadline: 90 },
  large: { decision: 60, lock: 120, deadline: 180 }
}

export function normalizePlanningSlaSize(value: unknown, fallback: PlanningSlaSize = 'medium'): PlanningSlaSize {
  return value === 'small' || value === 'medium' || value === 'large' ? value : fallback
}

export function buildPlanningSlaWindow(size: PlanningSlaSize = 'medium', startAtMs = Date.now()): PlanningSlaWindow {
  const startAt = new Date(startAtMs).toISOString()
  const offsets = PLANNING_SLA_MINUTES[size]
  return {
    size,
    startAt,
    decisionGateAt: new Date(startAtMs + offsets.decision * 60_000).toISOString(),
    lockGateAt: new Date(startAtMs + offsets.lock * 60_000).toISOString(),
    planningDeadlineAt: new Date(startAtMs + offsets.deadline * 60_000).toISOString()
  }
}

export function normalizeWorkflowType(value: unknown): WorkflowType {
  if (value === 'review' || value === 'analysis') return value
  return 'delivery'
}

export function readWorkflowState(metadata: Record<string, unknown> | undefined): SummaryWorkflowState | null {
  if (!metadata) return null
  const workflow = normalizeWorkflowType(metadata.workflow)
  const phase = normalizeWorkflowPhase(metadata.phase, workflow)
  return {
    workflow,
    phase,
    planStatus: normalizePlanStatus(metadata.planStatus),
    reviewStatus: normalizeReviewStatus(metadata.reviewStatus),
    analysisStatus: normalizeAnalysisStatus(metadata.analysisStatus),
    executionReady: metadata.executionReady === true,
    starterSpec: readOptionalString(metadata.starterSpec),
    starterTitle: readOptionalString(metadata.starterTitle),
    starterRoster: normalizeRoster(metadata.starterRoster),
    livingBrief: readOptionalString(metadata.livingBrief)
  }
}

export function writeWorkflowState(
  metadata: Record<string, unknown> | undefined,
  patch: Partial<SummaryWorkflowState>
): Record<string, unknown> {
  const current = readWorkflowState(metadata) || {
    workflow: normalizeWorkflowType(patch.workflow),
    phase: normalizeWorkflowPhase(patch.phase, normalizeWorkflowType(patch.workflow)),
    executionReady: false
  }

  const next: SummaryWorkflowState = {
    ...current,
    ...patch,
    workflow: normalizeWorkflowType(patch.workflow ?? current.workflow),
    phase: normalizeWorkflowPhase(patch.phase ?? current.phase, patch.workflow ?? current.workflow),
    executionReady: patch.executionReady ?? current.executionReady ?? false,
    starterSpec: patch.starterSpec ?? current.starterSpec,
    starterTitle: patch.starterTitle ?? current.starterTitle,
    starterRoster: patch.starterRoster ?? current.starterRoster,
    livingBrief: patch.livingBrief ?? current.livingBrief
  }

  return {
    ...(metadata || {}),
    workflow: next.workflow,
    phase: next.phase,
    planStatus: next.planStatus,
    reviewStatus: next.reviewStatus,
    analysisStatus: next.analysisStatus,
    executionReady: next.executionReady,
    starterSpec: next.starterSpec,
    starterTitle: next.starterTitle,
    starterRoster: next.starterRoster,
    livingBrief: next.livingBrief
  }
}

export function defaultWorkflowStateForStart(input: {
  workflow: WorkflowType
  title: string
  spec?: string
  roster?: WorkflowRosterEntry[]
}): SummaryWorkflowState {
  return {
    workflow: input.workflow,
    phase: input.workflow === 'delivery' ? 'planning' : input.workflow,
    planStatus: input.workflow === 'delivery' ? 'in_progress' : undefined,
    reviewStatus: input.workflow === 'review' ? 'in_progress' : undefined,
    analysisStatus: input.workflow === 'analysis' ? 'in_progress' : undefined,
    executionReady: false,
    starterSpec: input.spec || undefined,
    starterTitle: input.title,
    starterRoster: input.roster
  }
}

export function normalizeWorkflowPhase(value: unknown, workflow: WorkflowType = 'delivery'): WorkflowPhase {
  if (value === 'planning' || value === 'execution' || value === 'review' || value === 'analysis') return value
  return workflow === 'delivery' ? 'planning' : workflow
}

export function normalizePlanStatus(value: unknown): DeliveryPlanStatus | undefined {
  if (value === 'not_started' || value === 'in_progress' || value === 'approved' || value === 'changes_required') {
    return value
  }
  return undefined
}

export function normalizeReviewStatus(value: unknown): ReviewStatus | undefined {
  if (value === 'not_started' || value === 'in_progress' || value === 'complete') return value
  return undefined
}

export function normalizeAnalysisStatus(value: unknown): AnalysisStatus | undefined {
  if (value === 'not_started' || value === 'in_progress' || value === 'complete') return value
  return undefined
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function normalizeRoster(value: unknown): WorkflowRosterEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const roster = value
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
    .map((entry) => ({
      family: readOptionalString(entry.family) || 'codex',
      role: readOptionalString(entry.role) || 'dev',
      label: readOptionalString(entry.label),
      intervalSec:
        typeof entry.intervalSec === 'string' || typeof entry.intervalSec === 'number'
          ? entry.intervalSec
          : undefined,
      model: readOptionalString(entry.model),
      profile: readOptionalString(entry.profile)
    }))
  return roster.length > 0 ? roster : undefined
}

export function isWorkflowSummaryTask(metadata: Record<string, unknown> | undefined): boolean {
  return Boolean(readWorkflowState(metadata))
}

export function summarizeWorkflowForTaskKind(kind: TaskKind): WorkflowType {
  return kind === 'pr_review' || kind === 'doc_review'
    ? 'review'
    : kind === 'plan_prep' || kind === 'plan_review' || kind === 'qa_strategy' || kind === 'spec_prep' || kind === 'research' || kind === 'coordination'
      ? 'analysis'
      : 'delivery'
}

export function sameWorkflowState(
  left: Pick<SummaryWorkflowState, 'workflow' | 'phase' | 'planStatus' | 'reviewStatus' | 'analysisStatus' | 'executionReady'>,
  right: Pick<SummaryWorkflowState, 'workflow' | 'phase' | 'planStatus' | 'reviewStatus' | 'analysisStatus' | 'executionReady'>
): boolean {
  return (
    left.workflow === right.workflow &&
    left.phase === right.phase &&
    left.planStatus === right.planStatus &&
    left.reviewStatus === right.reviewStatus &&
    left.analysisStatus === right.analysisStatus &&
    left.executionReady === right.executionReady
  )
}
