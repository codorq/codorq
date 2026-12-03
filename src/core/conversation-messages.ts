import type { SqliteHandle, StorageAdapter } from '../db/adapter.js'
import { redactSensitiveText } from '../security.js'
import { MessageInputSchema } from './schemas.js'

export interface ConversationMessagesDeps {
  getSqliteDb: () => SqliteHandle
  getAdapter: () => StorageAdapter
  namespace: string
  redactSensitive: boolean
  withNamespace: (
    metadata: Record<string, unknown> | undefined,
    namespace: string
  ) => Record<string, unknown>
  logEvent: (event: {
    action: 'write'
    entity: 'message'
    entityId: string
    sessionId: string
    metadata: { role: string }
  }) => void
}

function prepareMessage(
  deps: ConversationMessagesDeps,
  input: unknown
) {
  const parsed = MessageInputSchema.parse(input)
  const metadata = deps.withNamespace(parsed.metadata, deps.namespace)
  const timestamp = parsed.timestamp || new Date().toISOString()
  const content = deps.redactSensitive
    ? redactSensitiveText(parsed.content)
    : parsed.content

  return { parsed, metadata, timestamp, content }
}

export function addMessage(deps: ConversationMessagesDeps, input: unknown): void {
  const { parsed, metadata, timestamp, content } = prepareMessage(deps, input)
  deps.getSqliteDb()
    .prepare(
      `
        INSERT INTO messages (session_id, role, content, timestamp, metadata_json)
        VALUES (?, ?, ?, ?, ?)
        `
    )
    .run(
      parsed.sessionId,
      parsed.role,
      content,
      timestamp,
      metadata ? JSON.stringify(metadata) : null
    )

  deps.getSqliteDb()
    .prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')
    .run(timestamp, parsed.sessionId)
  deps.logEvent({
    action: 'write',
    entity: 'message',
    entityId: parsed.sessionId,
    sessionId: parsed.sessionId,
    metadata: { role: parsed.role }
  })
}

/**
 * Insert the message only when `fence`, an `UPDATE ... RETURNING` statement written with `?`
 * placeholders, updates a row, and do both as one atomic write. Returns whether it was inserted.
 */
export async function addMessageFencedAsync(
  deps: ConversationMessagesDeps,
  input: unknown,
  fence: { sql: string; values: unknown[] }
): Promise<boolean> {
  const { parsed, metadata, timestamp, content } = prepareMessage(deps, input)
  const row = [parsed.sessionId, parsed.role, content, timestamp, metadata ? JSON.stringify(metadata) : null]
  const adapter = deps.getAdapter()
  let inserted: boolean
  if (adapter.engine === 'sqlite') {
    const db = adapter.requireSqlite()
    inserted = db.transaction(() => {
      if (!db.prepare(fence.sql).all(...fence.values).length) return false
      db.prepare('INSERT INTO messages (session_id, role, content, timestamp, metadata_json) VALUES (?, ?, ?, ?, ?)').run(...row)
      db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(timestamp, parsed.sessionId)
      return true
    })()
  } else {
    let index = 0
    const fenceSql = fence.sql.replace(/\?/g, () => `$${++index}`)
    const at = (n: number) => `$${index + n}`
    const pool = adapter.requirePostgres()
    const result = await pool.query(`WITH fence AS (${fenceSql})
      INSERT INTO messages (session_id, role, content, timestamp, metadata_json)
      SELECT ${at(1)}::text, ${at(2)}::text, ${at(3)}::text, ${at(4)}::timestamptz, ${at(5)}::text FROM fence RETURNING id`,
    [...fence.values, ...row])
    inserted = (result.rowCount ?? 0) > 0
    if (inserted) await pool.query('UPDATE sessions SET updated_at = $1 WHERE id = $2', [timestamp, parsed.sessionId])
  }
  if (inserted) {
    deps.logEvent({ action: 'write', entity: 'message', entityId: parsed.sessionId, sessionId: parsed.sessionId, metadata: { role: parsed.role } })
  }
  return inserted
}

export async function addMessagePostgresAsync(
  deps: ConversationMessagesDeps,
  input: unknown
): Promise<void> {
  const { parsed, metadata, timestamp, content } = prepareMessage(deps, input)
  const pool = deps.getAdapter().requirePostgres()
  await pool.query(
    `
      INSERT INTO messages (session_id, role, content, timestamp, metadata_json)
      VALUES ($1, $2, $3, $4, $5)
      `,
    [
      parsed.sessionId,
      parsed.role,
      content,
      timestamp,
      metadata ? JSON.stringify(metadata) : null
    ]
  )
  await pool.query('UPDATE sessions SET updated_at = $1 WHERE id = $2', [timestamp, parsed.sessionId])
  deps.logEvent({
    action: 'write',
    entity: 'message',
    entityId: parsed.sessionId,
    sessionId: parsed.sessionId,
    metadata: { role: parsed.role }
  })
}
