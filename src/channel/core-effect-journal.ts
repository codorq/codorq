import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { assertPrivateDirectory } from '../core/credentials/private-files.js'
import { canonicalHash, canonicalJson } from '../core/credentials/canonical-json.js'
import type { CoreChannelIntent, CoreJournalAck } from '../core/credentials/outbox.js'
import { assertOutsidePostgresTransaction } from '../db/postgres-transaction-context.js'

// A per-effect immutable file is the logical journal record. Atomic create-only
// linking prevents duplicate persistence after a crash/lost ACK/concurrent retry.
// Temporary files from interrupted writes are retained; no broad cleanup occurs.
export class CoreEffectJournal {
  constructor(private readonly directory: string, private readonly load: (effectId: string) => Promise<{ intent: CoreChannelIntent; contentHash: string } | null>) {}

  async persist(effectId: string): Promise<CoreJournalAck> {
    assertOutsidePostgresTransaction()
    if (!/^[0-9a-f-]{36}$/.test(effectId)) throw new Error('core_effect_unknown')
    const approved = await this.load(effectId)
    if (!approved || approved.intent.effectId !== effectId || canonicalHash(approved.intent) !== approved.contentHash) throw new Error('core_effect_unknown')
    assertPrivateDirectory(this.directory)
    const path = join(this.directory, `${canonicalHash({ installationId: approved.intent.installationId, effectId })}.json`)
    const temporary = join(this.directory, `.effect-${effectId}-${randomUUID()}`)
    const envelope = { intent: approved.intent, contentHash: approved.contentHash }
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, canonicalJson(envelope) + '\n')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    try { linkSync(temporary, path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    // Delete only this exact successful attempt's temporary link. Failed attempts
    // remain evidence. Existing journal entries are never overwritten/deleted.
    unlinkSync(temporary)
    const directoryFd = openSync(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
    const verifyFd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = fstatSync(verifyFd)
      if (!process.getuid || !stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink > 2 || stat.size > 300_000) throw new Error('core_effect_journal_unsafe')
      const saved = JSON.parse(readFileSync(verifyFd, 'utf8'))
      if (saved.contentHash !== approved.contentHash || canonicalHash(saved.intent) !== approved.contentHash) throw new Error('core_effect_journal_conflict')
    } finally { closeSync(verifyFd) }
    return { effectId, contentHash: approved.contentHash, persisted: true, delivered: false }
  }
}
