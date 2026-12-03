import os from 'node:os'
import { readFileSync, existsSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { redactSensitiveText } from '../security.js'
import { executionPreflightCache, type ExecutionPreflightResult } from '../execution/preflight.js'
import type { MemoryService } from '../core/service.js'

export type DiagnosticsSeverity = 'low' | 'medium' | 'high'

export interface DiagnosticsIncident {
  id: string
  timestamp: string
  workspaceId: string | null
  severity: DiagnosticsSeverity
  source: string
  summary: string
  sanitizedDetail: string
  rawDetail?: string
}

export interface DiagnosticsDbModeSafety {
  mode: 'shared' | 'local-dev' | 'test' | 'unsafe-shared'
  label: string
  sharedRuntimeSafe: boolean
  postgresRequiredForShared: boolean
  guidance: string
  docs: string[]
}

export interface DiagnosticsBundle {
  version: string
  generatedAt: string
  system: {
    platform: string
    arch: string
    release: string
    nodeVersion: string
    totalMemGB: string
    freeMemGB: string
    cpus: number
  }
  config: {
    dbEngine: string
    dbModeSafety: DiagnosticsDbModeSafety
    namespace: string
    profile: string
    semanticEnabled: boolean
    distillationEnabled: boolean
    eventsEnabled: boolean
    loggingEnabled: boolean
  }
  health: {
    preflight: ExecutionPreflightResult[]
  }
  workspaces: Array<{
    id: string
    title: string
    status: string
    activeAgents: number
  }>
  roster: Array<{
    family: string
    model: string | null
    roles: string[]
    isLead: boolean
    status: string
  }>
  taskSummaries: Array<{
    id: string
    title: string
    status: string
    workspaceId: string
  }>
  recentLogs: Array<{
    timestamp: string
    level: string
    namespace: string
    action: string
    entity: string
    detail?: string
  }>
  incidents: DiagnosticsIncident[]
  privacy: {
    rawIncluded: boolean
    autoUpload: false
    includedByDefault: string[]
    excludedByDefault: string[]
  }
  redactionNotes: string[]
}

const SHARED_DB_MODE_DOCS = [
  'docs/user/CONFIGURATION.md',
  'docs/user/BACKUP_AND_RESTORE.md'
]

export async function buildDiagnosticsBundle(
  service: MemoryService,
  config: any,
  options: {
    workspace?: string
    source?: string
    severity?: DiagnosticsSeverity
    since?: string
    includeRaw?: boolean
    preflightResults?: ExecutionPreflightResult[]
  } = {}
): Promise<DiagnosticsBundle> {
  const generatedAt = new Date().toISOString()

  let version = '0.0.0-unknown'
  try {
    const pkgPath = join(process.cwd(), 'package.json')
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      version = pkg.version
    }
  } catch {}

  const system = {
    platform: os.platform(),
    arch: os.arch(),
    release: os.release(),
    nodeVersion: process.version,
    totalMemGB: (os.totalmem() / 1024 / 1024 / 1024).toFixed(2),
    freeMemGB: (os.freemem() / 1024 / 1024 / 1024).toFixed(2),
    cpus: os.cpus().length
  }

  const safeConfig = {
    dbEngine: config.dbEngine,
    dbModeSafety: describeDiagnosticsDbMode(config),
    namespace: config.namespace,
    profile: config.profile || 'default',
    semanticEnabled: Boolean(config.semantic?.enabled),
    distillationEnabled: Boolean(config.distillation?.enabled),
    eventsEnabled: Boolean(config.events?.enabled),
    loggingEnabled: Boolean(config.logging?.enabled)
  }

  const preflight = options.preflightResults ?? await executionPreflightCache.refresh()

  const workspaces: DiagnosticsBundle['workspaces'] = []
  const roster: DiagnosticsBundle['roster'] = []
  const taskSummaries: DiagnosticsBundle['taskSummaries'] = []

  try {
    const wsRecords = await service.listWorkspacesAsync({ includeArchived: true })
    for (const ws of wsRecords) {
      const agents = await service.listActiveAgentInstancesAsync(ws.id)
      workspaces.push({
        id: ws.id,
        title: ws.title,
        status: ws.status,
        activeAgents: agents.length
      })
      for (const agent of agents) {
        roster.push({
          family: agent.family,
          model: agent.model || null,
          roles: agent.roles,
          isLead: agent.isLead,
          status: agent.status
        })
      }
    }

    const ACTIVE_STATUSES = [
      'in_progress', 'review_in_progress', 'qa_in_progress',
      'ready_for_review', 'ready_for_qa', 'blocked', 'changes_required'
    ] as const
    let taskCount = 0
    for (const ws of wsRecords) {
      if (taskCount >= 15) break
      const listId = `work::workspace-${ws.id}`
      for (const status of ACTIVE_STATUSES) {
        if (taskCount >= 15) break
        try {
          const result = await service.listTasksByStatusAsync(listId, status as any, { limit: 3 })
          for (const t of result.items) {
            taskSummaries.push({ id: t.id, title: t.title, status: t.status, workspaceId: ws.id })
            taskCount++
            if (taskCount >= 15) break
          }
        } catch {}
      }
    }
  } catch (err) {
    console.error('[diagnostics] Failed to gather workspace/roster/task data:', err)
  }

  const recentLogs: DiagnosticsBundle['recentLogs'] = []
  const incidents: DiagnosticsBundle['incidents'] = []
  if (config.logging?.enabled && config.logging?.dir) {
    try {
      const logDir = config.logging.dir
      if (existsSync(logDir)) {
        const files = readdirSync(logDir)
          .filter(f => f.endsWith('.jsonl'))
          .map(f => ({ name: f, mtime: statSync(join(logDir, f)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime)

        if (files.length > 0) {
          const content = readFileSync(join(logDir, files[0].name), 'utf8')
          const lines = content.split('\n').filter(Boolean).slice(-200)
          for (const line of lines) {
            try {
              const record = JSON.parse(line)
              const rawDetail = record.detail || record.data || record.message
                ? truncate(JSON.stringify(record.detail || record.data || record.message), 1500)
                : undefined
              const sanitizedDetail = rawDetail ? redactSensitiveText(rawDetail) : undefined
              const logEntry = {
                timestamp: record.timestamp,
                level: record.level,
                namespace: record.namespace,
                action: record.action,
                entity: record.entity,
                detail: options.includeRaw ? rawDetail : sanitizedDetail
              }
              recentLogs.push(logEntry)

              const incident = buildIncidentFromLog(record, sanitizedDetail, options.includeRaw ? rawDetail : undefined)
              if (incident && matchesIncidentFilters(incident, options)) {
                incidents.push(incident)
              }
            } catch {}
          }
        }
      }
    } catch (err) {
      console.error('[diagnostics] Failed to gather logs:', err)
    }
  }

  const redactionNotes = [
    'Environment variable values are not collected.',
    'Memory and file contents are excluded.',
    'Log entries are redacted of sensitive text patterns (tokens, passwords, keys).',
    'Absolute home directory paths may be partially redacted in log excerpts.'
  ]

  return {
    version,
    generatedAt,
    system,
    config: safeConfig,
    health: { preflight },
    workspaces,
    roster,
    taskSummaries,
    recentLogs,
    incidents: incidents.sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
    privacy: {
      rawIncluded: Boolean(options.includeRaw),
      autoUpload: false,
      includedByDefault: ['sanitized incident details', 'workspace/task references', 'redacted log excerpts', 'runtime/config summary'],
      excludedByDefault: ['auth tokens', 'secret values', 'full private file contents', 'automatic network upload']
    },
    redactionNotes
  }
}

export function renderDiagnosticsMarkdown(bundle: DiagnosticsBundle, includedSections?: Set<string>): string {
  const include = (key: string) => !includedSections || includedSections.has(key)
  const lines: string[] = []

  lines.push('# Codorq Diagnostics Report')
  lines.push('')
  lines.push(`Generated: ${bundle.generatedAt}  |  Version: ${bundle.version}`)
  lines.push('')

  if (include('environment')) {
    lines.push('## Environment')
    lines.push('')
    const s = bundle.system
    lines.push('| Field | Value |')
    lines.push('|---|---|')
    lines.push(`| Platform | ${s.platform} ${s.arch} ${s.release} |`)
    lines.push(`| Node | ${s.nodeVersion} |`)
    lines.push(`| Memory | ${s.freeMemGB} GB free / ${s.totalMemGB} GB total |`)
    lines.push(`| CPUs | ${s.cpus} |`)
    lines.push('')
  }

  if (include('configuration')) {
    lines.push('## Configuration')
    lines.push('')
    const c = bundle.config
    lines.push('| Setting | Value |')
    lines.push('|---|---|')
    lines.push(`| DB Engine | ${c.dbEngine} |`)
    lines.push(`| DB Mode | ${c.dbModeSafety.label} |`)
    lines.push(`| Shared Runtime Safe | ${c.dbModeSafety.sharedRuntimeSafe ? 'yes' : 'no'} |`)
    lines.push(`| Shared Runtime DB Requirement | ${c.dbModeSafety.guidance} See ${c.dbModeSafety.docs.join(' and ')}. |`)
    lines.push(`| Namespace | ${c.namespace} |`)
    lines.push(`| Profile | ${c.profile} |`)
    lines.push(`| Semantic | ${c.semanticEnabled ? 'enabled' : 'disabled'} |`)
    lines.push(`| Distillation | ${c.distillationEnabled ? 'enabled' : 'disabled'} |`)
    lines.push(`| Events | ${c.eventsEnabled ? 'enabled' : 'disabled'} |`)
    lines.push(`| Logging | ${c.loggingEnabled ? 'enabled' : 'disabled'} |`)
    lines.push('')
  }

  if (include('health')) {
    lines.push('## Health')
    lines.push('')
    if (bundle.health.preflight.length === 0) {
      lines.push('No preflight results.')
    } else {
      for (const p of bundle.health.preflight) {
        const icon = p.overall === 'pass' ? '✓' : p.overall === 'warn' ? '⚠' : '✗'
        lines.push(`- ${icon} **${p.family}**: ${p.overall}`)
        for (const c of p.checks) {
          const ci = c.status === 'pass' ? '✓' : c.status === 'warn' ? '⚠' : '✗'
          lines.push(`  - ${ci} ${c.label}: ${c.detail}`)
        }
      }
    }
    lines.push('')
  }

  if (include('workspaces')) {
    lines.push('## Workspaces')
    lines.push('')
    if (bundle.workspaces.length === 0) {
      lines.push('No workspaces.')
    } else {
      lines.push('| ID | Title | Status | Active Agents |')
      lines.push('|---|---|---|---|')
      for (const ws of bundle.workspaces) {
        lines.push(`| ${ws.id} | ${ws.title} | ${ws.status} | ${ws.activeAgents} |`)
      }
    }
    lines.push('')
  }

  if (include('roster')) {
    lines.push('## Agent Roster')
    lines.push('')
    if (bundle.roster.length === 0) {
      lines.push('No active agents.')
    } else {
      lines.push('| Family | Model | Roles | Lead | Status |')
      lines.push('|---|---|---|---|---|')
      for (const a of bundle.roster) {
        lines.push(`| ${a.family} | ${a.model || '-'} | ${a.roles.join(', ')} | ${a.isLead ? 'yes' : 'no'} | ${a.status} |`)
      }
    }
    lines.push('')
  }

  if (include('taskSummaries')) {
    lines.push('## Active Tasks')
    lines.push('')
    if (bundle.taskSummaries.length === 0) {
      lines.push('No active tasks.')
    } else {
      lines.push('| ID | Title | Status | Workspace |')
      lines.push('|---|---|---|---|')
      for (const t of bundle.taskSummaries) {
        lines.push(`| ${t.id.slice(0, 8)} | ${t.title.length > 60 ? t.title.slice(0, 57) + '...' : t.title} | ${t.status} | ${t.workspaceId} |`)
      }
    }
    lines.push('')
  }

  if (include('incidents')) {
    lines.push('## Diagnostics Inbox')
    lines.push('')
    if (bundle.incidents.length === 0) {
      lines.push('No reportable incidents matched the current filters.')
    } else {
      lines.push('| Time | Severity | Workspace | Source | Summary |')
      lines.push('|---|---|---|---|---|')
      for (const incident of bundle.incidents.slice(0, 50)) {
        lines.push(`| ${incident.timestamp} | ${incident.severity} | ${incident.workspaceId || '-'} | ${incident.source} | ${incident.summary} |`)
      }
    }
    lines.push('')
  }

  if (include('logs')) {
    lines.push('## Recent Log Excerpts')
    lines.push('')
    if (bundle.recentLogs.length === 0) {
      lines.push('No logs available (logging may be disabled).')
    } else {
      lines.push('```')
      for (const entry of bundle.recentLogs.slice(-50)) {
        const detail = entry.detail ? ` ${entry.detail}` : ''
        lines.push(`[${entry.timestamp}] ${entry.level} ${entry.namespace}/${entry.action} ${entry.entity}${detail}`)
      }
      lines.push('```')
    }
    lines.push('')
  }

  if (include('privacy')) {
    lines.push('## Privacy & Sharing')
    lines.push('')
    lines.push('- Nothing is uploaded automatically.')
    lines.push(`- Raw preview included: ${bundle.privacy.rawIncluded ? 'yes' : 'no'}.`)
    lines.push(`- Included by default: ${bundle.privacy.includedByDefault.join(', ')}.`)
    lines.push(`- Excluded by default: ${bundle.privacy.excludedByDefault.join(', ')}.`)
    lines.push('')
  }

  if (include('redactionNotes')) {
    lines.push('## Redaction Notes')
    lines.push('')
    for (const note of bundle.redactionNotes) {
      lines.push(`- ${note}`)
    }
    lines.push('')
    lines.push('_Share via GitHub issue, email, or Slack. Do not post publicly if it contains workspace-specific data._')
    lines.push('')
  }

  return lines.join('\n')
}

export function renderGithubIssueMarkdown(bundle: DiagnosticsBundle, options: { title?: string } = {}): string {
  const incidents = bundle.incidents
  const top = incidents[0]
  const safe = (value: string) => redactSensitiveText(value)
  const title = options.title
    ? options.title
    : top
      ? `Codorq: ${truncate(safe(top.summary), 100)}`
      : 'Codorq diagnostics report'

  const workspaceRefs = [...new Set(incidents.map((i) => i.workspaceId).filter((id): id is string => Boolean(id)))]
  const timestamps = incidents.map((i) => i.timestamp).filter(Boolean).sort()
  const timeRange = timestamps.length > 0 ? `${timestamps[0]} .. ${timestamps[timestamps.length - 1]}` : 'n/a'

  const lines: string[] = []
  lines.push(`# ${title}`)
  lines.push('')
  lines.push(`> Generated by \`codorq diagnostics --issue\` on ${bundle.generatedAt} (Codorq ${bundle.version}). Review and edit before sending to maintainers; nothing was uploaded automatically.`)
  lines.push('')

  lines.push('## Expected behavior')
  lines.push('')
  lines.push('<!-- What you expected Codorq to do. Edit as needed. -->')
  lines.push('Codorq runtime operations (MCP tools, task transitions, hooks, terminal/tmux, UI/API) complete without error.')
  lines.push('')

  lines.push('## Actual behavior')
  lines.push('')
  lines.push('<!-- Auto-filled from collected incidents; edit as needed. -->')
  if (incidents.length === 0) {
    lines.push('No incidents were collected. Describe the problem here.')
  } else {
    for (const incident of incidents.slice(0, 5)) {
      lines.push(`- [${incident.severity}] ${safe(incident.source)}: ${safe(incident.summary)}`)
    }
  }
  lines.push('')

  lines.push('## Reproduction / Context')
  lines.push('')
  lines.push(`- Workspace(s): ${workspaceRefs.length > 0 ? workspaceRefs.join(', ') : 'n/a'}`)
  const taskRefs = bundle.taskSummaries.slice(0, 5).map((t) => `${t.id.slice(0, 8)} (${safe(t.title)})`)
  lines.push(`- Related tasks: ${taskRefs.length > 0 ? taskRefs.join('; ') : 'n/a'}`)
  lines.push(`- Incident time range: ${timeRange}`)
  lines.push('- Steps to reproduce:')
  lines.push('  1. <!-- fill in -->')
  lines.push('')

  lines.push('## Environment')
  lines.push('')
  const s = bundle.system
  lines.push('| Field | Value |')
  lines.push('|---|---|')
  lines.push(`| Codorq version | ${bundle.version} |`)
  lines.push(`| Platform | ${s.platform} ${s.arch} ${s.release} |`)
  lines.push(`| Node | ${s.nodeVersion} |`)
  lines.push(`| DB engine | ${bundle.config.dbEngine} |`)
  lines.push(`| DB mode | ${bundle.config.dbModeSafety.label} |`)
  lines.push(`| Shared runtime DB requirement | ${bundle.config.dbModeSafety.guidance} |`)
  lines.push(`| Namespace | ${bundle.config.namespace} |`)
  lines.push(`| Profile | ${bundle.config.profile} |`)
  lines.push('')

  lines.push('## Relevant incidents (sanitized)')
  lines.push('')
  if (incidents.length === 0) {
    lines.push('No reportable incidents were collected for the selected filters.')
  } else {
    lines.push('| Time | Severity | Source | Summary |')
    lines.push('|---|---|---|---|')
    for (const incident of incidents.slice(0, 25)) {
      lines.push(`| ${incident.timestamp} | ${incident.severity} | ${safe(incident.source)} | ${safe(incident.summary)} |`)
    }
    lines.push('')
    const details = incidents.slice(0, 10).filter((i) => i.sanitizedDetail)
    if (details.length > 0) {
      lines.push('<details><summary>Sanitized detail excerpts</summary>')
      lines.push('')
      lines.push('```')
      for (const incident of details) {
        lines.push(`[${incident.timestamp}] ${incident.source}`)
        lines.push(incident.sanitizedDetail)
      }
      lines.push('```')
      lines.push('')
      lines.push('</details>')
    }
  }
  lines.push('')

  lines.push('## Privacy')
  lines.push('')
  lines.push('- Nothing is uploaded automatically; this report is generated locally for manual sharing.')
  lines.push('- Only sanitized incident details are included (raw previews are never embedded in an issue export).')
  lines.push(`- Excluded by default: ${bundle.privacy.excludedByDefault.join(', ')}.`)
  lines.push('')

  lines.push('## Sharing checklist')
  lines.push('')
  lines.push('- [ ] Attach the reviewed feedback bundle or diagnostics report, if available.')
  lines.push('- [ ] Confirm expected behavior, actual behavior, and reproduction steps are filled in.')
  lines.push('- [ ] Confirm whether terminal excerpts are included. If yes, keep them short and redacted.')
  lines.push('- [ ] Confirm no secrets, private file contents, or customer data remain in the issue body or attachments.')
  lines.push('')

  return lines.join('\n')
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 3))}...`
}

export function describeDiagnosticsDbMode(config: any): DiagnosticsDbModeSafety {
  const dbEngine = String(config?.dbEngine || '').toLowerCase()
  const localDev = Boolean(config?.localDev)
  const nodeEnv = String(config?.nodeEnv || process.env.NODE_ENV || '').toLowerCase()

  if (dbEngine === 'postgres') {
    return {
      mode: 'shared',
      label: 'Postgres shared runtime',
      sharedRuntimeSafe: true,
      postgresRequiredForShared: true,
      guidance: 'Shared Codorq runtime requires reachable Postgres and this configuration satisfies that requirement.',
      docs: SHARED_DB_MODE_DOCS
    }
  }

  if (dbEngine === 'sqlite' && nodeEnv === 'test') {
    return {
      mode: 'test',
      label: 'SQLite test mode',
      sharedRuntimeSafe: false,
      postgresRequiredForShared: true,
      guidance: 'SQLite is only for tests here; shared Codorq runtime requires reachable Postgres.',
      docs: SHARED_DB_MODE_DOCS
    }
  }

  return {
    mode: 'unsafe-shared',
    label: dbEngine === 'sqlite' ? 'SQLite unsafe for shared runtime' : 'Unknown DB mode',
    sharedRuntimeSafe: false,
    postgresRequiredForShared: true,
    guidance: 'SQLite is only allowed for isolated automated tests (NODE_ENV=test); PostgreSQL is required.',
    docs: SHARED_DB_MODE_DOCS
  }
}


export function writeDiagnosticsBundle(bundle: DiagnosticsBundle, outDir: string): { markdownPath: string; jsonPath: string } {
  mkdirSync(outDir, { recursive: true })
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const markdownPath = join(outDir, `codorq-diagnostics-${ts}.md`)
  const jsonPath = join(outDir, `codorq-diagnostics-${ts}.json`)
  writeFileSync(markdownPath, renderDiagnosticsMarkdown(bundle))
  writeFileSync(jsonPath, JSON.stringify(bundle, null, 2))
  return { markdownPath, jsonPath }
}

function buildIncidentFromLog(record: any, sanitizedDetail?: string, rawDetail?: string): DiagnosticsIncident | null {
  const timestamp = typeof record.timestamp === 'string' ? record.timestamp : new Date().toISOString()
  const source = [record.namespace, record.action].filter(Boolean).join('/') || String(record.entity || 'runtime')
  const summaryBase = String(record.message || record.entity || record.action || 'Codorq incident')
  const severity = severityFromRecord(record)
  if (severity === null) return null
  const workspaceId = typeof record.workspaceId === 'string' ? record.workspaceId : null
  return {
    id: `${timestamp}:${source}:${summaryBase}`.replace(/\s+/g, '-').slice(0, 160),
    timestamp,
    workspaceId,
    severity,
    source,
    summary: truncate(summaryBase, 140),
    sanitizedDetail: sanitizedDetail || '',
    rawDetail
  }
}

function severityFromRecord(record: any): DiagnosticsSeverity | null {
  const level = String(record.level || '').toLowerCase()
  const action = String(record.action || '').toLowerCase()
  const entity = String(record.entity || '').toLowerCase()
  if (level === 'error' || action.includes('fail') || action.includes('error') || entity.includes('diagnostic-error')) return 'high'
  if (level === 'warn' || action.includes('blocked') || action.includes('retry')) return 'medium'
  if (level === 'info' && (action.includes('report') || action.includes('incident'))) return 'low'
  return null
}

function matchesIncidentFilters(incident: DiagnosticsIncident, options: { workspace?: string; source?: string; severity?: DiagnosticsSeverity; since?: string; includeRaw?: boolean }): boolean {
  if (options.workspace && incident.workspaceId !== options.workspace) return false
  if (options.source && !incident.source.toLowerCase().includes(options.source.toLowerCase())) return false
  if (options.severity && incident.severity !== options.severity) return false
  if (options.since) {
    const since = Date.parse(options.since)
    const at = Date.parse(incident.timestamp)
    if (Number.isFinite(since) && Number.isFinite(at) && at < since) return false
  }
  return true
}
