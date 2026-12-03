import { CoreEffectJournal } from './core-effect-journal.js'
import { readCommittedCoreChannelIntent, type CommittedCoreChannelRow } from '../core/credentials/channel-store.js'
import { PostgresCredentialStore } from '../core/credentials/postgres-store.js'
import type { CoreJournalAck } from '../core/credentials/outbox.js'
import { assertTrustedCoreEffectHost } from '../core/credentials/effect-sweep.js'

const SELECT_INTENT = 'SELECT id, installation_id, workspace_id, namespace, actor_id, actor_generation, credential_id, payload, content_hash FROM core_auth_outbox WHERE installation_id = $1 AND id = $2'

// Trusted host-only consumer. Its caller supplies only effectID;
// payload/author/scope are reloaded from committed authorized intent. This class
// never treats the public legacy channel socket as an issuer or private journal.
export class CoreEffectConsumer {
  private readonly journal: CoreEffectJournal
  constructor(private readonly store: PostgresCredentialStore, journalDirectory: string) {
    assertTrustedCoreEffectHost(() => {})
    if (!store.hostFenceConfigured) throw new Error('core_effect_delivery_unverified')
    this.journal = new CoreEffectJournal(journalDirectory, effectId => store.transaction(async tx => {
      const row = (await tx.query<CommittedCoreChannelRow>(SELECT_INTENT, [store.installationId, effectId])).rows[0]
      return readCommittedCoreChannelIntent(row, store.installationId)
    }, 'request'))
  }

  async consume(effectId: string): Promise<CoreJournalAck> {
    assertTrustedCoreEffectHost(() => {})
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(effectId)) throw new Error('core_effect_delivery_unverified')
    try {
      const persisted = await this.journal.persist(effectId)
      // Journal I/O has completed and holds no SQL lease. Canonical channel
      // publication is a new short transaction, rechecking the immutable intent.
      await this.store.transaction(async tx => {
        const installationId = this.store.installationId
        const row = (await tx.query<CommittedCoreChannelRow>(SELECT_INTENT + ' FOR SHARE', [installationId, effectId])).rows[0]
        const { intent, contentHash } = readCommittedCoreChannelIntent(row, installationId)
        if (contentHash !== persisted.contentHash) throw new Error()
        await tx.query(`INSERT INTO core_auth_channel_messages
          (effect_id, installation_id, workspace_id, namespace, actor_id, topic, intent_queued_at, payload, content_hash)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) ON CONFLICT (effect_id) DO NOTHING`,
        [effectId, installationId, intent.workspaceId, intent.namespace, intent.actorId, intent.topic, intent.queuedAt, JSON.stringify(intent), contentHash])
        const saved = (await tx.query<{ payload: unknown; content_hash: string; workspace_id: string; namespace: string; actor_id: string; topic: string }>(
          'SELECT payload, content_hash, workspace_id, namespace, actor_id, topic FROM core_auth_channel_messages WHERE installation_id = $1 AND effect_id = $2', [installationId, effectId])).rows[0]
        const verified = readCommittedCoreChannelIntent(saved ? { ...row!, ...saved } : undefined, installationId)
        if (verified.contentHash !== contentHash || saved?.topic !== intent.topic) throw new Error()
      }, 'request')
      // Persisted canonical visibility is not a recipient/native delivery ACK.
      return { ...persisted, delivered: false }
    } catch { throw new Error('core_effect_delivery_unverified') }
  }
}
