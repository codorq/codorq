import { sodExceptionFor } from '../../../src/core/sod-exception.js'
import type { NamespaceAgentEntry, TaskEvent } from '../types'
import { agentSatisfiesRequiredRoles } from '../utils'

type ReassignTask = {
  id: string
  status: string
  complexity?: number
  metadata?: {
    assignedAgentId?: string
    requiredRoles?: string[]
    lastImplementerAgentId?: string
    lastReviewerAgentId?: string
    [key: string]: unknown
  }
}

/**
 * `expired` means the identity is real but no longer reachable — not live, not active, or its
 * terminal transport is gone. That is the one class an operator sometimes still wants to target on
 * purpose (re-pinning ownership after a crash), so it is hidden rather than forbidden. `blocked`
 * covers roles, capability tier, unauthorized participation conflicts, and the
 * task's own stage.
 */
export type ReassignmentCandidateAvailability = 'eligible' | 'expired' | 'blocked'

export type ReassignmentCandidate = {
  agent: NamespaceAgentEntry
  availability: ReassignmentCandidateAvailability
  disabledReason?: string
}

export type ReassignmentCandidateOption = ReassignmentCandidate & {
  label: string
  disabled: boolean
}

const ACTIVE_STATUSES = new Set(['in_progress', 'review_in_progress', 'qa_in_progress'])
const TERMINAL_STATUSES = new Set(['done', 'cancelled'])

export function getTaskReassignmentRequiredRoles(task: ReassignTask | undefined): string[] {
  if (!task) return []
  if (task.status === 'ready_for_review' || task.status === 'review_in_progress') return ['reviewer']
  if (task.status === 'ready_for_qa' || task.status === 'qa_in_progress') return ['qa']
  const routing = readRecord(task.metadata?.routing)
  const routingRoles = readStringArray(routing?.requiredRoles)
  if ((task.status === 'changes_required' || task.status === 'qa_failed') && routingRoles.length > 0) {
    return routingRoles
  }
  return readStringArray(task.metadata?.requiredRoles)
}

export function buildReassignmentCandidates(
  task: ReassignTask | undefined,
  agents: NamespaceAgentEntry[],
  taskEvents: TaskEvent[]
): ReassignmentCandidate[] {
  const requiredRoles = getTaskReassignmentRequiredRoles(task)
  const stageActors = task ? readStageActors(task, taskEvents) : { implementerId: undefined, reviewerId: undefined }

  return agents.map((agent) => ({
    agent,
    ...classifyCandidate(task, agent, requiredRoles, stageActors)
  }))
}

const AVAILABILITY_ORDER: ReassignmentCandidateAvailability[] = ['eligible', 'expired', 'blocked']

/**
 * A reassign menu that lists every agent with a reason attached reads as a menu of choices, and the
 * operator picks the wrong one — an expired twin, an agent that cannot hold the stage. Default to
 * what can actually be assigned right now; everything else waits behind the escape hatch.
 *
 * Labels are disambiguated against the full candidate set, not the visible slice, so revealing the
 * hidden identities never changes what an already-visible option says it will do.
 */
export function selectReassignmentCandidates(
  candidates: ReassignmentCandidate[],
  options: { showExpired?: boolean } = {}
): ReassignmentCandidateOption[] {
  const duplicated = new Set<string>()
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const name = candidate.agent.displayName
    if (seen.has(name)) duplicated.add(name)
    seen.add(name)
  }

  const visible = options.showExpired
    ? [...candidates].sort(
        (a, b) => AVAILABILITY_ORDER.indexOf(a.availability) - AVAILABILITY_ORDER.indexOf(b.availability)
      )
    : candidates.filter((candidate) => candidate.availability === 'eligible')

  return visible.map((candidate) => ({
    ...candidate,
    label: candidateLabel(candidate, duplicated.has(candidate.agent.displayName)),
    disabled: candidate.availability === 'blocked'
  }))
}

function candidateLabel(candidate: ReassignmentCandidate, needsIdentityContext: boolean): string {
  const { agent } = candidate
  const identity = needsIdentityContext ? `${agent.displayName} (${agent.id})` : agent.displayName
  const roles = agent.roles.join(', ') || agent.family
  return `${identity} · ${roles}${candidate.disabledReason ? ` · ${candidate.disabledReason}` : ''}`
}

