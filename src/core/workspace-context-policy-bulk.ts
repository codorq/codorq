import { createHash } from 'node:crypto'
import * as policy from './context-policy.js'
import type { WorkspacesDeps, WorkspaceRecord } from './workspaces.js'

export interface BulkContextRow {
  id: string
  title: string
  status: WorkspaceRecord['status']
  metadataJson: string | null
}

export interface BulkContextPolicyDeps {
  namespace: string
  readRows(): Promise<BulkContextRow[]>
  compareAndSwap(row: BulkContextRow, metadataJson: string): Promise<number>
  invalidate(row: BulkContextRow): void
  publish(row: BulkContextRow): void
  log(row: BulkContextRow): void
}

export class BulkContextPolicyRequestError extends Error {
  constructor(message: string, readonly status: 400 | 409) { super(message) }
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key)

function metadataFromRaw(raw: string | null): Record<string, unknown> {
  if (raw === null) return {}
  let value: unknown
  try { value = JSON.parse(raw) }
  catch { throw new Error('metadata_json is not valid JSON; bulk apply will not repair it.') }
  if (!object(value)) throw new Error('metadata_json must be an object; JSON null, arrays and scalars cannot be repaired by bulk apply.')
  return value
}

function modes(metadata: Record<string, unknown>) {
  const resolved = policy.resolveContextPolicy(metadata)
  return Object.fromEntries(policy.CONTEXT_POLICY_FAMILIES.map(family =>
    [family, policy.resolveFamilyContextPolicy(resolved, family).mode]
  )) as Record<policy.ContextPolicyFamily, policy.ContextLifecycleMode>
}

/** Preserve raw values and sparse settings; validation's normalized output is never persisted. */
export function patchBulkContextMode(raw: string | null, mode: policy.ContextLifecycleMode): string {
  const metadata = metadataFromRaw(raw)
  const current = own(metadata, 'contextPolicy') ? metadata.contextPolicy : {}
  if (!object(current)) throw new Error('contextPolicy must be an object.')
  const next: Record<string, unknown> = { ...current, mode }
  if (own(current, 'families')) {
    if (!object(current.families)) throw new Error('contextPolicy.families must be an object.')
    const families = { ...current.families }
    for (const family of policy.CONTEXT_POLICY_FAMILIES) {
      if (!own(families, family)) continue
      const override = families[family]
      if (!object(override)) throw new Error(`contextPolicy.families.${family} must be an object.`)
      if (own(override, 'mode')) families[family] = { ...override, mode }
    }
    next.families = families
  }
  const candidate = { ...metadata, contextPolicy: next }
  // Validate recognized raw fields without throwing away unknown metadata/future keys.
  const recognized = Object.fromEntries(policy.CONTEXT_POLICY_KEYS.filter(key => own(next, key)).map(key => [key, next[key]]))
  if (object(next.families)) {
    recognized.families = Object.fromEntries(policy.CONTEXT_POLICY_FAMILIES.filter(family => own(next.families as object, family)).map(family => {
      const override = (next.families as Record<string, Record<string, unknown>>)[family]
      return [family, Object.fromEntries(policy.CONTEXT_POLICY_KEYS.filter(key => own(override, key)).map(key => [key, override[key]]))]
    }))
  }
  const validation = policy.validateContextPolicyInput(recognized, policy.resolveContextPolicy(metadata))
  if (!validation.ok) throw new Error(Object.values(validation.errors).join(' '))
  if (Object.values(modes(candidate)).some(value => value !== mode)) throw new Error('An effective family mode does not match the requested mode.')
  // Avoid a write solely to reformat an already equal raw object.
  return raw !== null && JSON.stringify(metadata) === JSON.stringify(candidate) ? raw : JSON.stringify(candidate)
}

function revision(namespace: string, rows: BulkContextRow[]): string {
  return createHash('sha256').update(JSON.stringify([namespace, rows.map(row => [row.id, row.status, row.metadataJson])])).digest('hex')
}

export async function getBulkContextPolicy(deps: BulkContextPolicyDeps) {
  const rows = await deps.readRows()
  const targets = rows.map(row => {
    try { return { id: row.id, status: row.status, effective: modes(metadataFromRaw(row.metadataJson)), error: null } }
    catch (error) { return { id: row.id, status: row.status, effective: null, error: String(error) } }
  })
  const values = new Set(targets.flatMap(row => row.effective ? Object.values(row.effective) : []))
  return {
    namespace: deps.namespace, revision: revision(deps.namespace, rows), count: rows.length,
    inactiveCount: rows.filter(row => row.status !== 'active').length,
    uniformMode: !targets.some(row => row.error) && values.size === 1 ? [...values][0] : null,
    mixed: values.size > 1, targets
  }
}

export type BulkContextOutcome = 'applied' | 'unchanged' | 'failed' | 'unknown' | 'not_attempted'
export interface BulkContextResultRow {
  id: string
  outcome: BulkContextOutcome
  writeState: 'not_written' | 'committed' | 'unknown'
  stage?: string
  error?: string
  effective?: Record<policy.ContextPolicyFamily, policy.ContextLifecycleMode>
}

