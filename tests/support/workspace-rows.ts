import type { MemoryDb } from '../../src/db/index.js'

// Tasks written into a `<namespace>::workspace-<id>` list fire the codorq_workspace_events_*
// triggers, which insert into workspace_events — and that table has a foreign key to
// workspaces(id). A fixture that inserts a task list and a task directly, without the workspace
// row production always has, therefore fails with SQLITE_CONSTRAINT_FOREIGNKEY on the *task*
// insert, where the cause is not visible. Create the parent row first.
export function insertWorkspaceRow(
  db: MemoryDb,
  workspaceId: string,
  options: { title?: string; namespace?: string } = {}
): void {
  const now = new Date().toISOString()
  db.getAdapter().requireSqlite().prepare(`
    INSERT OR IGNORE INTO workspaces (id, title, namespace, status, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(workspaceId, options.title ?? workspaceId, options.namespace ?? 'work', now, now)
}

/** Workspace id embedded in a `<namespace>::workspace-<id>` task-list id, if it has one. */
export function workspaceIdFromListId(listId: string): string | undefined {
  const marker = '::workspace-'
  const at = listId.indexOf(marker)
  return at === -1 ? undefined : listId.slice(at + marker.length)
}

/** Creates the workspace row a task list implies, so trigger-backed inserts satisfy their FK. */
export function insertWorkspaceRowForList(db: MemoryDb, listId: string): void {
  const workspaceId = workspaceIdFromListId(listId)
  if (workspaceId) insertWorkspaceRow(db, workspaceId)
}
