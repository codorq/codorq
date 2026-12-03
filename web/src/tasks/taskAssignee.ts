import type { TaskNode } from '../types'

export type TaskAssignee = {
  id?: string
  label: string
  ownerFamily?: string
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * `metadata.assignedAgentId` is the only field the runtime clears when an assignment ends, so it is
 * the only field that can answer "who holds this task now". Everything that used to feed this
 * answer survives the assignment it describes: `ownerAgent` is the family that owns the work
 * (`claude`, `codex`, `human`), never an instance; `metadata.routing` is dispatch bookkeeping kept
 * for history; `assignedDisplayName` is a label written beside an id and never erased with it. Each
 * of those made a recovered task keep rendering its previous holder, and — because the assignment
 * filter reads the same resolution — kept it out of the Unassigned view that exists to find it.
 * The display name is still preferred over a bare id when the live roster has nothing better, but
 * only ever as the label of an assignment that currently exists.
 */
export function resolveTaskAssignee(
  task: TaskNode,
  agentLabel?: (id: string) => string | undefined
): TaskAssignee {
  const ownerFamily = readString(task.ownerAgent)
  const assignedAgentId = readString(task.metadata?.assignedAgentId)
  if (!assignedAgentId) return { label: 'unassigned', ownerFamily }
  return {
    id: assignedAgentId,
    label: agentLabel?.(assignedAgentId) ?? readString(task.metadata?.assignedDisplayName) ?? assignedAgentId,
    ownerFamily
  }
}
