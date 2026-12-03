import { dirname } from 'node:path'
import { IngestSession, inferSessionId, nowIso, parseJsonl, toText, walkJsonlFiles } from './common.js'

function normalizeRole(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const role = raw.toLowerCase()
  if (role === 'user' || role === 'assistant') return role
  return null
}

export function parseClaudeJsonlFile(filePath: string): IngestSession | null {
  const rows = parseJsonl(filePath)
  if (rows.length === 0) return null

  const messages: IngestSession['messages'] = []
  let sessionId = inferSessionId(filePath)
  let projectPath: string | undefined

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    if (typeof rec.session_id === 'string') sessionId = rec.session_id
    if (typeof rec.cwd === 'string') projectPath = rec.cwd
    if (typeof rec.project_path === 'string') projectPath = rec.project_path

    const role = normalizeRole(rec.role) || normalizeRole(rec.type)
    if (!role) continue

    const content = toText(rec.content || rec.message || rec.text).trim()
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
    agent: 'claude',
    projectPath: projectPath || dirname(filePath),
    title,
    messages
  }
}

export function collectClaudeSessions(rootPath: string, fileLimit = 200): IngestSession[] {
  const files = walkJsonlFiles(rootPath, fileLimit)
  const sessions: IngestSession[] = []
  for (const file of files) {
    const session = parseClaudeJsonlFile(file)
    if (session) sessions.push(session)
  }
  return sessions
}
