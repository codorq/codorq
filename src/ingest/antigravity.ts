import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { IngestSession, nowIso, toText, walkNamedFiles } from './common.js'

function parseJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

function normalizeRole(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const role = raw.toLowerCase()
  if (role === 'user' || role === 'assistant' || role === 'system' || role === 'tool') return role
  if (role === 'model') return 'assistant'
  return null
}

export function parseAntigravityLogsFile(filePath: string): IngestSession | null {
  let rows: unknown
  try {
    rows = parseJson(filePath)
  } catch {
    return null
  }
  if (!Array.isArray(rows) || rows.length === 0) return null

  const messages: IngestSession['messages'] = []
  let sessionId: string | undefined
  let projectPath: string | undefined

  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const rec = row as Record<string, unknown>
    sessionId ||= typeof rec.sessionId === 'string' ? rec.sessionId : undefined
    sessionId ||= typeof rec.session_id === 'string' ? rec.session_id : undefined
    projectPath ||= typeof rec.cwd === 'string' ? rec.cwd : undefined
    projectPath ||= typeof rec.project_path === 'string' ? rec.project_path : undefined

    const role = normalizeRole(rec.type) || normalizeRole(rec.role)
    if (!role || role === 'system' || role === 'tool') continue

    const content = toText(rec.message || rec.content || rec.text).trim()
    if (!content) continue

    const timestamp =
      typeof rec.timestamp === 'string'
        ? rec.timestamp
        : typeof rec.created_at === 'string'
          ? rec.created_at
          : nowIso()

    messages.push({ role, content, timestamp })
  }

  if (messages.length === 0 || !sessionId) return null
  const firstUser = messages.find((message) => message.role === 'user')
  const title = firstUser?.content.slice(0, 80)

  return {
    id: sessionId,
    agent: 'antigravity',
    projectPath: projectPath || dirname(dirname(filePath)),
    title,
    messages
  }
}

export function collectAntigravitySessions(rootPath: string, fileLimit = 200): IngestSession[] {
  const files = walkNamedFiles(rootPath, 'logs.json', fileLimit)
  const sessions: IngestSession[] = []
  for (const file of files) {
    const session = parseAntigravityLogsFile(file)
    if (session) sessions.push(session)
  }
  return sessions
}

export const parseGeminiLogsFile = parseAntigravityLogsFile
export const collectGeminiSessions = collectAntigravitySessions
