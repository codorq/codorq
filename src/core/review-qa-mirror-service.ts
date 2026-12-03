import type { QaResultRecord, ReviewFindingRecord } from './findings.js'
import type { FindingMirrorsInput, QaMirrorsInput } from './review-qa-file-mirror.js'

type FindingQuery = { taskId?: string; status?: ReviewFindingRecord['status']; scope?: 'raw' | 'actionable' }
type QaQuery = { taskId?: string; limit?: number }

// Every effect is lazy: creating ports must not read the path, clock or logger.
export interface ReviewQaMirrorPorts {
  generatedAt(): string
  baseDir(): string
  listReviewFindings(workspaceId: string, options: FindingQuery): ReviewFindingRecord[]
  listReviewFindingsAsync(workspaceId: string, options: FindingQuery): Promise<ReviewFindingRecord[]>
  listQaResults(workspaceId: string, options: QaQuery): QaResultRecord[]
  listQaResultsAsync(workspaceId: string, options: QaQuery): Promise<QaResultRecord[]>
  writeFindingMirrors(baseDir: string, input: FindingMirrorsInput): unknown
  writeQaMirrors(baseDir: string, input: QaMirrorsInput): unknown
  debug(event: string, detail: { workspaceId: string; taskId: string; error: string }): void
}

export function writeFindingFileMirrorsForTask(ports: ReviewQaMirrorPorts, workspaceId: string, taskId: string): void {
  try {
    const generatedAt = ports.generatedAt()
    ports.writeFindingMirrors(ports.baseDir(), {
      workspaceId,
      taskId,
      generatedAt,
      taskFindings: ports.listReviewFindings(workspaceId, { taskId, scope: 'raw' }),
      openFindings: ports.listReviewFindings(workspaceId, { status: 'open', scope: 'raw' })
    })
  } catch (err) {
    ports.debug('finding-file-mirror-write-failed', {
      workspaceId,
      taskId,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

export async function writeFindingFileMirrorsForTaskAsync(ports: ReviewQaMirrorPorts, workspaceId: string, taskId: string): Promise<void> {
  try {
    const generatedAt = ports.generatedAt()
    const [taskFindings, openFindings] = await Promise.all([
      ports.listReviewFindingsAsync(workspaceId, { taskId, scope: 'raw' }),
      ports.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'raw' })
    ])
    ports.writeFindingMirrors(ports.baseDir(), {
      workspaceId,
      taskId,
      generatedAt,
      taskFindings,
      openFindings
    })
  } catch (err) {
    ports.debug('finding-file-mirror-write-failed', {
      workspaceId,
      taskId,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

export function writeQaFileMirrorsForTask(ports: ReviewQaMirrorPorts, workspaceId: string, taskId: string): void {
  try {
    const generatedAt = ports.generatedAt()
    ports.writeQaMirrors(ports.baseDir(), {
      workspaceId,
      taskId,
      generatedAt,
      taskResults: ports.listQaResults(workspaceId, { taskId, limit: 100 }),
      recentResults: ports.listQaResults(workspaceId, { limit: 100 })
    })
  } catch (err) {
    ports.debug('qa-file-mirror-write-failed', {
      workspaceId,
      taskId,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

export async function writeQaFileMirrorsForTaskAsync(ports: ReviewQaMirrorPorts, workspaceId: string, taskId: string): Promise<void> {
  try {
    const generatedAt = ports.generatedAt()
    const [taskResults, recentResults] = await Promise.all([
      ports.listQaResultsAsync(workspaceId, { taskId, limit: 100 }),
      ports.listQaResultsAsync(workspaceId, { limit: 100 })
    ])
    ports.writeQaMirrors(ports.baseDir(), {
      workspaceId,
      taskId,
      generatedAt,
      taskResults,
      recentResults
    })
  } catch (err) {
    ports.debug('qa-file-mirror-write-failed', {
      workspaceId,
      taskId,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

export interface ReviewQaBackfillDebugPort {
  debug(event: string, detail: () => { workspaceId?: string; error: string }): void
}

export type ReviewQaWorkspaceBackfillPorts = Pick<ReviewQaMirrorPorts,
  'generatedAt' | 'baseDir' | 'listReviewFindingsAsync' | 'listQaResultsAsync' |
  'writeFindingMirrors' | 'writeQaMirrors'> & ReviewQaBackfillDebugPort

export interface ReviewQaBackfillSweepPorts extends Pick<ReviewQaMirrorPorts, 'baseDir'>, ReviewQaBackfillDebugPort {
  listWorkspacesAsync(options: { includeArchived: false }): Promise<Array<{ id: string }>>
  findingsDirectory(baseDir: string, workspaceId: string): string
  qaDirectory(baseDir: string, workspaceId: string): string
  exists(path: string): boolean
  refreshWorkspace(workspaceId: string): Promise<void>
}

export async function refreshReviewQaFileMirrorsForWorkspaceAsync(ports: ReviewQaWorkspaceBackfillPorts, workspaceId: string): Promise<void> {
  try {
    const generatedAt = ports.generatedAt()
    const [allFindings, openFindings, recentResults] = await Promise.all([
      ports.listReviewFindingsAsync(workspaceId, { scope: 'raw' }),
      ports.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'raw' }),
      ports.listQaResultsAsync(workspaceId, { limit: 100 })
    ])
    const findingTaskIds = [...new Set(allFindings.map((finding) => finding.taskId))]
    const qaTaskIds = [...new Set(recentResults.map((result) => result.taskId))]

    for (const taskId of findingTaskIds) {
      ports.writeFindingMirrors(ports.baseDir(), {
        workspaceId,
        taskId,
        generatedAt,
        taskFindings: await ports.listReviewFindingsAsync(workspaceId, { taskId, scope: 'raw' }),
        openFindings
      })
    }

    for (const taskId of qaTaskIds) {
      ports.writeQaMirrors(ports.baseDir(), {
        workspaceId,
        taskId,
        generatedAt,
        taskResults: await ports.listQaResultsAsync(workspaceId, { taskId, limit: 100 }),
        recentResults
      })
    }
  } catch (err) {
    ports.debug('review-qa-file-mirror-refresh-failed', () => ({
      workspaceId,
      error: err instanceof Error ? err.message : String(err)
    }))
  }
}

export async function refreshReviewQaFileMirrorsAsync(ports: ReviewQaBackfillSweepPorts): Promise<void> {
  try {
    const workspaces = await ports.listWorkspacesAsync({ includeArchived: false })
    for (const workspace of workspaces) {
      // Startup backfill recovers wholesale-missing mirror trees (pre-mirror
      // records, deleted data dirs). Write paths keep existing mirrors fresh,
      // so skip workspaces that already have both trees — a full refresh here
      // is expensive and would slow every one-shot CLI startup.
      const baseDir = ports.baseDir()
      const findingsDir = ports.findingsDirectory(baseDir, workspace.id)
      const qaDir = ports.qaDirectory(baseDir, workspace.id)
      if (ports.exists(findingsDir) && ports.exists(qaDir)) continue
      await ports.refreshWorkspace(workspace.id)
    }
  } catch (err) {
    ports.debug('review-qa-file-mirror-refresh-failed', () => ({
      error: err instanceof Error ? err.message : String(err)
    }))
  }
}
