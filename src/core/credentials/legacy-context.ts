import { AsyncLocalStorage } from 'node:async_hooks'
import { lstatSync } from 'node:fs'
import { isAbsolute, relative, sep, join } from 'node:path'
import type { StorageAdapter } from '../../db/adapter.js'
import { readPrivateCredential } from './private-files.js'
import { PostgresCredentialStore, type PostgresCredentialTransaction } from './postgres-store.js'
import { assertLegacyIdentityActors, CoreCredentialRequiredError, LegacyIdentityFence } from './legacy-fence.js'
import { CoreOutputUncertainError } from './disclosure.js'

export interface LegacyIdentityPolicy {
  installationId: string
  generation: number
  readHostGeneration(): number
}
interface RequestContext { policy: LegacyIdentityPolicy; active: boolean }
const requests = new AsyncLocalStorage<RequestContext>()
const writes = new AsyncLocalStorage<{ policy: LegacyIdentityPolicy; tx: PostgresCredentialTransaction; active: boolean; afterCommit: (() => Promise<void> | void)[] }>()

// Legacy callbacks may repaint a pane, notify a channel or start a new recovery
// pass. Queue them on the OUTERMOST identity transaction, including when a
// semantic helper borrows a savepoint. Failed/uncertain COMMIT runs none.
export async function afterLegacyIdentityCommit(observe: () => Promise<void> | void): Promise<void> {
  const frame = writes.getStore()
  if (frame) {
    if (!frame.active) throw new CoreCredentialRequiredError()
    frame.afterCommit.push(observe); return
  }
  await observe()
}

export function currentLegacyIdentityPolicy(): LegacyIdentityPolicy | undefined {
  const request = requests.getStore()
  if (request && !request.active) throw new CoreCredentialRequiredError()
  return request?.policy
}

// A missing marker is the unchanged legacy default. An installed but incomplete,
// unsafe or required-auth marker never silently becomes an unguarded legacy lane.
export function readLegacyIdentityPolicy(dataDir: string): LegacyIdentityPolicy | null {
  const markerFile = join(dataDir, 'core-auth', 'reader.json')
  try { lstatSync(markerFile) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new CoreCredentialRequiredError()
  }
  let marker: any
  try { marker = readPrivateCredential(markerFile) } catch { throw new CoreCredentialRequiredError() }
  if (marker?.format !== 1 || marker.minimumReader !== 1 || marker.requireCredentials !== false || typeof marker.installationId !== 'string' || !marker.installationId || typeof marker.hostFenceFile !== 'string' || !isAbsolute(marker.hostFenceFile)) throw new CoreCredentialRequiredError()
  const outside = relative(dataDir, marker.hostFenceFile)
  if (outside !== '..' && !outside.startsWith(`..${sep}`) && !isAbsolute(outside)) throw new CoreCredentialRequiredError()
  const readHostGeneration = () => {
    try {
      const host = readPrivateCredential(marker.hostFenceFile) as Record<string, unknown>
      if (!host || host.format !== 1 || host.minimumReader !== undefined && host.minimumReader !== 1 || host.installationId !== marker.installationId || host.status !== 'active' || host.requireCredentials === true || !Number.isSafeInteger(host.generation) || Number(host.generation) < 1) throw new CoreCredentialRequiredError()
      return Number(host.generation)
    } catch { throw new CoreCredentialRequiredError() }
  }
  return { installationId: marker.installationId, generation: readHostGeneration(), readHostGeneration }
}

export async function withLegacyIdentityPolicy<T>(policy: LegacyIdentityPolicy | null, operation: () => Promise<T>): Promise<T> {
  const existing = requests.getStore()
  if (existing && (!existing.active || !policy || existing.policy.installationId !== policy.installationId || existing.policy.generation !== policy.generation)) throw new CoreCredentialRequiredError()
  if (!policy || existing) return operation()
  const context: RequestContext = { policy, active: true }
  return requests.run(context, async () => {
    try { return await operation() } finally { context.active = false }
  })
}

// Direct legacy CLI/service paths must apply the same policy as configured MCP.
// Reuse an existing request context rather than replacing its generation.
export function withLegacyIdentityPolicyFromDataDir<T>(dataDir: string | undefined, operation: () => Promise<T>): Promise<T> {
  const existing = requests.getStore()
  if (existing) {
    if (!existing.active) throw new CoreCredentialRequiredError()
    return operation()
  }
  return dataDir ? withLegacyIdentityPolicy(readLegacyIdentityPolicy(dataDir), operation) : operation()
}

