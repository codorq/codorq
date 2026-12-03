import type { PrivateCoreHostDiscovery, PrivateOperatorConfig } from './private-issuer.js'
import type { PrivateRegistryConnection } from './private-registry-config.js'
import { canonicalHash } from './canonical-json.js'
import { CoreAuthError } from './types.js'
import { admissionSetup, type ProcessAdmission } from './process-admission.js'

export interface RawBootstrapDiscovery {
  locator: PrivateCoreHostDiscovery
  operator: PrivateOperatorConfig
  registry: PrivateRegistryConnection
}
export interface RawBootstrapValidated extends RawBootstrapDiscovery {
  policy: { installationId: string; hostFenceFile: string; generation: number; readHostGeneration(): number }
}
// Discovery inputs are locator/config material, never active-generation proof.
// All effectful ports are injected; this module imports no FS/pg/CLI implementation.
export async function openOrderedRawBootstrap<T extends { close(): Promise<void> }>(input: {
  dataDir: string
  discovered: RawBootstrapDiscovery
  authenticate(): void
  descriptorRegistry?: PrivateRegistryConnection
}, ports: {
  admit(registry: PrivateRegistryConnection, beforeMarker: () => void): Promise<ProcessAdmission>
  readFresh(): RawBootstrapValidated
  open(validated: RawBootstrapValidated): Promise<T>
}): Promise<{ backend: T; close(): Promise<void> }> {
  input.authenticate() // Before any lease/connection/journal port.
  const deny = () => { throw new CoreAuthError('enrollment_denied') }
  if (input.descriptorRegistry && canonicalHash(input.descriptorRegistry) !== canonicalHash(input.discovered.registry)) deny()
  let fresh: RawBootstrapValidated | undefined
  const owner = await ports.admit(input.discovered.registry, () => {
    const current = ports.readFresh()
    if (canonicalHash(current.locator) !== canonicalHash(input.discovered.locator) ||
      canonicalHash(current.operator) !== canonicalHash(input.discovered.operator) ||
      canonicalHash(current.registry) !== canonicalHash(input.discovered.registry) ||
      current.policy.installationId !== current.locator.installationId ||
      current.policy.hostFenceFile !== current.locator.hostFenceFile) deny()
    fresh = current // Current generation comes ONLY from this under-lease read.
  })
  const setup = admissionSetup(owner, input.dataDir, 'postgres')
  await setup.add(owner.retain())
  try {
    setup.check()
    if (!fresh) deny()
    const backend = await ports.open(fresh!)
    await setup.add(() => backend.close())
    setup.check()
    return { backend, close: setup.close }
  } catch (error) { await setup.close(); throw error }
}
