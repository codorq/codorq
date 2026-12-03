import type { Command } from 'commander'
import { closeSync, fstatSync, fsyncSync, writeSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { credentialDigest } from '../core/credentials/authority.js'
import { assertCoreCredentialActivationReady } from '../core/credentials/activation.js'
import { readPrivateIssuerDescriptor, type PrivateOperatorConfig } from '../core/credentials/private-issuer.js'
import type { CoreJournalAck } from '../core/credentials/outbox.js'
import { assertOutsidePostgresTransaction } from '../db/postgres-transaction-context.js'
import { privateRegistryConnectionSchema } from '../core/credentials/private-registry-config.js'

// Complete explicit route comes from trusted out-of-band private startup, never
// ambient PG* defaults or the model's effect-ID channel. URL overrides and
// arbitrary libpq options are deliberately not part of this worker contract.
const startup = z.object({ operation: z.literal('consume-effect'), installationId: z.string().min(1).max(200), capability: z.string().regex(/^[A-Za-z0-9_-]{43}$/), postgres: privateRegistryConnectionSchema }).strict()
export type PrivateCoreEffectStartup = z.infer<typeof startup>
const effect = z.object({ effectId: z.string().uuid() }).strict()
const receipt = z.object({ effectId: z.string().uuid(), contentHash: z.string().regex(/^[a-f0-9]{64}$/), persisted: z.literal(true), delivered: z.literal(false) }).strict()
export class PrivateCoreEffectUnverifiedError extends Error {
  constructor() { super('core_effect_delivery_unverified') }
}

export function authenticatePrivateCoreEffectConsumer(raw: unknown, config: Pick<PrivateOperatorConfig, 'installationId' | 'capabilityHash'>): PrivateCoreEffectStartup {
  const parsed = startup.safeParse(raw)
  if (!parsed.success || parsed.data.installationId !== config.installationId || !/^[a-f0-9]{64}$/.test(config.capabilityHash) ||
    !timingSafeEqual(Buffer.from(credentialDigest(parsed.data.capability), 'hex'), Buffer.from(config.capabilityHash, 'hex'))) throw new PrivateCoreEffectUnverifiedError()
  return parsed.data
}

function descriptor(fd: number): void {
  if (!Number.isInteger(fd) || fd < 3 || fd > 1024) throw new PrivateCoreEffectUnverifiedError()
}

function assertReceiptDescriptor(fd: number): void {
  descriptor(fd)
  const stat = fstatSync(fd)
  if (!process.getuid || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 ||
    !(stat.isFile() || stat.isFIFO()) || stat.isFile() && stat.size !== 0) throw new PrivateCoreEffectUnverifiedError()
}

// One authenticated host child handles one effect. Authority startup and public
// effect ID use separate private descriptors; no payload/actor/scope is accepted
// over IPC. Receipt has its own descriptor, never stdout or a model tool reply.
// The future trusted supervisor creates/passes/closes these exact owned FDs.
export async function consumePrivateCoreEffectDescriptors(input: {
  requestFd: number; effectFd: number; receiptFd: number
  config: PrivateOperatorConfig
  open(startup: Readonly<PrivateCoreEffectStartup>): Promise<{ consume(effectId: string): Promise<CoreJournalAck>; close(): Promise<void> }>
}): Promise<void> {
  assertOutsidePostgresTransaction()
  const fds = [input.requestFd, input.effectFd, input.receiptFd]
  for (const fd of fds) descriptor(fd)
  if (new Set(fds).size !== fds.length) throw new PrivateCoreEffectUnverifiedError()
  try {
    // No backend connection, journal access or output-FD write before capability
    // authentication. Existing descriptor reader bounds and owner checks apply.
    const authorization = authenticatePrivateCoreEffectConsumer(readPrivateIssuerDescriptor(input.requestFd), input.config)
    const request = effect.parse(readPrivateIssuerDescriptor(input.effectFd))
    assertReceiptDescriptor(input.receiptFd)
    const backend = await input.open(authorization)
    let ack: z.infer<typeof receipt>
    try {
      ack = receipt.parse(await backend.consume(request.effectId))
      if (ack.effectId !== request.effectId) throw new PrivateCoreEffectUnverifiedError()
    } finally { await backend.close() }
    const bytes = Buffer.from(JSON.stringify(ack) + '\n')
    let offset = 0
    while (offset < bytes.length) {
      const count = writeSync(input.receiptFd, bytes, offset, bytes.length - offset)
      if (!count) throw new PrivateCoreEffectUnverifiedError()
      offset += count
    }
    if (fstatSync(input.receiptFd).isFile()) fsyncSync(input.receiptFd)
  } catch { throw new PrivateCoreEffectUnverifiedError() }
  finally {
    for (const fd of fds) { try { closeSync(fd) } catch { /* Only the exact passed FDs; no path cleanup. */ } }
  }
}

export function registerPrivateCoreEffectCommand(program: Command, dependencies: {
  load(): { config: PrivateOperatorConfig; open(startup: Readonly<PrivateCoreEffectStartup>): Promise<{ consume(effectId: string): Promise<CoreJournalAck>; close(): Promise<void> }> }
}): void {
  program.command('core-effect-consume')
    .description('Private inherited-descriptor effect consumer (disabled until the complete boundary is reviewed).')
    .requiredOption('--request-fd <number>', 'Inherited private host authorization descriptor')
    .requiredOption('--effect-fd <number>', 'Inherited private descriptor containing only effectId')
    .requiredOption('--receipt-fd <number>', 'Inherited private empty receipt descriptor; no stdout payload')
    .action(async (options: { requestFd: string; effectFd: string; receiptFd: string }) => {
      // Gate before config, descriptor access, connection or file persistence.
      assertCoreCredentialActivationReady()
      const backend = dependencies.load()
      await consumePrivateCoreEffectDescriptors({ ...backend, requestFd: Number(options.requestFd), effectFd: Number(options.effectFd), receiptFd: Number(options.receiptFd) })
    })
}
