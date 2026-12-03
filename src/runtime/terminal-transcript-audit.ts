import { redactSensitiveText } from '../security.js'
import {
  buildPaneTarget,
  capturePaneText,
  defaultTmuxRunner,
  type TmuxRunner
} from '../terminal/tmux-orchestrator.js'

export interface TranscriptBindingInput {
  agentId: string
  sessionId?: string
  displayName?: string
  family?: string
  roles?: string[]
  status?: string
  tmuxSessionName?: string
  tmuxWindowIndex?: number
  tmuxPaneIndex?: number
  paneTitle?: string
  lastHeartbeatAt?: string
}

export interface TerminalTranscriptAuditOptions {
  workspaceId: string
  generatedAt?: string
  lookbackMinutes?: number
  maxPanes?: number
  maxLinesPerPane?: number
  maxBytesPerPane?: number
  targetAgentId?: string
  targetSessionId?: string
}

export interface TerminalTranscriptExcerpt {
  agentId: string
  sessionId?: string
  displayName?: string
  family?: string
  roles: string[]
  status?: string
  tmuxSessionName?: string
  tmuxWindowIndex?: number
  tmuxPaneIndex?: number
  paneTitle?: string
  target: string
  capturedAt: string
  lookbackMinutes: number
  maxLines: number
  maxBytes: number
  redactedText: string
  omittedLineCount: number
  omittedByteCount: number
  captureStatus: 'captured' | 'failed'
  failureReason?: string
}

export interface TerminalTranscriptAuditSnapshot {
  workspaceId: string
  generatedAt: string
  lookbackMinutes: number
  maxPanes: number
  maxLinesPerPane: number
  maxBytesPerPane: number
  targetAgentId?: string
  targetSessionId?: string
  excerpts: TerminalTranscriptExcerpt[]
  skipped: Array<{
    agentId: string
    displayName?: string
    reason: string
  }>
  privacy: {
    optIn: true
    autoUpload: false
    fullHistoryPersisted: false
    redacted: true
    notes: string[]
  }
}

export const DEFAULT_TRANSCRIPT_LOOKBACK_MINUTES = 15
export const MAX_TRANSCRIPT_LOOKBACK_MINUTES = 120
export const DEFAULT_TRANSCRIPT_MAX_LINES = 120
export const DEFAULT_TRANSCRIPT_MAX_BYTES = 16_000
export const DEFAULT_TRANSCRIPT_MAX_PANES = 12

export function normalizeTranscriptAuditOptions(options: TerminalTranscriptAuditOptions): Required<Pick<TerminalTranscriptAuditOptions, 'workspaceId'>> & Omit<TerminalTranscriptAuditOptions, 'workspaceId'> & {
  generatedAt: string
  lookbackMinutes: number
  maxPanes: number
  maxLinesPerPane: number
  maxBytesPerPane: number
} {
  return {
    ...options,
    generatedAt: options.generatedAt || new Date().toISOString(),
    lookbackMinutes: clampInt(options.lookbackMinutes, 1, MAX_TRANSCRIPT_LOOKBACK_MINUTES, DEFAULT_TRANSCRIPT_LOOKBACK_MINUTES),
    maxPanes: clampInt(options.maxPanes, 1, 50, DEFAULT_TRANSCRIPT_MAX_PANES),
    maxLinesPerPane: clampInt(options.maxLinesPerPane, 10, 1000, DEFAULT_TRANSCRIPT_MAX_LINES),
    maxBytesPerPane: clampInt(options.maxBytesPerPane, 1000, 200_000, DEFAULT_TRANSCRIPT_MAX_BYTES)
  }
}

