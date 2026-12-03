import type { TaskRecord } from './task-record-types.js'

/** Same-status scheduler bookkeeping advances the CAS version, not delivery activity.
 * Any subsequent actor write changes updatedAt and invalidates this version-bound marker.
 */
export function readTaskActivityAt(task: Pick<TaskRecord, 'updatedAt' | 'metadata'>): string {
  const marker = task.metadata?.schedulerActivity
  if (marker && typeof marker === 'object' && !Array.isArray(marker)) {
    const { rowVersion, lastActivityAt } = marker as Record<string, unknown>
    if (rowVersion === task.updatedAt && typeof lastActivityAt === 'string' &&
        Number.isFinite(Date.parse(lastActivityAt)) && Date.parse(lastActivityAt) <= Date.parse(task.updatedAt)) {
      return lastActivityAt
    }
  }
  return task.updatedAt
}
