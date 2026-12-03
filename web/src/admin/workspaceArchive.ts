export interface ImpactSummary {
  tasks: number
  findings: number
  qaResults: number
  agents: number
}

export type ImpactState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; summary: ImpactSummary }
  | { status: 'error'; message: string }

export interface ImpactCount {
  label: string
  value: number
}

export function impactCounts(summary: ImpactSummary): ImpactCount[] {
  return [
    { label: 'tasks', value: summary.tasks },
    { label: 'findings', value: summary.findings },
    { label: 'QA results', value: summary.qaResults },
    { label: 'agents', value: summary.agents }
  ]
}

export function describeImpact(summary: ImpactSummary): string {
  return impactCounts(summary).map((count) => `${count.value} ${count.label}`).join(', ')
}

export interface ArchiveConfirmRequest {
  title: string
  message: string
  confirmLabel: string
  danger: boolean
}

export type ArchiveOutcome = 'archived' | 'cancelled' | 'busy' | 'failed'

export interface ArchiveRequest {
  title: string
  /** Counts already on screen. When absent, they are loaded so the operator confirms against real numbers. */
  impact?: ImpactSummary
  loadImpact: () => Promise<ImpactSummary | undefined>
  confirm: (request: ArchiveConfirmRequest) => Promise<boolean>
  archive: () => Promise<void>
  /** True while an archive request for this workspace is already in flight. */
  pending?: boolean
}

/**
 * The archive decision, kept out of the component so the ordering can be tested without a DOM:
 * nothing may reach the archive endpoint before the operator confirms, and a second invocation
 * while one is in flight is refused rather than queued.
 */
export async function requestWorkspaceArchive(
  request: ArchiveRequest
): Promise<{ outcome: ArchiveOutcome; error?: string }> {
  if (request.pending) return { outcome: 'busy' }

  let summary = request.impact
  if (!summary) {
    try {
      summary = await request.loadImpact()
    } catch {
      // Impact is context for the decision, not a precondition for it: the operator still gets a
      // confirmation, just without counts.
      summary = undefined
    }
  }

  const counts = summary
    ? `\n\nArchiving removes ${describeImpact(summary)} from active views.`
    : '\n\nImpact counts could not be loaded for this workspace.'
  const confirmed = await request.confirm({
    title: 'Archive workspace',
    message: `Archive "${request.title}"?${counts}\n\nThe workspace and its history are kept and can be restored.`,
    confirmLabel: 'Archive',
    danger: true
  })
  if (!confirmed) return { outcome: 'cancelled' }

  try {
    await request.archive()
    return { outcome: 'archived' }
  } catch (err) {
    return { outcome: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}
