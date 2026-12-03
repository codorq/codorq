import type { Command } from 'commander'
import { closeSync } from 'node:fs'
import { assertCoreCredentialActivationReady } from './activation.js'
import { authenticatePrivateIssuerRequest, readPrivateIssuerDescriptor, PrivateClaimRecoveryUnverifiedError, PrivateIssuerDeliveryError, type PrivateCredentialIssuer, type PrivateOperatorConfig, type PrivateIssuerRequest } from './private-issuer.js'
import { CoreAuthError } from './types.js'
import { assertOutsidePostgresTransaction } from '../../db/postgres-transaction-context.js'

interface PrivateIssuerCommandDependencies {
  load(): { config: PrivateOperatorConfig; open(authorization: Readonly<PrivateIssuerRequest>): Promise<{ issuer: PrivateCredentialIssuer; close(): Promise<void> }> }
  print(receipt: string): void
}

export class PrivateIssuerCommandUnverifiedError extends Error {
  constructor() { super('private_issuer_operation_unverified') }
}

export async function executePrivateIssuerDescriptor(fd: number, dependencies: ReturnType<PrivateIssuerCommandDependencies['load']> & { print(receipt: string): void }): Promise<void> {
  assertOutsidePostgresTransaction()
  try {
    let raw: unknown
    try { raw = readPrivateIssuerDescriptor(fd) } finally {
      if (Number.isInteger(fd) && fd >= 3 && fd <= 1024) {
        try { closeSync(fd) } catch { /* Do not mask authentication refusal. */ }
      }
    }
    const authorization = authenticatePrivateIssuerRequest(raw, dependencies.config)
    const backend = await dependencies.open(authorization)
    let receipt
    try { receipt = await backend.issuer.execute(raw) } finally { await backend.close() }
    // A public operation receipt cannot precede owned backend closure. A
    // confirmed registry commit is still not permission to leak raw diagnostics.
    dependencies.print(JSON.stringify(receipt))
  } catch (error) {
    if (error instanceof CoreAuthError || error instanceof PrivateIssuerDeliveryError || error instanceof PrivateClaimRecoveryUnverifiedError) throw error
    throw new PrivateIssuerCommandUnverifiedError()
  }
}

export function registerPrivateIssuerCommand(program: Command, dependencies: PrivateIssuerCommandDependencies): void {
  program.command('core-credential')
    .description('Private credential issuer/revoke/claim-recovery entrypoint (disabled until the complete boundary is reviewed). Secrets enter only through an inherited private descriptor.')
    .requiredOption('--request-fd <number>', 'Inherited owner-private request descriptor; never put a credential in argv')
    .action(async (options: { requestFd: string }) => {
      // Refuse before config/DB/descriptor access in every dark source candidate.
      assertCoreCredentialActivationReady()
      await executePrivateIssuerDescriptor(Number(options.requestFd), { ...dependencies.load(), print: dependencies.print })
    })
}