export function clipAndRedactTranscript(
  input: string,
  options: { maxLines: number; maxBytes: number }
): { text: string; omittedLineCount: number; omittedByteCount: number } {
  const allLines = input.replace(/\r\n/g, '\n').split('\n')
  const clippedByLine = allLines.slice(-options.maxLines)
  const omittedLineCount = Math.max(0, allLines.length - clippedByLine.length)
  let text = clippedByLine.join('\n')
  const originalBytes = Buffer.byteLength(text, 'utf8')
  let omittedByteCount = 0
  if (originalBytes > options.maxBytes) {
    const buf = Buffer.from(text, 'utf8')
    const suffix = buf.subarray(Math.max(0, buf.length - options.maxBytes)).toString('utf8')
    const firstNewline = suffix.indexOf('\n')
    text = firstNewline >= 0 ? suffix.slice(firstNewline + 1) : suffix
    omittedByteCount = Math.max(0, originalBytes - Buffer.byteLength(text, 'utf8'))
  }
  return {
    text: redactSensitiveText(text),
    omittedLineCount,
    omittedByteCount
  }
}

export function collectTerminalTranscriptAuditSnapshot(
  bindings: TranscriptBindingInput[],
  options: TerminalTranscriptAuditOptions,
  runner: TmuxRunner = defaultTmuxRunner
): TerminalTranscriptAuditSnapshot {
  const normalized = normalizeTranscriptAuditOptions(options)
  const excerpts: TerminalTranscriptExcerpt[] = []
  const skipped: TerminalTranscriptAuditSnapshot['skipped'] = []
  const selected = bindings.filter((binding) => {
    if (normalized.targetAgentId && binding.agentId !== normalized.targetAgentId) return false
    if (normalized.targetSessionId && binding.sessionId !== normalized.targetSessionId) return false
    return true
  })

  for (const binding of selected) {
    if (excerpts.length >= normalized.maxPanes) {
      skipped.push({ agentId: binding.agentId, displayName: binding.displayName, reason: 'max_panes_exceeded' })
      continue
    }
    if (binding.status && binding.status !== 'live') {
      skipped.push({ agentId: binding.agentId, displayName: binding.displayName, reason: `binding_${binding.status}` })
      continue
    }
    if (!binding.tmuxSessionName || typeof binding.tmuxPaneIndex !== 'number') {
      skipped.push({ agentId: binding.agentId, displayName: binding.displayName, reason: 'missing_tmux_target' })
      continue
    }
    const target = buildPaneTarget(binding.tmuxSessionName, binding.tmuxWindowIndex ?? 0, binding.tmuxPaneIndex)
    try {
      const raw = capturePaneText(target, runner)
      const clipped = clipAndRedactTranscript(raw, {
        maxLines: normalized.maxLinesPerPane,
        maxBytes: normalized.maxBytesPerPane
      })
      excerpts.push({
        agentId: binding.agentId,
        sessionId: binding.sessionId,
        displayName: binding.displayName,
        family: binding.family,
        roles: binding.roles || [],
        status: binding.status,
        tmuxSessionName: binding.tmuxSessionName,
        tmuxWindowIndex: binding.tmuxWindowIndex,
        tmuxPaneIndex: binding.tmuxPaneIndex,
        paneTitle: binding.paneTitle,
        target,
        capturedAt: normalized.generatedAt,
        lookbackMinutes: normalized.lookbackMinutes,
        maxLines: normalized.maxLinesPerPane,
        maxBytes: normalized.maxBytesPerPane,
        redactedText: clipped.text,
        omittedLineCount: clipped.omittedLineCount,
        omittedByteCount: clipped.omittedByteCount,
        captureStatus: 'captured'
      })
    } catch (error) {
      excerpts.push({
        agentId: binding.agentId,
        sessionId: binding.sessionId,
        displayName: binding.displayName,
        family: binding.family,
        roles: binding.roles || [],
        status: binding.status,
        tmuxSessionName: binding.tmuxSessionName,
        tmuxWindowIndex: binding.tmuxWindowIndex,
        tmuxPaneIndex: binding.tmuxPaneIndex,
        paneTitle: binding.paneTitle,
        target,
        capturedAt: normalized.generatedAt,
        lookbackMinutes: normalized.lookbackMinutes,
        maxLines: normalized.maxLinesPerPane,
        maxBytes: normalized.maxBytesPerPane,
        redactedText: '',
        omittedLineCount: 0,
        omittedByteCount: 0,
        captureStatus: 'failed',
        failureReason: error instanceof Error ? error.message : String(error)
      })
    }
  }

  return {
    workspaceId: normalized.workspaceId,
    generatedAt: normalized.generatedAt,
    lookbackMinutes: normalized.lookbackMinutes,
    maxPanes: normalized.maxPanes,
    maxLinesPerPane: normalized.maxLinesPerPane,
    maxBytesPerPane: normalized.maxBytesPerPane,
    targetAgentId: normalized.targetAgentId,
    targetSessionId: normalized.targetSessionId,
    excerpts,
    skipped,
    privacy: {
      optIn: true,
      autoUpload: false,
      fullHistoryPersisted: false,
      redacted: true,
      notes: [
        'Terminal transcript audit is operator-triggered and advisory only.',
        'Only bounded tmux capture excerpts are included; full scrollback history is not persisted.',
        'Transcript text is redacted before being embedded in tasks or support reports.',
        'Lookback window is represented as a bounded tail excerpt because tmux scrollback has no reliable per-line timestamps.',
        'MCP task, review, and QA state remains the source of truth.'
      ]
    }
  }
}

