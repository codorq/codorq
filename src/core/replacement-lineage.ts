import { sodExceptionFor } from './sod-exception.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { TaskStatus } from '../tasks/status.js'
import { allowsSodRelaxation, isSummaryTaskMetadata, violatesStageSeparationOfDuties } from './task-stage-routing.js'

type Row = { id: string; successor: string | null }
type Edge = { predecessor: string; successor: string }

// Only explicit recovery writes to the runtime-owned rotation column are evidence.
// Pane displacement and duplicate cleanup describe occupancy, never participants.
// Labels, warmStartFrom and arbitrary agent metadata never establish independence or lineage.
function participantIds(actorId: string, agents: Row[], edges: Edge[]): string[] {
  const known = new Set(agents.map((agent) => agent.id))
  const outgoing = new Map<string, Set<string>>()
  const neighbors = new Map<string, Set<string>>()
  for (const edge of edges) {
    if (!outgoing.has(edge.predecessor)) outgoing.set(edge.predecessor, new Set())
    outgoing.get(edge.predecessor)!.add(edge.successor)
    for (const [a, b] of [[edge.predecessor, edge.successor], [edge.successor, edge.predecessor]]) {
      if (!neighbors.has(a)) neighbors.set(a, new Set())
      neighbors.get(a)!.add(b)
    }
  }
  const component = new Set<string>()
  const pending = [actorId]
  while (pending.length) {
    const id = pending.pop()!
    if (component.has(id)) continue
    if (!known.has(id)) throw new Error(`Invalid replacement lineage: missing or cross-workspace agent ${id}`)
    component.add(id)
    if (component.size > 256) throw new Error('Invalid replacement lineage: traversal limit exceeded')
    pending.push(...(neighbors.get(id) || []))
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error('Invalid replacement lineage: cyclic recovery records')
    if (visited.has(id)) return
    visiting.add(id)
    for (const next of outgoing.get(id) || []) visit(next)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of component) visit(id)
  return [...component]
}

const agentsSql = 'SELECT id, recovery_successor_id AS successor FROM agent_instances WHERE workspace_id = '

export function readReplacementParticipantIds(adapter: StorageAdapter, workspaceId: string, actorId: string): string[] {
  const db = adapter.requireSqlite()
  const agents = db.prepare(agentsSql + '?').all(workspaceId) as Row[]
  return participantIds(actorId, agents, agents.filter((row) => row.successor).map((row) => ({ predecessor: row.id, successor: row.successor! })))
}

export async function readReplacementParticipantIdsAsync(adapter: StorageAdapter, workspaceId: string, actorId: string): Promise<string[]> {
  if (adapter.engine === 'sqlite') return readReplacementParticipantIds(adapter, workspaceId, actorId)
  const db = adapter.requirePostgres()
  const agents = (await db.query(agentsSql + '$1', [workspaceId])).rows as Row[]
  return participantIds(actorId, agents, agents.filter((row) => row.successor).map((row) => ({ predecessor: row.id, successor: row.successor! })))
}

type ActorEvent = { actor: string; event: string; from: string | null; to: string | null }
function assertIndependent(ids: string[], metadata: Record<string, unknown> | undefined, status: TaskStatus, events: ActorEvent[]): void {
  if (isSummaryTaskMetadata(metadata)) return
  if (sodExceptionFor(metadata, status, ids[0])) return
  if (ids.length === 1 && allowsSodRelaxation(metadata)) return
  if (ids.length > 1 && metadata) {
    const routing = metadata.routing as Record<string, unknown> | undefined
    metadata = { ...metadata, workflowMode: undefined, soloMode: false, sodOverride: undefined,
      routing: { ...routing, allowSodRelaxation: false, sodOverride: undefined, workflowMode: undefined, executionMode: undefined } }
  }
  const review = status === 'review_in_progress'
  const qa = status === 'qa_in_progress' || status === 'done' || status === 'qa_failed'
  if (!review && !qa) return
  for (const id of ids.slice(1)) {
    const violation = violatesStageSeparationOfDuties(metadata, status, id)
    if (violation) throw new Error(`Replacement lineage separation of duties: ${id} conflicts with ${status} (${violation}). Distinct reviewer/QA participation is required.`)
  }
  if (ids.length === 1) return // Existing stage guards retain same-ID rules; history protects rotations.
  // ids[0] is the acting agent: its own events, such as the QA finding it filed before recording
  // its result, are the same-ID guards' business, not a predecessor's participation (task e5d57726).
  const lineage = ids.slice(1)
  for (const row of events) {
    if (!lineage.includes(row.actor)) continue
    const implementation = row.to === 'in_progress' && ['ready', 'changes_required', 'qa_failed'].includes(row.from || '') || row.from === 'in_progress' && row.to === 'ready_for_review'
    const reviewed = row.event === 'review_finding_opened' || row.to === 'review_in_progress' || row.from === 'review_in_progress' && ['ready_for_qa', 'changes_required'].includes(row.to || '')
    if (implementation || qa && reviewed) throw new Error(`Replacement lineage separation of duties: predecessor ${row.actor} authored or reviewed this task. Distinct reviewer/QA participation is required.`)
  }
}

