import type pg from 'pg'
import type Database from 'better-sqlite3'
import {
  TASK_METADATA_ARCHIVED_EVENT,
  partitionTaskMetadata
} from '../core/task-metadata-contract.js'

export interface TaskMetadataCompactionOutcome {
  scannedTasks: number
  compactedTasks: number
  archivedKeys: number
}

interface TaskRow {
  id: string
  list_id: string
  metadata_json: string | null
}

/**
 * One-time compaction of task rows written before the bounded state contract existed. Every field
 * outside the contract is archived verbatim as one `task_metadata_archived` event per task, so the
 * audit trail survives, and the row keeps only the bounded state plus the history pointer.
 *
 * Safe to re-run: a record that already matches the contract produces no event and no write.
 */
export async function compactLegacyTaskMetadata(
  db: pg.Pool | Database.Database,
  engine: 'postgres' | 'sqlite'
): Promise<TaskMetadataCompactionOutcome> {
  const now = new Date().toISOString()
  const outcome: TaskMetadataCompactionOutcome = { scannedTasks: 0, compactedTasks: 0, archivedKeys: 0 }

  for (const row of await readTaskRows(db, engine)) {
    outcome.scannedTasks += 1
    const metadata = parseMetadata(row.metadata_json)
    if (!metadata) continue

    const partition = partitionTaskMetadata(metadata, now)
    if (partition.archivedKeys.length === 0) continue

    // Wrap archive-event insert + row rewrite in a transaction so a crash between the two
    // cannot duplicate the audit event on re-run (finding eee5060f).
    if (engine === 'postgres') {
      const client = await (db as pg.Pool).connect()
      try {
        await client.query('BEGIN')
        await writeArchiveEventPg(client, row, partition.history, now)
        await writeCompactedMetadataPg(client, row.id, partition.state)
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      } finally {
        client.release()
      }
    } else {
      const sqliteDb = db as Database.Database
      sqliteDb.transaction(() => {
        writeArchiveEventSqlite(sqliteDb, row, partition.history, now)
        writeCompactedMetadataSqlite(sqliteDb, row.id, partition.state)
      })()
    }
    outcome.compactedTasks += 1
    outcome.archivedKeys += partition.archivedKeys.length
  }

  return outcome
}

function parseMetadata(input: string | null): Record<string, unknown> | undefined {
  if (!input) return undefined
  try {
    const parsed = JSON.parse(input)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return undefined
  }
  return undefined
}

async function readTaskRows(
  db: pg.Pool | Database.Database,
  engine: 'postgres' | 'sqlite'
): Promise<TaskRow[]> {
  const sql = 'SELECT id, list_id, metadata_json FROM tasks WHERE metadata_json IS NOT NULL'
  if (engine === 'postgres') {
    const result = await (db as pg.Pool).query<TaskRow>(sql)
    return result.rows
  }
  return (db as Database.Database).prepare(sql).all() as TaskRow[]
}

async function writeArchiveEventPg(
  client: pg.PoolClient,
  row: TaskRow,
  fields: Record<string, unknown>,
  now: string
): Promise<void> {
  const payload = JSON.stringify({
    at: now,
    source: 'legacy_metadata_compaction',
    fields
  })
  await client.query(
    `
    INSERT INTO task_events (
      list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    `,
    [row.list_id, row.id, TASK_METADATA_ARCHIVED_EVENT, 'system', null, payload, now]
  )
}

function writeArchiveEventSqlite(
  db: Database.Database,
  row: TaskRow,
  fields: Record<string, unknown>,
  now: string
): void {
  const payload = JSON.stringify({
    at: now,
    source: 'legacy_metadata_compaction',
    fields
  })
  db
    .prepare(
      `
      INSERT INTO task_events (
        list_id, task_id, event_type, actor_agent, actor_agent_id, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `
    )
    .run(row.list_id, row.id, TASK_METADATA_ARCHIVED_EVENT, 'system', null, payload, now)
}

async function writeCompactedMetadataPg(
  client: pg.PoolClient,
  taskId: string,
  state: Record<string, unknown>
): Promise<void> {
  const metadataJson = JSON.stringify(state)
  await client.query('UPDATE tasks SET metadata_json = $1 WHERE id = $2', [metadataJson, taskId])
}

function writeCompactedMetadataSqlite(
  db: Database.Database,
  taskId: string,
  state: Record<string, unknown>
): void {
  const metadataJson = JSON.stringify(state)
  db.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(metadataJson, taskId)
}