// Only the DB mutation goes here; native proof preparation and IPC/SDK delivery
// stay outside. Nested semantic writes retain the exact same connection/fence.
export async function withLegacyIdentityWrite<T>(
  adapter: StorageAdapter,
  resolveActors: (tx: PostgresCredentialTransaction) => Promise<string[]>,
  mutate: () => Promise<T>
): Promise<T> {
  const request = requests.getStore()
  if (!request) return mutate()
  if (!request.active || adapter.engine !== 'postgres') throw new CoreCredentialRequiredError()
  const { policy } = request
  const nested = writes.getStore()
  if (nested) {
    if (!nested.active || nested.policy !== policy) throw new CoreCredentialRequiredError()
    await assertLegacyIdentityActors(policy.installationId, nested.tx, await resolveActors(nested.tx))
    return mutate()
  }
  const store = new PostgresCredentialStore(adapter.requirePostgres(), policy.installationId, policy.generation, policy.readHostGeneration)
  const afterCommit: (() => Promise<void> | void)[] = []
  const result = await new LegacyIdentityFence(store).transaction(resolveActors, tx => {
    const frame = { policy, tx, active: true, afterCommit }
    return writes.run(frame, async () => {
      try { return await mutate() } finally { frame.active = false }
    })
  })
  for (const observe of afterCommit) await observe()
  return result
}

// Every identity whose session/transport rows a legacy effect can affect. The
// installation fence is already held, including for absent actors. This read
// never takes session row locks before the registry locks. An empty result is
// returned as is: only the caller knows whether "no actor" is a positive fact.
export async function legacyBindingActors(
  tx: PostgresCredentialTransaction,
  input: { runtimeSessionIds: string[]; transportId?: string }
): Promise<string[]> {
  const result = await tx.query<{ agentId: string }>(`
    SELECT agent_id AS "agentId" FROM sessions
      WHERE (id = ANY($1::text[]) OR mcp_transport_session_id = $2) AND agent_id IS NOT NULL
    UNION SELECT id AS "agentId" FROM agent_instances WHERE session_id = ANY($1::text[])
  `, [input.runtimeSessionIds, input.transportId ?? null])
  return result.rows.map(row => row.agentId)
}

export function withLegacySessionWrite<T>(
  adapter: StorageAdapter,
  sessionIds: string[],
  mutate: () => Promise<T>,
  transportId?: string
): Promise<T> {
  return withLegacyIdentityWrite(adapter, async tx => {
    const actors = await legacyBindingActors(tx, { runtimeSessionIds: sessionIds, transportId })
    if (!actors.length) throw new CoreCredentialRequiredError()
    return actors
  }, mutate)
}

// Host-only output seam for a transport whose send() synchronously enqueues the
// bytes and then returns a drain promise (the SDK stdio transport). Never pass a
// sender that awaits preparation before enqueueing. The SQL fence orders the
// enqueue against cutover; the drain wait runs after COMMIT/release. SDK output
// may inherit a closed handler context, so the host starts its own fresh check.
export async function enqueueLegacyHostOutput(
  adapter: StorageAdapter,
  policy: LegacyIdentityPolicy | null,
  resolveActors: (tx: PostgresCredentialTransaction) => Promise<string[]>,
  enqueue: () => Promise<void>
): Promise<void> {
  let enqueueAttempted = false
  let packet: { completion: Promise<void> }
  try {
    packet = await writes.exit(() => requests.exit(() => withLegacyIdentityPolicy(policy, () => withLegacyIdentityWrite(adapter, resolveActors, async () => {
      // Actor resolution awaits SQL; the external host fence may have changed
      // during that wait. No await may separate this read from the enqueue.
      if (policy && policy.readHostGeneration() !== policy.generation) throw new CoreCredentialRequiredError()
      enqueueAttempted = true
      const completion = enqueue()
      void completion.catch(() => undefined)
      return { completion }
    }))))
  } catch {
    if (enqueueAttempted) throw new CoreOutputUncertainError('fence_or_commit_unverified')
    throw new CoreCredentialRequiredError()
  }
  try { await packet.completion } catch { throw new CoreOutputUncertainError('transport_completion_unverified') }
}
