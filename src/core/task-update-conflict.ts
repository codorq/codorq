export class TaskUpdateConflictError extends Error {
  readonly code = 'TASK_UPDATE_CONFLICT'

  constructor(readonly taskId: string) {
    super(`Task update conflict: ${taskId} changed after it was read. No edit was applied; reload the task and reconcile before resubmitting.`)
    this.name = 'TaskUpdateConflictError'
  }
}

// Only use after the primary operation has committed. Do not mask auth, query,
// or other errors; a conflict here affects advisory evidence only.
export function ignorePostCommitEvidenceConflict(action: () => void, taskId: string): void {
  try { action() } catch (error) {
    if (!(error instanceof TaskUpdateConflictError)) throw error
    console.warn(`[codorq] post-commit task evidence conflict: ${taskId}`)
  }
}

export async function ignorePostCommitEvidenceConflictAsync(action: () => Promise<void>, taskId: string): Promise<void> {
  try { await action() } catch (error) {
    if (!(error instanceof TaskUpdateConflictError)) throw error
    console.warn(`[codorq] post-commit task evidence conflict: ${taskId}`)
  }
}