function classifyCandidate(
  task: ReassignTask | undefined,
  agent: NamespaceAgentEntry,
  requiredRoles: string[],
  stageActors: { implementerId?: string; reviewerId?: string }
): { availability: ReassignmentCandidateAvailability; disabledReason?: string } {
  const blocked = (disabledReason: string) => ({ availability: 'blocked' as const, disabledReason })
  const expired = (disabledReason: string) => ({ availability: 'expired' as const, disabledReason })

  if (!task) return blocked('Task is not loaded.')
  if (agent.id === task.metadata?.assignedAgentId) return blocked('Already assigned.')
  if (TERMINAL_STATUSES.has(task.status)) return blocked('Terminal tasks cannot be reassigned.')
  if (ACTIVE_STATUSES.has(task.status)) return blocked('Task is active; move it to a queue stage before reassignment.')
  // The non-waivable rules are tested before reachability so that an agent which is both
  // unreachable and rule-violating classifies as `blocked`, not `expired`. The other order lets the
  // escape hatch offer an offline agent that also breaks separation of duties, and labels it with
  // the reason that does not matter ("Agent is not live") instead of the one that does.
  if (requiredRoles.length > 0 && !agentSatisfiesRequiredRoles(agent.roles, requiredRoles)) {
    return blocked(`Needs role: ${requiredRoles.join(' or ')}.`)
  }
  const tier = readCapabilityTier(agent)
  if (tier !== undefined && task.complexity !== undefined && tier < task.complexity) {
    return blocked(`Capability tier ${tier} is below task complexity ${task.complexity}.`)
  }
  if (!sodExceptionFor(task.metadata, task.status, agent.id) && task.status === 'ready_for_review' && stageActors.implementerId === agent.id) {
    return blocked('Implementer cannot review their own work.')
  }
  if (!sodExceptionFor(task.metadata, task.status, agent.id) && task.status === 'ready_for_qa') {
    if (stageActors.reviewerId === agent.id) return blocked('Reviewer cannot QA their own review.')
    if (stageActors.implementerId === agent.id) return blocked('Implementer cannot QA their own work.')
  }
  if (agent.status !== 'active') return expired(`Agent is ${agent.status}, not active.`)
  if (!agent.isLive) return expired('Agent is not live.')
  if (agent.terminalBinding?.status === 'transport_dead') return expired('Terminal binding is transport-dead.')
  if (agent.terminalBinding?.status === 'replaced') return expired('Terminal binding was replaced.')
  if (agent.terminalBinding?.availability === 'unavailable') return expired('Terminal process is unavailable.')
  if (agent.terminalBinding?.status === 'stale' && agent.terminalBinding.availability !== 'verified') return expired('Terminal availability is unverified; heartbeat is stale.')
  if (agent.terminalBinding?.availability === 'unverified') return expired('Terminal availability is unverified.')
  return { availability: 'eligible' }
}

function readStageActors(task: ReassignTask, taskEvents: TaskEvent[]): { implementerId?: string; reviewerId?: string } {
  const routing = readRecord(task.metadata?.routing)
  const execution = readRecord(task.metadata?.execution)
  const lastTransition = readRecord(execution?.lastTransition)

  const implementerId =
    readString(task.metadata?.lastImplementerAgentId) ||
    readString(routing?.implementationAssignedAgentId) ||
    latestActorForStatus(task.id, taskEvents, 'ready_for_review') ||
    (lastTransition?.to === 'ready_for_review' ? readString(lastTransition.actorAgentId) : undefined)

  const reviewerId =
    readString(task.metadata?.lastReviewerAgentId) ||
    latestActorForStatus(task.id, taskEvents, 'ready_for_qa') ||
    (lastTransition?.to === 'ready_for_qa' ? readString(lastTransition.actorAgentId) : undefined)

  return { implementerId, reviewerId }
}

function latestActorForStatus(taskId: string, taskEvents: TaskEvent[], status: string): string | undefined {
  let latest: TaskEvent | undefined
  let latestTs = -Infinity
  for (const event of taskEvents) {
    if (event.taskId !== taskId || event.eventType !== 'task_updated') continue
    const payloadStatus = readRecord(event.payload?.status)
    if (payloadStatus?.to !== status) continue
    const ts = Date.parse(event.createdAt)
    if (Number.isFinite(ts) && ts > latestTs) {
      latest = event
      latestTs = ts
    }
  }
  return latest?.actorAgentId
}

function readCapabilityTier(agent: NamespaceAgentEntry): number | undefined {
  const topLevel = (agent as NamespaceAgentEntry & { capabilityTier?: unknown }).capabilityTier
  const metadata = agent.metadata
  const candidate = topLevel ?? metadata?.effectiveTier ?? metadata?.capabilityTier ?? metadata?.modelTier
  if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  if (typeof candidate === 'string') {
    const parsed = Number(candidate)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : []
}
