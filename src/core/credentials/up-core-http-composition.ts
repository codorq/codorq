import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryConfig } from '../../config.js'
import type { MemoryService } from '../service.js'
import { startCoreMcpHttpRuntime } from '../../mcp/core-http-runtime.js'
import { assertCoreCredentialActivationReady } from './activation.js'
import { CoreCredentialAuthority } from './authority.js'
import { PostgresCredentialStore } from './postgres-store.js'
import { readPrivateCredential } from './private-files.js'
import { readPrivateCoreHostPolicy, readPrivateOperatorConfig } from './private-issuer.js'
import { admissionSetup, type ProcessAdmission } from './process-admission.js'
import { assembleUpCoreHttp, type UpCoreHttpPorts } from './up-http-assembly.js'

type ProductionPorts<T extends { serverUrl: string }> = Omit<UpCoreHttpPorts<T>, 'check' | 'add'>

// `up` runs the core HTTP assembly before any legacy listener exists. The admission setup owns
// every resource the assembly starts: a failure, a lost lease or close() releases exactly those,
// once. With no reader marker nothing is read or started and legacy `up` is unchanged.
// `coexistence` is true only when a coexistence marker passed every gate and the core runtime
// started; `up` then serves legacy MCP only through the fenced transport.
export async function startUpCoreHttp<T extends { serverUrl: string }>(
  legacyPorts: readonly number[],
  input: { dataDir: string; engine: string; owner: ProcessAdmission | undefined; ports: ProductionPorts<T> }
): Promise<{ coexistence: boolean; close(): Promise<void> }> {
  const setup = admissionSetup(input.owner, input.dataDir, input.engine)
  let started = false
  try {
    await assembleUpCoreHttp(legacyPorts, {
      ...input.ports,
      start: async fresh => { const runtime = await input.ports.start(fresh); started = true; return runtime },
      check: setup.check,
      add: close => setup.add(close)
    })
  } catch (error) {
    await setup.close()
    throw error
  }
  return { coexistence: started, close: () => setup.closeVerified() }
}

interface FreshCoreHttp { serverUrl: string; authority: CoreCredentialAuthority }

// Existing ports only. The activation gate runs before any private host or operator file is read,
// so while CORE_CREDENTIAL_ACTIVATION_READY is false a marked installation refuses here.
export function productionUpCoreHttpPorts(
  config: Pick<MemoryConfig, 'dataDir' | 'memoryDir' | 'longTermMemoryPath'>,
  service: MemoryService
): ProductionPorts<FreshCoreHttp> {
  return {
    marker: () => {
      const marker = join(config.dataDir, 'core-auth', 'reader.json')
      lstatSync(marker)
      readPrivateCredential(marker)
    },
    gate: () => assertCoreCredentialActivationReady(),
    fresh: () => {
      const policy = readPrivateCoreHostPolicy(config.dataDir)
      const operator = readPrivateOperatorConfig(config.dataDir)
      const store = new PostgresCredentialStore(service.getAdapter().requirePostgres(), policy.installationId, policy.generation, policy.readHostGeneration)
      return { serverUrl: operator.serverUrl, authority: new CoreCredentialAuthority(store, policy.installationId) }
    },
    start: fresh => startCoreMcpHttpRuntime({
      authority: fresh.authority,
      service,
      paths: { dataDir: config.dataDir, memoryDir: config.memoryDir, longTermMemoryPath: config.longTermMemoryPath },
      serverUrl: fresh.serverUrl
    })
  }
}