export function assertReplacementStageIndependence(adapter: StorageAdapter, workspaceId: string, actorId: string, taskId: string, metadata: Record<string, unknown> | undefined, status: TaskStatus): void {
  const ids = readReplacementParticipantIds(adapter, workspaceId, actorId)
  const events = adapter.requireSqlite().prepare(`SELECT actor_agent_id AS actor, event_type AS event,
    json_extract(payload_json, '$.status.from') AS "from", json_extract(payload_json, '$.status.to') AS "to"
    FROM task_events WHERE task_id = ? AND actor_agent_id IS NOT NULL`).all(taskId) as ActorEvent[]
  assertIndependent(ids, metadata, status, events)
}

export async function assertReplacementStageIndependenceAsync(adapter: StorageAdapter, workspaceId: string, actorId: string, taskId: string, metadata: Record<string, unknown> | undefined, status: TaskStatus): Promise<void> {
  if (adapter.engine === 'sqlite') return assertReplacementStageIndependence(adapter, workspaceId, actorId, taskId, metadata, status)
  const ids = await readReplacementParticipantIdsAsync(adapter, workspaceId, actorId)
  const events = (await adapter.requirePostgres().query(`SELECT actor_agent_id AS actor, event_type AS event,
    payload_json::jsonb -> 'status' ->> 'from' AS "from", payload_json::jsonb -> 'status' ->> 'to' AS "to"
    FROM task_events WHERE task_id = $1 AND actor_agent_id IS NOT NULL`, [taskId])).rows as ActorEvent[]
  assertIndependent(ids, metadata, status, events)
}

/** Serialize recovery writes per workspace; the pointer is append-only, never caller metadata. */
export function recordReplacement(adapter: StorageAdapter, workspaceId: string, predecessor: string, successor: string): void {
  const db = adapter.requireSqlite()
  db.transaction(() => {
    const current = db.prepare('SELECT recovery_successor_id AS successor FROM agent_instances WHERE id = ? AND workspace_id = ?').get(predecessor, workspaceId) as Row | undefined
    if (!current) throw new Error('Invalid replacement lineage: predecessor is missing')
    if (current.successor === successor) return
    if (current?.successor) throw new Error('Invalid replacement lineage: predecessor already has a successor')
    const agents = db.prepare(agentsSql + '?').all(workspaceId) as Row[]
    const ids = participantIds(successor, agents, agents.filter((row) => row.successor).map((row) => ({ predecessor: row.id, successor: row.successor! })))
    if (ids.includes(predecessor)) throw new Error('Invalid replacement lineage: rotation would create a cycle')
    db.prepare('UPDATE agent_instances SET recovery_successor_id = ? WHERE id = ? AND workspace_id = ?').run(successor, predecessor, workspaceId)
  })()
}

export async function recordReplacementAsync(adapter: StorageAdapter, workspaceId: string, predecessor: string, successor: string): Promise<void> {
  if (adapter.engine === 'sqlite') return recordReplacement(adapter, workspaceId, predecessor, successor)
  const client = await adapter.requirePostgres().connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId])
    const agents = (await client.query(agentsSql + '$1', [workspaceId])).rows as Row[]
    const current = agents.find((agent) => agent.id === predecessor)
    if (!current) throw new Error('Invalid replacement lineage: predecessor is missing')
    if (current.successor !== successor) {
      if (current?.successor) throw new Error('Invalid replacement lineage: predecessor already has a successor')
      const ids = participantIds(successor, agents, agents.filter((row) => row.successor).map((row) => ({ predecessor: row.id, successor: row.successor! })))
      if (ids.includes(predecessor)) throw new Error('Invalid replacement lineage: rotation would create a cycle')
      await client.query('UPDATE agent_instances SET recovery_successor_id = $1 WHERE id = $2 AND workspace_id = $3', [successor, predecessor, workspaceId])
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}
