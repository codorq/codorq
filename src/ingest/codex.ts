import { dirname } from 'node:path'
import { IngestSession, inferSessionId, nowIso, parseJsonl, toText, walkJsonlFiles } from './common.js'

function normalizeRole(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const role = raw.toLowerCase()
  if (role === 'user' || role === 'assistant' || role === 'system' || role === 'tool') return role
  return null
}

function extractRole(rec: Record<string, unknown>): string | null {
  return (
    normalizeRole(rec.role) ||
    normalizeRole(rec.sender) ||
    normalizeRole(rec.type) ||
    normalizeRole((rec.message as Record<string, unknown> | undefined)?.role)
  )
}

export function parseCodexJsonlFile(filePath: string): IngestSession | null {
  const rows = parseJsonl(filePath)
  if (rows.length === 0) return null

  const messages: IngestSession['messages'] = []
  let sessionId = inferSessionId(filePath)
  let projectPath: string | undefined

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    if (typeof rec.session_id === 'string') sessionId = rec.session_id
    if (typeof rec.sessionId === 'string') sessionId = rec.sessionId
    if (typeof rec.cwd === 'string') projectPath = rec.cwd
    if (typeof rec.project_path === 'string') projectPath = rec.project_path

    const role = extractRole(rec)
    if (!role || role === 'system' || role === 'tool') continue

    const content = toText(rec.content || rec.message || rec.text || rec.output).trim()
    if (!content) continue

    const timestamp =
      typeof rec.timestamp === 'string'
        ? rec.timestamp
        : typeof rec.created_at === 'string'
          ? rec.created_at
          : nowIso()

    messages.push({ role, content, timestamp })
  }

  if (messages.length === 0) return null
  const firstUser = messages.find((m) => m.role === 'user')
  const title = firstUser?.content.slice(0, 80)

  return {
    id: sessionId,
    agent: 'codex',
    projectPath: projectPath || dirname(filePath),
    title,
    messages
  }
}

export function collectCodexSessions(rootPath: string, fileLimit = 200): IngestSession[] {
  const files = walkJsonlFiles(rootPath, fileLimit)
  const sessions: IngestSession[] = []
  for (const file of files) {
    const session = parseCodexJsonlFile(file)
    if (session) sessions.push(session)
  }
  return sessions
}
