import type { MemoryService } from './service.js'
import { isUnapprovedSummaryChildPlan } from './task-visibility.js'

type SummaryChildReleaseService = Pick<MemoryService, 'getTaskGraphAsync' | 'updateTaskAsync'>

export interface SummaryChildRelease {
  released: string[]
  refused: Array<{ taskId: string; error: string }>
}

/**
 * Releasing a summary releases the children planned under it so far (task e342a021): each
 * never-started ready child still awaiting approval gets executionReady, so the scheduler may
 * dispatch it. A child created after the release, or one the lead holds with executionReady
 * false, keeps needing its own approval. Callers run this after the summary's own release is
 * persisted; one refused child is reported and does not stop the others, and a repeated release
 * picks up whatever is still pending.
 */
export async function releasePlannedSummaryChildrenAsync(
  service: SummaryChildReleaseService,
  input: { summaryTaskId: string; listId: string; actorAgentId?: string; actorAgent?: 'human' }
): Promise<SummaryChildRelease> {
  const graph = await service.getTaskGraphAsync(input.listId)
  const result: SummaryChildRelease = { released: [], refused: [] }
  for (const child of graph.tasks) {
    if (child.metadata?.parentSummaryTaskId !== input.summaryTaskId) continue
    if (child.metadata?.executionReady === false || !isUnapprovedSummaryChildPlan(child)) continue
    try {
      await service.updateTaskAsync({
        id: child.id,
        metadata: { executionReady: true, planStatus: 'approved', phase: 'execution' },
        actorAgentId: input.actorAgentId,
        actorAgent: input.actorAgent
      })
      result.released.push(child.id)
    } catch (error) {
      result.refused.push({ taskId: child.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}
