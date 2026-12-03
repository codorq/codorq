import { z } from 'zod'
import { evaluateReleaseDispatchPolicy, inheritedReleaseForMetadata, resolveInheritedReleaseAsync, ReleaseError, type InheritedRelease, type ReleaseExecutionMode } from './releases.js'
import type { TaskGraph, TaskRecord } from './task-record-types.js'

// An assertion of intended scope, never permission to change membership or execution gates.
export const ReleaseIntentSchema = z.object({
  releaseId: z.string().min(1).nullable(),
  reason: z.string().trim().min(1).max(500)
}).strict()

export function assertDeclaredReleaseScope(input: {
  taskId: string
  rootTaskId: string
  releaseId: string | null
  requestedReleaseId?: string | null
  intent?: unknown
  activeReleaseIds: readonly string[]
  requireIntent: boolean
}): void {
  const intent = input.intent === undefined ? undefined : ReleaseIntentSchema.parse(input.intent)
  const mismatch = input.requestedReleaseId !== undefined && input.requestedReleaseId !== input.releaseId ||
    intent !== undefined && intent.releaseId !== input.releaseId
  // An undeclared standalone root in Backlog stays there until someone moves it, whatever release is
  // active. Inherited membership and roots resolved into another release still need a declaration.
  const backlogRoot = input.rootTaskId === input.taskId && input.releaseId === null
  const implicitOtherScope = input.requireIntent && !backlogRoot && input.activeReleaseIds.length > 0 &&
    !input.activeReleaseIds.includes(input.releaseId ?? '') && input.requestedReleaseId === undefined && !intent
  if (mismatch || implicitOtherScope) {
    throw new ReleaseError('scope_mismatch',
      `scope_mismatch: Task ${input.taskId} resolves to ${input.releaseId ?? 'Backlog'} through root ${input.rootTaskId}. Correct the parent or declare matching releaseIntent {releaseId, reason} for intentional Backlog/future work; declaration never overrides inheritance.`,
      { taskId: input.taskId, rootTaskId: input.rootTaskId, resolvedReleaseId: input.releaseId,
        requestedReleaseId: input.requestedReleaseId, activeReleaseIds: [...input.activeReleaseIds] })
  }
}

function projectScope(task: TaskRecord, inherited: InheritedRelease, executionMode: ReleaseExecutionMode | null) {
  if (inherited && 'unresolvable' in inherited) return { unresolvable: inherited.unresolvable }
  const releaseId = inherited ? inherited.releaseId : task.releaseId ?? null
  return {
    releaseId,
    membership: releaseId ? 'release' : 'Backlog',
    rootTaskId: inherited?.rootTaskId ?? task.id,
    releaseExecution: task.releaseExecution ?? 'inherit',
    executionMode,
    releaseGate: releaseId && executionMode === null
      ? { eligible: false, detail: 'Release policy unavailable; refresh scope before acting.' }
      : evaluateReleaseDispatchPolicy({ executionMode, taskReleaseExecution: task.releaseExecution }),
    claimAuthority: 'existing_status_dependency_hold_role_sod_and_actor_guards'
  }
}

export function taskReleaseScope(task: TaskRecord, graph: TaskGraph) {
  const inherited = inheritedReleaseForMetadata(task.metadata, task.id, graph)
  if (inherited && 'unresolvable' in inherited) return { unresolvable: inherited.unresolvable }
  const releaseId = inherited ? inherited.releaseId : task.releaseId ?? null
  const release = releaseId ? graph.releasesById?.[releaseId] ?? graph.releases?.find(r => r.id === releaseId) : undefined
  return projectScope(task, inherited, release?.executionMode ?? null)
}

/** Mutation receipts need at most the existing bounded parent walk and one policy lookup. */
export async function taskReleaseScopeAsync(task: TaskRecord,
  getTask: (id: string) => Promise<Pick<TaskRecord, 'id' | 'metadata' | 'releaseId'> | null>,
  readExecutionMode: (id: string) => Promise<ReleaseExecutionMode | null>) {
  const inherited = await resolveInheritedReleaseAsync(task.id, task.metadata, getTask)
  if (inherited && 'unresolvable' in inherited) return { unresolvable: inherited.unresolvable }
  const releaseId = inherited ? inherited.releaseId : task.releaseId ?? null
  return projectScope(task, inherited, releaseId ? await readExecutionMode(releaseId) : null)
}
