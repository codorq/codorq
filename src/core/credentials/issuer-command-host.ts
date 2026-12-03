import type { Command } from 'commander'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { registerPrivateIssuerCommand } from './issuer-command.js'
import { PrivateCredentialIssuer, readPrivateCoreHostPolicy, readPrivateOperatorConfigAt } from './private-issuer.js'
import { readPrivateCoreDatabaseConfigAt } from './private-registry-config.js'
import { CoreCredentialAuthority } from './authority.js'
import { PostgresCredentialStore } from './postgres-store.js'
import { materializeCoreSession } from './postgres-policy.js'
import { beginOrdinaryAdmission } from './ordinary-entrypoint-admission.js'
import { acquireOrdinaryAdmission } from './process-admission-host.js'
import type { OrdinaryAdmissionAcquire } from './ordinary-app-admission.js'
import type { PrivateRegistryConnection } from './private-registry-config.js'
import { PostgresAdapter } from '../../db/adapters/postgres.js'

// Production ports for `core-credential`. The command's activation gate runs before load(), so
// none of this reads private files or connects while the feature is disabled. Issuance is
// ordinary registry work: it holds the shared admission lock on the registry database, so
// installation maintenance (`core-host`, exclusive) never runs under it.
export function registerPrivateIssuerHostCommand(program: Command): void {
  registerPrivateIssuerCommand(program, privateIssuerHostDependencies(() => process.env.CODORQ_DIR || join(homedir(), '.codorq')))
}

export function privateIssuerHostDependencies(dataDirectory: () => string,
  acquire: (dataDir: string, registry: PrivateRegistryConnection) => OrdinaryAdmissionAcquire =
    (dataDir, registry) => guard => acquireOrdinaryAdmission({ dataDir, dbEngine: 'postgres', postgres: registry }, guard)) {
  return {
    load() {
      const dataDir = dataDirectory()
      const policy = readPrivateCoreHostPolicy(dataDir)
      const hostDir = dirname(policy.hostFenceFile)
      const config = readPrivateOperatorConfigAt(dataDir, hostDir, policy.installationId)
      const registry = readPrivateCoreDatabaseConfigAt(hostDir)
      return {
        config,
        async open() {
          const { setup } = await beginOrdinaryAdmission({ dataDir, engine: 'postgres', guard: () => {}, acquire: acquire(dataDir, registry) })
          try {
            const adapter = new PostgresAdapter(registry)
            await setup.add(() => adapter.close())
            const store = new PostgresCredentialStore(adapter.requirePostgres(), policy.installationId, policy.generation, policy.readHostGeneration)
            const issuer = new PrivateCredentialIssuer(new CoreCredentialAuthority(store, policy.installationId), config, materializeCoreSession)
            return { issuer, close: setup.close }
          } catch (error) {
            await setup.close()
            throw error
          }
        }
      }
    },
    print: (receipt: string) => console.log(receipt)
  }
}
