import type { TaskGraphNode, TaskRecord } from './service.js'

// Explicit read projection for the pure health calculation. Full TaskGraph
// callers also satisfy this interface; projected readers never invent records.
export type DeliveryHealthNode = Pick<TaskGraphNode, 'id' | 'status' | 'updatedAt' | 'blockedBy'>
export interface DeliveryHealthView { tasks: DeliveryHealthNode[] }

export function deliveryHealthChildIds(task: Pick<TaskRecord, 'metadata'>): Set<unknown> {
  const childIds = new Set<unknown>()
  const delivery = task.metadata?.delivery as any
  if (delivery?.phases) {
    for (const phase of delivery.phases) {
      if (phase.childTaskIds) {
        for (const cid of phase.childTaskIds) childIds.add(cid)
      }
    }
  }
  return childIds
}
