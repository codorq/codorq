import type { TaskStatus } from '../tasks/status.js'

// Statuses that mean actionable work is already moving through the pipeline.
// When any of these is non-empty, ready=0 is a saturated pipeline, not
// starvation: no idle worker would be woken with nothing to pull, so there is
// no need to nag the lead to replenish the ready backlog.
export const READY_BACKLOG_INFLIGHT_STATUSES: readonly TaskStatus[] = [
  'in_progress',
  'review_in_progress',
  'ready_for_review',
  'ready_for_qa',
  'qa_in_progress'
]

// How long to wait before minting another checkpoint after one was cancelled,
// so a lead that hand-cancels a checkpoint does not trigger an immediate re-mint
// on the next scheduler tick.
export const READY_BACKLOG_CHECKPOINT_DEBOUNCE_MS = 10 * 60 * 1000

const READY_BACKLOG_CHECKPOINT_KIND = 'ready_backlog_checkpoint'

export interface ReadyBacklogCheckpointTaskView {
  status: TaskStatus
  updatedAt?: string
  metadata?: Record<string, unknown> | null
}

export type ReadyBacklogCheckpointDecision =
  | { action: 'create' }
  | { action: 'suppress'; reason: 'pipeline_in_flight' | 'recently_cancelled_debounce' }

function isCheckpointTask(task: ReadyBacklogCheckpointTaskView): boolean {
  const kind = task.metadata?.kind
  return typeof kind === 'string' && kind === READY_BACKLOG_CHECKPOINT_KIND
}

/**
 * Decide whether the scheduler should mint a NEW ready-backlog checkpoint.
 *
 * This governs the create path only; refreshing an already-open checkpoint is
 * handled by the caller and never mints a new task. The rules:
 *  - suppress when any actionable work is in flight downstream (saturated
 *    pipeline, not starvation);
 *  - otherwise suppress when a checkpoint was cancelled within the debounce
 *    window (a lead just declined to replenish — do not immediately re-nag);
 *  - otherwise create exactly one checkpoint (genuine starvation).
 */
export function decideReadyBacklogCheckpoint(input: {
  tasks: readonly ReadyBacklogCheckpointTaskView[]
  now: number
  debounceMs?: number
}): ReadyBacklogCheckpointDecision {
  const pipelineInFlight = input.tasks.some(
    (task) => !isCheckpointTask(task) && READY_BACKLOG_INFLIGHT_STATUSES.includes(task.status)
  )
  if (pipelineInFlight) return { action: 'suppress', reason: 'pipeline_in_flight' }

  const debounceMs = input.debounceMs ?? READY_BACKLOG_CHECKPOINT_DEBOUNCE_MS
  const recentlyCancelled = input.tasks.some((task) => {
    if (!isCheckpointTask(task) || task.status !== 'cancelled' || !task.updatedAt) return false
    const cancelledAt = Date.parse(task.updatedAt)
    return Number.isFinite(cancelledAt) && input.now - cancelledAt < debounceMs
  })
  if (recentlyCancelled) return { action: 'suppress', reason: 'recently_cancelled_debounce' }

  return { action: 'create' }
}