export function renderTerminalTranscriptSupportReport(snapshot: TerminalTranscriptAuditSnapshot): string {
  const lines: string[] = []
  lines.push('# Codorq Terminal Transcript Support Report')
  lines.push('')
  lines.push(`Generated: ${snapshot.generatedAt}`)
  lines.push(`Workspace: ${snapshot.workspaceId}`)
  lines.push(`Lookback window: last ${snapshot.lookbackMinutes} minute(s), approximated by bounded tmux tail excerpts`)
  lines.push('')
  lines.push('> Review this file before sharing. Nothing was uploaded automatically.')
  lines.push('')
  lines.push('## Privacy')
  lines.push('')
  for (const note of snapshot.privacy.notes) lines.push(`- ${note}`)
  lines.push(`- Auto upload: ${snapshot.privacy.autoUpload ? 'yes' : 'no'}`)
  lines.push(`- Full history persisted: ${snapshot.privacy.fullHistoryPersisted ? 'yes' : 'no'}`)
  lines.push('')
  lines.push('## Captured Excerpts')
  lines.push('')
  if (snapshot.excerpts.length === 0) {
    lines.push('No terminal excerpts were captured.')
  }
  for (const excerpt of snapshot.excerpts) {
    lines.push(`### ${excerpt.displayName || excerpt.agentId}`)
    lines.push('')
    lines.push(`- Agent: ${excerpt.agentId}`)
    if (excerpt.sessionId) lines.push(`- Session: ${excerpt.sessionId}`)
    lines.push(`- Target: ${excerpt.target}`)
    lines.push(`- Status: ${excerpt.captureStatus}`)
    if (excerpt.failureReason) lines.push(`- Failure: ${redactSensitiveText(excerpt.failureReason)}`)
    lines.push(`- Omitted lines before excerpt: ${excerpt.omittedLineCount}`)
    lines.push(`- Omitted bytes before excerpt: ${excerpt.omittedByteCount}`)
    lines.push('')
    lines.push('```text')
    lines.push(excerpt.redactedText || '[no transcript captured]')
    lines.push('```')
    lines.push('')
  }
  if (snapshot.skipped.length > 0) {
    lines.push('## Skipped Bindings')
    lines.push('')
    for (const item of snapshot.skipped) {
      lines.push(`- ${item.displayName || item.agentId}: ${item.reason}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  const n = Math.trunc(Number(value))
  if (n < min) return min
  if (n > max) return max
  return n
}
