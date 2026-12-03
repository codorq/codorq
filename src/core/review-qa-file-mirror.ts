// Phase 1 file mirror (research e3dd23c6): write compact review finding and
// QA result projections for task-scoped pickup and gate checks.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { QaResultRecord, ReviewFindingRecord } from './findings.js'

export const REVIEW_QA_FILE_MIRROR_VERSION = 1
const TASK_SCOPED_BODY_BUDGET_BYTES = 12 * 1024
const TASK_SCOPED_BODY_HARD_CAP_BYTES = 24 * 1024
const SUMMARY_BODY_BUDGET_BYTES = 16 * 1024

export interface FindingMirrorsInput {
  workspaceId: string
  generatedAt: string
  taskId: string
  taskFindings: ReviewFindingRecord[]
  openFindings: ReviewFindingRecord[]
}

export interface QaMirrorsInput {
  workspaceId: string
  generatedAt: string
  taskId: string
  taskResults: QaResultRecord[]
  recentResults: QaResultRecord[]
}

function safePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_') || '_'
}

export function findingByTaskMirrorPath(baseDir: string, workspaceId: string, taskId: string): string {
  return join(baseDir, 'workspaces', safePathSegment(workspaceId), 'findings', 'by-task', `${safePathSegment(taskId)}.md`)
}

export function openFindingsMirrorPath(baseDir: string, workspaceId: string): string {
  return join(baseDir, 'workspaces', safePathSegment(workspaceId), 'findings', 'open.md')
}

export function qaByTaskMirrorPath(baseDir: string, workspaceId: string, taskId: string): string {
  return join(baseDir, 'workspaces', safePathSegment(workspaceId), 'qa', 'by-task', `${safePathSegment(taskId)}.md`)
}

export function qaRecentMirrorPath(baseDir: string, workspaceId: string): string {
  return join(baseDir, 'workspaces', safePathSegment(workspaceId), 'qa', 'recent.md')
}

function yamlString(value: string): string {
  return JSON.stringify(value)
}

function clean(value: string | undefined): string {
  return (value ?? '').replace(/\r\n/g, '\n').trim()
}

function truncateInline(value: string, max = 120): string {
  const cleanValue = value.replace(/\s+/g, ' ').trim()
  return cleanValue.length <= max ? cleanValue : `${cleanValue.slice(0, max - 3)}...`
}

function trimBody(body: string, budgetBytes: number, hardCapBytes: number = budgetBytes): string {
  if (Buffer.byteLength(body, 'utf8') <= budgetBytes) return body
  let out = body
  while (Buffer.byteLength(out, 'utf8') > hardCapBytes) {
    out = out.slice(0, Math.max(0, out.length - 1024))
  }
  return `${out.trimEnd()}\n\n> [truncated: mirror exceeded ${budgetBytes}B budget; use MCP for full detail]`
}

const severityRank: Record<ReviewFindingRecord['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
}

function sortFindings(findings: ReviewFindingRecord[]): ReviewFindingRecord[] {
  return [...findings].sort((a, b) => {
    const statusCompare = a.status.localeCompare(b.status)
    if (statusCompare !== 0) return statusCompare
    const severityCompare = severityRank[a.severity] - severityRank[b.severity]
    if (severityCompare !== 0) return severityCompare
    const timeCompare = b.updatedAt.localeCompare(a.updatedAt)
    if (timeCompare !== 0) return timeCompare
    return a.id.localeCompare(b.id)
  })
}

function sortQaResults(results: QaResultRecord[]): QaResultRecord[] {
  return [...results].sort((a, b) => {
    const timeCompare = b.createdAt.localeCompare(a.createdAt)
    if (timeCompare !== 0) return timeCompare
    return a.id.localeCompare(b.id)
  })
}

function sourceEtag(prefix: string, records: Array<{ id: string; updatedAt?: string; createdAt?: string }>): string {
  const latest = records
    .map((record) => record.updatedAt ?? record.createdAt ?? '')
    .sort()
    .at(-1) ?? ''
  return `${prefix}:${records.length}:${latest}`
}

function findingBlock(finding: ReviewFindingRecord): string {
  const location = finding.filePath
    ? `\nLocation: ${finding.filePath}${finding.line ? `:${finding.line}` : ''}`
    : ''
  const proposedFix = finding.proposedFix ? `\n\nProposed Fix:\n${clean(finding.proposedFix)}` : ''
  return [
    `## ${finding.severity} ${finding.category} ${finding.id}`,
    `Status: ${finding.status}`,
    `Task: ${finding.taskId}`,
    `Author: ${finding.authorAgentId}${location}`,
    '',
    clean(finding.title),
    '',
    'Detail:',
    clean(finding.detail),
    proposedFix
  ].filter((part) => part !== '').join('\n')
}

function qaBlock(result: QaResultRecord): string {
  const failing = result.failingChecks && result.failingChecks.length > 0
    ? `\nFailing Checks:\n${result.failingChecks.map((check) => `- ${check}`).join('\n')}`
    : ''
  const notes = result.notes ? `\n\nNotes:\n${clean(result.notes)}` : ''
  return [
    `## ${result.outcome} ${result.id}`,
    `Task: ${result.taskId}`,
    `Agent: ${result.agentId}`,
    `Created: ${result.createdAt}`,
    '',
    'Executed Checks:',
    result.executedChecks.map((check) => `- ${check}`).join('\n'),
    failing,
    notes
  ].filter((part) => part !== '').join('\n')
}