export async function applyBulkContextPolicy(deps: BulkContextPolicyDeps, input: unknown) {
  if (!object(input) || Object.keys(input).some(key => key !== 'mode' && key !== 'expectedRevision') ||
      !(policy.CONTEXT_LIFECYCLE_MODES as readonly unknown[]).includes(input.mode) ||
      typeof input.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedRevision)) {
    throw new BulkContextPolicyRequestError('Expected only mode and an aggregate expectedRevision.', 400)
  }
  const mode = input.mode as policy.ContextLifecycleMode
  const rows = await deps.readRows()
  if (revision(deps.namespace, rows) !== input.expectedRevision) {
    throw new BulkContextPolicyRequestError('Workspace membership or metadata changed. Refresh the summary before another Apply.', 409)
  }
  const results: BulkContextResultRow[] = rows.map(row => ({ id: row.id, outcome: 'not_attempted', writeState: 'not_written' }))
  const prepared = rows.map((row, index) => {
    try { return patchBulkContextMode(row.metadataJson, mode) }
    catch (error) { Object.assign(results[index], { outcome: 'failed', stage: 'preflight', error: String(error) }); return null }
  })
  if (prepared.some(value => value === null)) return { namespace: deps.namespace, outcome: 'preflight_failed' as const, count: rows.length, results }

  for (const [index, row] of rows.entries()) {
    const result = results[index]
    const nextRaw = prepared[index]!
    let stage = 'compare_and_swap'
    try {
      if (nextRaw !== row.metadataJson) {
        // A thrown DB call cannot prove whether a commit happened.
        result.writeState = 'unknown'
        const affected = await deps.compareAndSwap(row, nextRaw)
        if (affected === 0) {
          result.writeState = 'not_written'
          throw new Error('Workspace changed or disappeared; no row was updated.')
        }
        if (affected !== 1) throw new Error('Database did not acknowledge exactly one affected row.')
        result.writeState = 'committed'
        stage = 'cache_invalidation'
        deps.invalidate(row)
        stage = 'workspace_updated_event'
        deps.publish(row)
        stage = 'workspace_write_log'
        deps.log(row)
      }
      stage = 'readback'
      const actual = (await deps.readRows()).find(value => value.id === row.id)
      if (!actual || actual.metadataJson !== nextRaw) throw new Error('Exact metadata readback changed or is unavailable.')
      result.effective = modes(metadataFromRaw(actual.metadataJson))
      if (Object.values(result.effective).some(value => value !== mode)) throw new Error('Effective mode readback differs from the requested mode.')
      result.outcome = result.writeState === 'committed' ? 'applied' : 'unchanged'
    } catch (error) {
      result.outcome = result.writeState === 'not_written' && stage === 'compare_and_swap' ? 'failed' : 'unknown'
      result.stage = stage
      result.error = String(error)
      return { namespace: deps.namespace, outcome: 'partial' as const, count: rows.length, results }
    }
  }
  // No claim of all-success if a target was added/removed, or a verified row changed later.
  try {
    const finalRows = await deps.readRows()
    if (JSON.stringify(finalRows.map(row => [row.id, row.status, row.metadataJson])) !==
        JSON.stringify(rows.map((row, index) => [row.id, row.status, prepared[index]]))) {
      return { namespace: deps.namespace, outcome: 'partial' as const, count: rows.length, results, error: 'Target membership or metadata changed during apply. Refresh to reconcile.' }
    }
  } catch (error) {
    return { namespace: deps.namespace, outcome: 'partial' as const, count: rows.length, results, error: `Final verification failed: ${String(error)}` }
  }
  return { namespace: deps.namespace, outcome: 'complete' as const, count: rows.length, results }
}

/** Autocommit UPDATE only: no upsert, transaction wrapper, path rewrite or lifecycle operation. */
export function bulkContextPolicyDeps(deps: WorkspacesDeps): BulkContextPolicyDeps {
  const { adapter, namespace } = deps
  return {
    namespace,
    async readRows() {
      const sql = 'SELECT id, title, status, metadata_json AS "metadataJson" FROM workspaces WHERE namespace = '
      if (adapter.engine === 'sqlite') return adapter.requireSqlite().prepare(sql + '? ORDER BY id').all(namespace) as BulkContextRow[]
      return (await adapter.requirePostgres().query<BulkContextRow>(sql + '$1 ORDER BY id', [namespace])).rows
    },
    async compareAndSwap(row, nextRaw) {
      const now = new Date().toISOString()
      if (adapter.engine === 'sqlite') {
        const predicate = row.metadataJson === null ? 'metadata_json IS NULL' : 'metadata_json = ?'
        const params = [nextRaw, now, row.id, namespace, ...(row.metadataJson === null ? [] : [row.metadataJson])]
        return adapter.requireSqlite().prepare(`UPDATE workspaces SET metadata_json = ?, updated_at = ? WHERE id = ? AND namespace = ? AND ${predicate}`).run(...params).changes
      }
      const result = await adapter.requirePostgres().query(
        'UPDATE workspaces SET metadata_json = $1, updated_at = $2 WHERE id = $3 AND namespace = $4 AND metadata_json IS NOT DISTINCT FROM $5::text',
        [nextRaw, now, row.id, namespace, row.metadataJson]
      )
      // pg rowCount may be null; that is not a successful acknowledgement.
      return result.rowCount ?? -1
    },
    invalidate: row => deps.invalidateCaches(row.id),
    publish: row => deps.publishLiveEvent('workspace.updated', row.id, { workspaceId: row.id, title: row.title, status: row.status }),
    log: row => deps.logEvent({ action: 'write', entity: 'workspace', entityId: row.id, metadata: { contextPolicyBulkMode: true } })
  }
}
