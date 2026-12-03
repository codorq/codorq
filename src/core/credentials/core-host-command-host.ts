import type { Command } from 'commander'
import pg from 'pg'
import { closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { executeCoreHostCommand } from './core-host-command.js'
import { assertCoreCredentialActivationReady } from './activation.js'
import { readPrivateIssuerDescriptor, readPrivateOperatorConfigAt } from './private-issuer.js'
import { readPrivateCoreDatabaseConfigAt } from './private-registry-config.js'
import { authenticateCoreHostRequest, assertIndependentCoreHostPath, PrivateCoreHostProvisioner } from './host-state.js'
import { createCoreAdmissionConnectionFactory, acquireCoreMaintenanceLease } from './admission-lock.js'
import { admissionClientConfig } from './postgres-client-config.js'
import { PostgresAdapter } from '../../db/adapters/postgres.js'

// D1: existing operator capability is FULL issuer + installation-repair power,
// never a restricted delegated issuer capability or an agent-adapter credential.
export function registerCoreHostCommand(program: Command): void {
  program.command('core-host')
    .description('Private installation maintenance (disabled until complete boundary review).')
    .requiredOption('--request-fd <number>', 'Inherited owner-private request descriptor')
    .requiredOption('--host-fence-file <path>', 'Absolute independent fence locator; never authority or a secret')
    .action(async (options: { requestFd: string; hostFenceFile: string }) => {
      // FIRST, even before deriving paths/config or constructing command ports.
      assertCoreCredentialActivationReady()
      await executeCoreHostCommand({ requestFd: Number(options.requestFd),
        hostFenceFile: options.hostFenceFile, dataDir: process.env.CODORQ_DIR || join(homedir(), '.codorq') }, {
        activationGate: assertCoreCredentialActivationReady,
        readRequest: readPrivateIssuerDescriptor,
        closeRequest: closeSync,
        assertPaths: assertIndependentCoreHostPath,
        readOperator: readPrivateOperatorConfigAt,
        readRegistry: readPrivateCoreDatabaseConfigAt,
        authenticate: authenticateCoreHostRequest,
        provision: async (config, registry, request) => {
          const provisioner = new PrivateCoreHostProvisioner(config, {
            acquireQuiescence: () => acquireCoreMaintenanceLease(
              createCoreAdmissionConnectionFactory(() => new pg.Client(admissionClientConfig(registry))),
              () => { /* Lease invalidates itself; awaited provisioner checks refuse. */ }),
            openRegistry: async () => {
              const adapter = new PostgresAdapter(registry)
              try {
                const pool = adapter.requirePostgres()
                let close: Promise<void> | undefined
                return { pool, close: () => { close ??= adapter.close(); return close } }
              } catch (error) { try { await adapter.close() } catch {}
                throw error }
            }
          })
          return provisioner.execute(request)
        },
        print: receipt => console.log(receipt)
      })
    })
}
