import { cleanupConversationAttachmentFiles } from './conversation-attachments.js'
// Retention that does not depend on anyone still talking.
//
// Contract gap G1 (docs/plans/OPERATOR_LEAD_CONVERSATION_CONTRACT.md): retention was enforced only
// as a side effect of `conversation-capture`, from a single call site, so a lineage whose agent had
// stopped, rotated, expired or unregistered kept its rows for as long as nobody ran capture for it
// again. The limits were real for a busy agent and decorative for a quiet one - which is the wrong
// way round for a privacy boundary, because the quiet lineage is the one nobody is watching.
//
// This sweep is workspace-wide and enumerates lineages from the stored rows rather than from the
// live roster, deliberately: the rows are the only place a rotated-away or unregistered lineage
// still exists. Retention semantics are reused unchanged from `applyConversationRetention`; there
// is no archive and nothing is promoted anywhere.

import type { StorageAdapter } from '../db/adapter.js'
import {
  DEFAULT_CONVERSATION_RETENTION,
  type ConversationRetentionPolicy
} from './conversation-log.js'
import { pruneConversationMessagesAsync, type ConversationStoreDeps } from './conversation-store.js'

export interface ConversationLineageRef {
  workspaceId: string
  lineageKey: string
}

/**
 * Every lineage that currently has stored rows, optionally narrowed to one workspace.
 *
 * Read from `conversation_messages` and not from the agent roster: a lineage with rows and no live
 * agent is exactly the case this sweep exists for.
 */
export async function listConversationLineagesAsync(
  adapter: StorageAdapter,
  workspaceId?: string
): Promise<ConversationLineageRef[]> {
  const where = workspaceId ? 'WHERE workspace_id = ?' : ''
  const sql = `SELECT DISTINCT workspace_id, lineage_key FROM conversation_messages ${where} ORDER BY workspace_id, lineage_key`
  const params = workspaceId ? [workspaceId] : []
  const rows = adapter.engine === 'postgres'
    ? (await adapter.requirePostgres().query(
      workspaceId ? sql.replace('?', '$1') : sql,
      params
    )).rows
    : adapter.requireSqlite().prepare(sql).all(...params as any[])
  return (rows as any[]).map((row) => ({
    workspaceId: row.workspace_id ?? row.workspaceId,
    lineageKey: row.lineage_key ?? row.lineageKey
  }))
}

export interface ConversationSweepResult {
  lineages: number
  purged: number
  /** Lineages whose prune threw, so a single bad lineage cannot stop the rest of the sweep. */
  failures: Array<{ lineage: ConversationLineageRef; error: string }>
}

export async function sweepConversationRetentionAsync(
  deps: ConversationStoreDeps,
  input: { workspaceId?: string; policy?: ConversationRetentionPolicy; now?: Date } = {}
): Promise<ConversationSweepResult> {
  const policy = input.policy ?? DEFAULT_CONVERSATION_RETENTION
  const now = input.now ?? new Date()
  const lineages = await listConversationLineagesAsync(deps.getAdapter(), input.workspaceId)
  const result: ConversationSweepResult = { lineages: lineages.length, purged: 0, failures: [] }
  for (const lineage of lineages) {
    try {
      // An explicit lineageKey is authoritative in prune's resolution, which is what a sweep over
      // stored rows needs: no backend id has to still exist for its history to be pruned.
      const { purged } = await pruneConversationMessagesAsync(deps, {
        workspaceId: lineage.workspaceId,
        agentId: lineage.lineageKey,
        lineageKey: lineage.lineageKey,
        policy,
        now
      })
      result.purged += purged
    } catch (err) {
      result.failures.push({ lineage, error: err instanceof Error ? err.message : String(err) })
    }
  }
  await cleanupConversationAttachmentFiles(deps)
  return result
}

export interface RetentionSweepState {
  lastSweepAt?: number
}

/**
 * Cadence gate, kept pure so the schedule is testable without a timer.
 *
 * The sweep rides the existing maintenance tick rather than adding a timer of its own: retention
 * measured in days does not need a minute-by-minute sweep, and a second background timer is a
 * second thing to leak in tests and in production.
 */
export const DEFAULT_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000

export function shouldRunRetentionSweep(
  state: RetentionSweepState,
  now: number,
  intervalMs = DEFAULT_RETENTION_SWEEP_INTERVAL_MS
): boolean {
  if (state.lastSweepAt === undefined) return true
  return now - state.lastSweepAt >= intervalMs
}
