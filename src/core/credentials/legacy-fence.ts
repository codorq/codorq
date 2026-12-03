import { PostgresCredentialStore, PostgresCredentialTransaction } from './postgres-store.js'

export class CoreCredentialRequiredError extends Error {
  readonly code = 'core_credential_required'
  constructor() { super('core_credential_required: Use the enrolled private host adapter; do not register a replacement identity.') }
}

export async function assertLegacyIdentityActors(installationId: string, tx: PostgresCredentialTransaction, actorIds: string[]): Promise<void> {
  const actors = [...new Set(actorIds)].sort()
  if (actors.some(id => !id || typeof id !== 'string') || actors.length > 16) throw new CoreCredentialRequiredError()
  for (const id of actors) {
    const actor = await tx.getActor(id)
    if (actor && (actor.installationId !== installationId || actor.agentId !== id || actor.mode !== 'legacy-pane')) throw new CoreCredentialRequiredError()
  }
}

// A mode/generation fence, NOT legacy caller authentication. Existing process,
// proof, workspace, actor and workflow checks remain required. Callers must split
// native evidence preparation from their DB-only identity mutation before using
// this port. Never wrap an SDK handler or wait for IPC while holding this lock.
export class LegacyIdentityFence {
  constructor(private readonly store: PostgresCredentialStore) {}

  async transaction<T>(
    resolveActors: (tx: PostgresCredentialTransaction) => Promise<string[]>,
    mutate: (tx: PostgresCredentialTransaction) => Promise<T>
  ): Promise<T> {
    return this.store.transaction(async tx => {
      // The shared installation row also fences the absent-row case against
      // private cutover inserting a new registry actor. No preflight-only race.
      await assertLegacyIdentityActors(this.store.installationId, tx, await resolveActors(tx))
      return mutate(tx)
    }, 'request')
  }
}
