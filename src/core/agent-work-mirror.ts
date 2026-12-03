// Phase 1 file mirror (research e3dd23c6): write a stable, cache-friendly
// `.codorq/workspaces/<workspaceId>/agents/<agentId>/my-work.md` so routine
// agent check-ins can Read a file slice instead of paying for a full
// `workspace_my_work` MCP payload every turn. The mirror is generated from the
// exact `workspace_my_work` data; agents treat a file older than the staleness
// TTL as stale and fall back to MCP.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

// Path segments come from string tool inputs (workspaceId/agentId). Reject any
// segment that could escape the mirror root via traversal or absolute paths,
// rather than trusting callers. Allow only simple id characters; '.' and '..'
// are rejected explicitly since they match the character class.
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/
function safeSegment(kind: string, value: string): string {
  if (!value || value === '.' || value === '..' || !SAFE_SEGMENT_PATTERN.test(value)) {
    throw new Error(`Unsafe ${kind} path segment: ${JSON.stringify(value)}`)
  }
  return value
}

export const AGENT_MY_WORK_MIRROR_VERSION = 1
export const AGENT_MY_WORK_MIRROR_STALE_MS = 60_000
const BODY_SIZE_BUDGET_BYTES = 8 * 1024

export interface MirrorTaskLine {
  id: string
  title?: string
  status?: string
  priority?: number
  complexity?: number
}

export interface MirrorQaLine {
  taskId?: string
  outcome?: string
  failingChecks?: number
}

export interface MirrorAttentionLine {
  eventType?: string
  eventTaskId?: string
  eventStatus?: string
  sender?: string
}

export interface AgentMyWorkMirrorInput {
  workspaceId: string
  agentId: string
  generatedAt: string
  sourceEtag?: string
  assigned: MirrorTaskLine[]
  inProgress: MirrorTaskLine[]
  roleReady: Record<string, MirrorTaskLine[]>
  recentQa?: MirrorQaLine[]
  channelAttention?: MirrorAttentionLine[]
}

// Relative path (POSIX) of the mirror within the data dir, and the absolute
// path when joined with a base dir. Kept as one helper so tests and the runtime
// agree on layout.
export function agentMyWorkMirrorRelPath(workspaceId: string, agentId: string): string {
  return `workspaces/${safeSegment('workspaceId', workspaceId)}/agents/${safeSegment('agentId', agentId)}/my-work.md`
}

export function agentMyWorkMirrorPath(baseDir: string, workspaceId: string, agentId: string): string {
  const target = join(baseDir, 'workspaces', safeSegment('workspaceId', workspaceId), 'agents', safeSegment('agentId', agentId), 'my-work.md')
  // Defense in depth: even though safeSegment blocks traversal, verify the
  // resolved target stays under baseDir before any caller writes to it.
  const resolvedBase = resolve(baseDir)
  if (!resolve(target).startsWith(resolvedBase + sep)) {
    throw new Error('Agent my-work mirror path escapes base directory')
  }
  return target
}

export function isAgentMyWorkMirrorStale(
  generatedAt: string,
  nowMs: number,
  ttlMs: number = AGENT_MY_WORK_MIRROR_STALE_MS
): boolean {
  const generatedMs = Date.parse(generatedAt)
  if (!Number.isFinite(generatedMs)) return true
  return nowMs - generatedMs > ttlMs
}

function truncateTitle(title: string | undefined): string {
  const clean = (title ?? '').replace(/\s+/g, ' ').trim()
  return clean.length <= 80 ? clean : `${clean.slice(0, 77)}...`
}

// Deterministic ordering so unchanged state produces byte-identical bodies
// (prompt-cache friendly): priority asc, then status, then id.
function sortTaskLines(lines: MirrorTaskLine[]): MirrorTaskLine[] {
  return [...lines].sort((a, b) => {
    const pa = a.priority ?? 99
    const pb = b.priority ?? 99
    if (pa !== pb) return pa - pb
    const sa = a.status ?? ''
    const sb = b.status ?? ''
    if (sa !== sb) return sa < sb ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

function formatTaskLine(line: MirrorTaskLine): string {
  const parts = [
    `P${line.priority ?? '?'}`,
    `C${line.complexity ?? '?'}`,
    line.status ?? '?',
    line.id,
    truncateTitle(line.title)
  ]
  return `- ${parts.join(' ')}`.trimEnd()
}

function renderTaskSection(title: string, lines: MirrorTaskLine[]): string {
  if (lines.length === 0) return `## ${title}\n- none`
  const body = sortTaskLines(lines).map(formatTaskLine).join('\n')
  return `## ${title}\n${body}`
}

export function renderAgentMyWorkMirror(input: AgentMyWorkMirrorInput): string {
  const frontmatter = [
    '---',
    `mirrorVersion: ${AGENT_MY_WORK_MIRROR_VERSION}`,
    `workspaceId: ${input.workspaceId}`,
    `agentId: ${input.agentId}`,
    'sourceTool: workspace_my_work',
    `sourceEtag: ${JSON.stringify(input.sourceEtag ?? '')}`,
    `generatedAt: ${input.generatedAt}`,
    '---'
  ].join('\n')

  const roleReadySection: string[] = ['## Role Ready']
  const roles = Object.keys(input.roleReady).sort()
  const roleLines = roles.flatMap((role) => {
    const lines = input.roleReady[role] ?? []
    if (lines.length === 0) return []
    return [`### ${role}`, ...sortTaskLines(lines).map(formatTaskLine)]
  })
  if (roleLines.length === 0) roleReadySection.push('- none')
  else roleReadySection.push(...roleLines)

  const qaLines = (input.recentQa ?? []).slice(0, 10).map((qa) => {
    const failing = typeof qa.failingChecks === 'number' && qa.failingChecks > 0 ? ` ${qa.failingChecks} failing` : ''
    return `- ${qa.outcome ?? '?'} ${qa.taskId ?? '?'}${failing}`.trimEnd()
  })
  const qaSection = `## Recent QA Signals\n${qaLines.length ? qaLines.join('\n') : '- none'}`

  const attnLines = (input.channelAttention ?? []).slice(0, 10).map((a) => {
    const parts = [a.eventType ?? 'message', a.eventTaskId ?? '', a.eventStatus ?? '', a.sender ?? '']
      .map((p) => p.trim())
      .filter(Boolean)
    return `- ${parts.join(' ')}`.trimEnd()
  })
  const attnSection = `## Channel Attention\n${attnLines.length ? attnLines.join('\n') : '- none'}`

  const sections = [
    '# My Work',
    renderTaskSection('Assigned', input.assigned),
    renderTaskSection('In Progress', input.inProgress),
    roleReadySection.join('\n'),
    qaSection,
    attnSection
  ]

  let body = sections.join('\n\n')
  if (Buffer.byteLength(body, 'utf8') > BODY_SIZE_BUDGET_BYTES) {
    body = `${body.slice(0, BODY_SIZE_BUDGET_BYTES)}\n\n> [truncated: body exceeded ${BODY_SIZE_BUDGET_BYTES}B budget; run workspace_my_work for full detail]`
  }

  return `${frontmatter}\n\n${body}\n`
}

// Atomic write: temp file + rename into place so a concurrent reader never sees
// a partial mirror. Best-effort; the caller should not fail its main flow on error.
export function writeAgentMyWorkMirror(baseDir: string, input: AgentMyWorkMirrorInput): string {
  const target = agentMyWorkMirrorPath(baseDir, input.workspaceId, input.agentId)
  const contents = renderAgentMyWorkMirror(input)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, contents, 'utf8')
  renameSync(tmp, target)
  return target
}
