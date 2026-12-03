import type { StorageAdapter } from '../db/adapter.js'

export interface SessionContext {
  sessionId: string
  agent: string
  title?: string
  projectPath?: string
  messages: Array<{
    role: string
    content: string
    timestamp: string
  }>
}

export interface SessionContextDeps {
  adapter: StorageAdapter
  namespace: string
  namespaceFromMetadataJson(input: string | null, fallback: string): string
  logEvent(event: {
    action: 'read' | 'read_denied'
    entity: 'session_context'
    entityId: string
    sessionId: string
    actorAgent: string
    projectPath?: string
    metadata?: { expectedNamespace: string; sessionNamespace: string }
  }): void
}

interface SessionContextSessionRow {
  id: string
  agent: string
  title: string | null
  projectPath: string | null
  metadataJson: string | null
}

interface SessionContextPostgresSessionRow extends SessionContextSessionRow {
  createdAt: string
  updatedAt: string
}

interface SessionContextMessageRow {
  role: string
  content: string
  timestamp: string
}

interface SessionContextPostgresMessageRow extends SessionContextMessageRow {
  sessionId: string
  metadataJson: string | null
}

function toMessageRecord(row: SessionContextMessageRow): SessionContext['messages'][number] {
  return {
    role: row.role,
    content: row.content,
    timestamp: row.timestamp
  }
}

export function getSessionContext(
  deps: SessionContextDeps,
  sessionId: string,
  messageLimit = 20
): SessionContext | null {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('getSessionContext called synchronously on non-sqlite engine. Use getSessionContextAsync instead.')
  }
  const session = adapter.requireSqlite()
    .prepare(
      `
      SELECT id, agent, title, project_path as projectPath
        , metadata_json as metadataJson
      FROM sessions
      WHERE id = ?
      `
    )
    .get(sessionId) as SessionContextSessionRow | undefined

  if (!session) return null
  const sessionNamespace = deps.namespaceFromMetadataJson(
    session.metadataJson,
    deps.namespace
  )
  if (sessionNamespace !== deps.namespace) {
    deps.logEvent({
      action: 'read_denied',
      entity: 'session_context',
      entityId: sessionId,
      sessionId,
      actorAgent: session.agent,
      metadata: { expectedNamespace: deps.namespace, sessionNamespace }
    })
    return null
  }

  const messages = adapter.requireSqlite()
    .prepare(
      `
      SELECT role, content, timestamp
      FROM messages
      WHERE session_id = ?
      ORDER BY timestamp DESC
      LIMIT ?
      `
    )
    .all(sessionId, messageLimit) as SessionContextMessageRow[]

  const out: SessionContext = {
    sessionId: session.id,
    agent: session.agent,
    title: session.title || undefined,
    projectPath: session.projectPath || undefined,
    messages: messages.reverse()
  }
  deps.logEvent({
    action: 'read',
    entity: 'session_context',
    entityId: session.id,
    sessionId: session.id,
    actorAgent: session.agent,
    projectPath: out.projectPath
  })
  return out
}

export async function getSessionContextPostgres(
  deps: SessionContextDeps,
  sessionId: string,
  messageLimit = 20
): Promise<SessionContext | null> {
  const pool = deps.adapter.requirePostgres()
  const sessionResult = await pool.query<SessionContextPostgresSessionRow>(
    `
    SELECT id, agent, project_path as "projectPath", title,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           metadata_json as "metadataJson"
    FROM sessions
    WHERE id = $1
    `,
    [sessionId]
  )
  const row = sessionResult.rows[0]
  if (!row) return null
  const sessionNamespace = deps.namespaceFromMetadataJson(row.metadataJson, deps.namespace)
  if (sessionNamespace !== deps.namespace) {
    deps.logEvent({
      action: 'read_denied',
      entity: 'session_context',
      entityId: sessionId,
      sessionId,
      actorAgent: row.agent,
      metadata: { expectedNamespace: deps.namespace, sessionNamespace }
    })
    return null
  }

  const messageResult = await pool.query<SessionContextPostgresMessageRow>(
    `
    SELECT session_id as "sessionId", role, content,
           to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as timestamp,
           metadata_json as "metadataJson"
    FROM messages
    WHERE session_id = $1
    ORDER BY timestamp DESC
    LIMIT $2
    `,
    [sessionId, messageLimit]
  )

  const out: SessionContext = {
    sessionId: row.id,
    agent: row.agent,
    title: row.title || undefined,
    projectPath: row.projectPath || undefined,
    messages: messageResult.rows.map(toMessageRecord).reverse()
  }
  deps.logEvent({
    action: 'read',
    entity: 'session_context',
    entityId: row.id,
    sessionId: row.id,
    actorAgent: row.agent,
    projectPath: out.projectPath
  })
  return out
}