function freshnessNote(sourceTool: string): string {
  return [
    '## Freshness',
    `- For review/QA gate decisions, compare this mirror revision with the task revision before relying on it.`,
    `- If this mirror is older than the latest task status revision, call ${sourceTool} through MCP.`
  ].join('\n')
}

export function renderFindingByTaskMirror(input: FindingMirrorsInput): string {
  const frontmatter = [
    '---',
    `mirrorVersion: ${REVIEW_QA_FILE_MIRROR_VERSION}`,
    `workspaceId: ${input.workspaceId}`,
    `taskId: ${input.taskId}`,
    'sourceTool: review_finding_list',
    `sourceEtag: ${yamlString(sourceEtag(`findings:${input.taskId}`, input.taskFindings))}`,
    `generatedAt: ${input.generatedAt}`,
    '---'
  ].join('\n')
  const findings = sortFindings(input.taskFindings)
  const body = [
    `# Findings for ${input.taskId}`,
    freshnessNote('review_finding_list'),
    findings.length ? findings.map(findingBlock).join('\n\n') : '## Findings\n- none'
  ].join('\n\n')
  return `${frontmatter}\n\n${trimBody(body, TASK_SCOPED_BODY_BUDGET_BYTES, TASK_SCOPED_BODY_HARD_CAP_BYTES)}\n`
}

export function renderOpenFindingsMirror(input: FindingMirrorsInput): string {
  const frontmatter = [
    '---',
    `mirrorVersion: ${REVIEW_QA_FILE_MIRROR_VERSION}`,
    `workspaceId: ${input.workspaceId}`,
    'sourceTool: review_finding_list',
    'status: open',
    `sourceEtag: ${yamlString(sourceEtag('findings:open', input.openFindings))}`,
    `generatedAt: ${input.generatedAt}`,
    '---'
  ].join('\n')
  const lines = sortFindings(input.openFindings).map((finding) =>
    `- ${finding.severity} ${finding.category} ${finding.id} task=${finding.taskId} ${truncateInline(finding.title, 96)}`
  )
  const body = ['# Open Findings', freshnessNote('review_finding_list'), lines.length ? lines.join('\n') : '- none'].join('\n\n')
  return `${frontmatter}\n\n${trimBody(body, SUMMARY_BODY_BUDGET_BYTES)}\n`
}

export function renderQaByTaskMirror(input: QaMirrorsInput): string {
  const frontmatter = [
    '---',
    `mirrorVersion: ${REVIEW_QA_FILE_MIRROR_VERSION}`,
    `workspaceId: ${input.workspaceId}`,
    `taskId: ${input.taskId}`,
    'sourceTool: qa_result_list',
    `sourceEtag: ${yamlString(sourceEtag(`qa:${input.taskId}`, input.taskResults))}`,
    `generatedAt: ${input.generatedAt}`,
    '---'
  ].join('\n')
  const results = sortQaResults(input.taskResults)
  const body = [
    `# QA Results for ${input.taskId}`,
    freshnessNote('qa_result_list'),
    results.length ? results.map(qaBlock).join('\n\n') : '## QA Results\n- none'
  ].join('\n\n')
  return `${frontmatter}\n\n${trimBody(body, TASK_SCOPED_BODY_BUDGET_BYTES, TASK_SCOPED_BODY_HARD_CAP_BYTES)}\n`
}

export function renderRecentQaMirror(input: QaMirrorsInput): string {
  const frontmatter = [
    '---',
    `mirrorVersion: ${REVIEW_QA_FILE_MIRROR_VERSION}`,
    `workspaceId: ${input.workspaceId}`,
    'sourceTool: qa_result_list',
    `sourceEtag: ${yamlString(sourceEtag('qa:recent', input.recentResults))}`,
    `generatedAt: ${input.generatedAt}`,
    '---'
  ].join('\n')
  const lines = sortQaResults(input.recentResults).slice(0, 100).map((result) => {
    const failing = result.failingChecks?.length ? ` failing=${result.failingChecks.length}` : ''
    return `- ${result.outcome} ${result.id} task=${result.taskId} agent=${result.agentId} checks=${result.executedChecks.length}${failing}`
  })
  const body = ['# Recent QA Results', freshnessNote('qa_result_list'), lines.length ? lines.join('\n') : '- none'].join('\n\n')
  return `${frontmatter}\n\n${trimBody(body, SUMMARY_BODY_BUDGET_BYTES)}\n`
}

function atomicWrite(target: string, contents: string): void {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, contents, 'utf8')
  renameSync(tmp, target)
}

export function writeFindingMirrors(baseDir: string, input: FindingMirrorsInput): string[] {
  const taskPath = findingByTaskMirrorPath(baseDir, input.workspaceId, input.taskId)
  const openPath = openFindingsMirrorPath(baseDir, input.workspaceId)
  atomicWrite(taskPath, renderFindingByTaskMirror(input))
  atomicWrite(openPath, renderOpenFindingsMirror(input))
  return [taskPath, openPath]
}

export function writeQaMirrors(baseDir: string, input: QaMirrorsInput): string[] {
  const taskPath = qaByTaskMirrorPath(baseDir, input.workspaceId, input.taskId)
  const recentPath = qaRecentMirrorPath(baseDir, input.workspaceId)
  atomicWrite(taskPath, renderQaByTaskMirror(input))
  atomicWrite(recentPath, renderRecentQaMirror(input))
  return [taskPath, recentPath]
}
