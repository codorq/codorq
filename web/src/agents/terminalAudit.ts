export type TerminalAuditScope = 'workspace' | 'agent'

export type TerminalAuditRequest = {
  workspaceId: string
  actorAgentId?: string
  targetAgentId?: string
  targetSessionId?: string
  lookbackMinutes: number
  maxLinesPerPane?: number
  maxBytesPerPane?: number
  previewOnly: boolean
}

export type TerminalAuditSnapshot = {
  workspaceId: string
  generatedAt: string
  lookbackMinutes: number
  excerpts: Array<{
    agentId: string
    displayName?: string
    captureStatus: 'captured' | 'failed'
    redactedText: string
    omittedLineCount: number
    omittedByteCount: number
    failureReason?: string
  }>
  skipped: Array<{ agentId: string; displayName?: string; reason: string }>
}

export type TerminalAuditResponse = {
  ok: boolean
  error?: string
  snapshot: TerminalAuditSnapshot
  supportReportMarkdown: string
  selectedAnalyzerAgentId?: string
  task?: {
    id: string
    title: string
    status: string
  }
}

export function clampAuditLookbackMinutes(value: number): number {
  if (!Number.isFinite(value)) return 15
  return Math.min(120, Math.max(1, Math.trunc(value)))
}

export function buildTerminalAuditRequest(input: {
  workspaceId: string
  lookbackMinutes: number
  previewOnly: boolean
  targetAgentId?: string
  targetSessionId?: string
}): TerminalAuditRequest {
  const request: TerminalAuditRequest = {
    workspaceId: input.workspaceId,
    lookbackMinutes: clampAuditLookbackMinutes(input.lookbackMinutes),
    previewOnly: input.previewOnly
  }
  if (input.targetAgentId) request.targetAgentId = input.targetAgentId
  if (input.targetSessionId) request.targetSessionId = input.targetSessionId
  return request
}

export function summarizeTerminalAudit(snapshot: TerminalAuditSnapshot): string {
  const captured = snapshot.excerpts.filter((excerpt) => excerpt.captureStatus === 'captured').length
  const failed = snapshot.excerpts.filter((excerpt) => excerpt.captureStatus === 'failed').length
  const skipped = snapshot.skipped.length
  return `${captured} captured · ${failed} failed · ${skipped} skipped`
}

export async function postTerminalAudit(request: TerminalAuditRequest): Promise<TerminalAuditResponse> {
  const res = await fetch('/api/workspaces/terminal-audit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request)
  })
  const body = await res.json().catch(() => undefined) as TerminalAuditResponse | undefined
  if (!res.ok || !body) {
    throw new Error(body?.error || `HTTP ${res.status}`)
  }
  return body
}

export function downloadTerminalAuditReport(filename: string, markdown: string): void {
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}
