import { createHash } from 'node:crypto'
import type { StorageAdapter } from '../db/adapter.js'

/** Read-only check of the actual index; a retained retrieval receipt cannot revive archived content. */
export async function isMemoryLoopDocumentIndexed(adapter: StorageAdapter, path: string, digest: string, projectPath: string): Promise<boolean> {
  let row: { content: string; scope: string; projectPath?: string; archived: boolean | number } | undefined
  if (adapter.engine === 'sqlite') {
    row = adapter.requireSqlite().prepare('SELECT content, scope, project_path AS projectPath, archived FROM memory_docs WHERE path = ?').get(path) as typeof row
  } else {
    const result = await adapter.requirePostgres().query('SELECT content, scope, project_path AS "projectPath", archived FROM memory_docs WHERE path = $1', [path])
    row = result.rows[0]
  }
  return Boolean(row && !row.archived && row.scope === 'workspace' && row.projectPath === projectPath &&
    createHash('sha256').update(row.content).digest('hex') === digest)
}
