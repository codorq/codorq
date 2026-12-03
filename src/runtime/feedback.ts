import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactSensitiveText } from '../security.js'
import type { DiagnosticsBundle } from './diagnostics.js'

export interface FeedbackBundleOptions {
  notes?: string
  generatedAt?: string
}

export interface FeedbackBundlePaths {
  markdownPath: string
  diagnosticsJsonPath: string
}

export function writeFeedbackBundle(
  bundle: DiagnosticsBundle,
  outDir: string,
  options: FeedbackBundleOptions = {}
): FeedbackBundlePaths {
  mkdirSync(outDir, { recursive: true })
  const generatedAt = options.generatedAt || new Date().toISOString()
  const ts = generatedAt.replace(/[:.]/g, '-').slice(0, 19)
  const markdownPath = join(outDir, `codorq-feedback-${ts}.md`)
  const diagnosticsJsonPath = join(outDir, `codorq-feedback-${ts}.diagnostics.json`)
  writeFileSync(markdownPath, renderFeedbackMarkdown(bundle, { ...options, generatedAt }))
  writeFileSync(diagnosticsJsonPath, redactSensitiveText(JSON.stringify(bundle, redactingJsonReplacer, 2)))
  return { markdownPath, diagnosticsJsonPath }
}

export function renderFeedbackMarkdown(
  bundle: DiagnosticsBundle,
  options: FeedbackBundleOptions = {}
): string {
  const notes = redactSensitiveText(options.notes?.trim() || '')
  const lines: string[] = []

  lines.push('# Codorq Feedback Bundle')
  lines.push('')
  lines.push(`Generated: ${options.generatedAt || bundle.generatedAt}`)
  lines.push(`Codorq version: ${bundle.version}`)
  lines.push('')
  lines.push('> Review this file and the diagnostics JSON sidecar before sharing. Nothing was uploaded automatically.')
  lines.push('')

  lines.push('## Operator Notes')
  lines.push('')
  lines.push(notes || '_No operator notes were provided._')
  lines.push('')

  lines.push('## Runtime Summary')
  lines.push('')
  lines.push('| Field | Value |')
  lines.push('|---|---|')
  lines.push(`| Platform | ${bundle.system.platform} ${bundle.system.arch} ${bundle.system.release} |`)
  lines.push(`| Node | ${bundle.system.nodeVersion} |`)
  lines.push(`| DB engine | ${bundle.config.dbEngine} |`)
  lines.push(`| DB mode | ${bundle.config.dbModeSafety.label} |`)
  lines.push(`| Shared runtime safe | ${bundle.config.dbModeSafety.sharedRuntimeSafe ? 'yes' : 'no'} |`)
  lines.push(`| Namespace | ${bundle.config.namespace} |`)
  lines.push(`| Logging | ${bundle.config.loggingEnabled ? 'enabled' : 'disabled'} |`)
  lines.push(`| Workspaces included | ${bundle.workspaces.length} |`)
  lines.push(`| Active task summaries | ${bundle.taskSummaries.length} |`)
  lines.push(`| Matching incidents | ${bundle.incidents.length} |`)
  lines.push('')

  lines.push('## Current Workspaces')
  lines.push('')
  if (bundle.workspaces.length === 0) {
    lines.push('No workspaces were collected.')
  } else {
    lines.push('| ID | Title | Status | Active agents |')
    lines.push('|---|---|---|---|')
    for (const ws of bundle.workspaces.slice(0, 20)) {
      lines.push(`| ${safeCell(ws.id)} | ${safeCell(ws.title)} | ${safeCell(ws.status)} | ${ws.activeAgents} |`)
    }
  }
  lines.push('')

  lines.push('## Active Task Context')
  lines.push('')
  if (bundle.taskSummaries.length === 0) {
    lines.push('No active task summaries were collected.')
  } else {
    lines.push('| ID | Title | Status | Workspace |')
    lines.push('|---|---|---|---|')
    for (const task of bundle.taskSummaries.slice(0, 20)) {
      lines.push(`| ${safeCell(task.id)} | ${safeCell(task.title)} | ${safeCell(task.status)} | ${safeCell(task.workspaceId)} |`)
    }
  }
  lines.push('')

  lines.push('## Diagnostics Incidents')
  lines.push('')
  if (bundle.incidents.length === 0) {
    lines.push('No reportable incidents matched the selected filters.')
  } else {
    for (const incident of bundle.incidents.slice(0, 10)) {
      lines.push(`### ${safeText(incident.summary)}`)
      lines.push('')
      lines.push(`- Time: ${safeText(incident.timestamp)}`)
      lines.push(`- Severity: ${safeText(incident.severity)}`)
      lines.push(`- Source: ${safeText(incident.source)}`)
      lines.push(`- Workspace: ${safeText(incident.workspaceId || '-')}`)
      lines.push('')
      lines.push('```text')
      lines.push(safeText(incident.sanitizedDetail || 'No detail.'))
      lines.push('```')
      lines.push('')
    }
  }

  lines.push('## Recent Runtime Logs')
  lines.push('')
  if (bundle.recentLogs.length === 0) {
    lines.push('No recent runtime log excerpts were collected.')
  } else {
    lines.push('```text')
    for (const entry of bundle.recentLogs.slice(-30)) {
      const detail = entry.detail ? ` ${safeText(entry.detail)}` : ''
      lines.push(`[${safeText(entry.timestamp)}] ${safeText(entry.level)} ${safeText(entry.namespace)}/${safeText(entry.action)} ${safeText(entry.entity)}${detail}`)
    }
    lines.push('```')
  }
  lines.push('')

  lines.push('## Privacy And Sharing')
  lines.push('')
  lines.push('- This command only writes local files; it does not upload telemetry or open a network connection.')
  lines.push('- Review both files before sending them to a maintainer or issue tracker.')
  lines.push(`- Raw diagnostic previews included: ${bundle.privacy.rawIncluded ? 'yes' : 'no'}.`)
  lines.push(`- Included by default: ${bundle.privacy.includedByDefault.join(', ')}.`)
  lines.push(`- Excluded by default: ${bundle.privacy.excludedByDefault.join(', ')}.`)
  for (const note of bundle.redactionNotes) {
    lines.push(`- ${safeText(note)}`)
  }
  lines.push('')

  return lines.join('\n')
}

function safeText(value: unknown): string {
  return redactSensitiveText(String(value ?? '-'))
}

function safeCell(value: unknown): string {
  return safeText(value).replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function redactingJsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'string' ? redactSensitiveText(value) : value
}
