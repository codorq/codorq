import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import { CoreHostCommandRefused, readCoreHostCommandRequest, type CoreHostCommandPorts } from './core-host-command.js'
import type { CoreHostProvisioningConfig } from './host-state.js'
import type { PrivateOperatorConfig } from './private-issuer.js'

const locatorSchema = z.object({
  format: z.literal(1), installationId: z.string().min(1).max(200), credentialId: z.string().uuid()
}).strict()
const credentialSchema = z.object({
  state: z.literal('active'), credentialId: z.string().uuid(), serverUrl: z.string(), expiresAt: z.number().finite()
}).strict()

// Only public metadata crosses this port. A future native wrapper projects these
// fields from readHostCredential; it never passes its secret to this orchestrator.
export interface CoreAdapterCredentialView {
  state: 'active'
  credentialId: string
  serverUrl: string
  expiresAt: number
}
export interface CoreAdapterLaunchPorts extends Pick<CoreHostCommandPorts, 'activationGate' | 'readRequest' | 'closeRequest'> {
  assertPaths(config: CoreHostProvisioningConfig): void
  assertReader(dataDir: string): void
  readHostPolicy(dataDir: string): { installationId: string; hostFenceFile: string; generation: number; readHostGeneration(): number }
  readOperator(dataDir: string, hostDir: string, installationId: string): Pick<PrivateOperatorConfig, 'installationId' | 'credentialDirectory' | 'serverUrl'>
  readCredential(file: string): CoreAdapterCredentialView
  now(): number
  start(file: string): Promise<{ close(): Promise<void> }>
}
function outside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
}

// Trusted-host composition, registered as `core-adapter` (adapter-launch-host.ts); no native imports.
// The production activation gate still refuses before FD/config/start effects.
export async function executeCoreAdapterLaunch(input: { requestFd: number; dataDir: string; hostFenceFile: string }, ports: CoreAdapterLaunchPorts): Promise<{ close(): Promise<void> }> {
  const locator = readCoreHostCommandRequest(input.requestFd, ports, raw => locatorSchema.parse(raw))
  try {
    if (!isAbsolute(input.dataDir) || !isAbsolute(input.hostFenceFile) ||
      !outside(input.dataDir, input.hostFenceFile) || !outside(dirname(input.hostFenceFile), input.dataDir)) throw new CoreHostCommandRefused()
    ports.assertPaths({ installationId: locator.installationId, capabilityHash: '', dataDir: input.dataDir, hostFenceFile: input.hostFenceFile })
    ports.assertReader(input.dataDir)
    const policy = ports.readHostPolicy(input.dataDir)
    if (policy.installationId !== locator.installationId || policy.hostFenceFile !== input.hostFenceFile ||
      !Number.isSafeInteger(policy.generation) || policy.generation < 1 || policy.readHostGeneration() !== policy.generation) throw new CoreHostCommandRefused()
    const operator = ports.readOperator(input.dataDir, dirname(input.hostFenceFile), locator.installationId)
    if (operator.installationId !== locator.installationId || !isAbsolute(operator.credentialDirectory) ||
      !outside(input.dataDir, operator.credentialDirectory)) throw new CoreHostCommandRefused()
    const file = join(operator.credentialDirectory, `credential-${locator.credentialId}.json`)
    if (dirname(file) !== operator.credentialDirectory) throw new CoreHostCommandRefused()
    const credential = credentialSchema.parse(ports.readCredential(file))
    const now = ports.now()
    if (!Number.isFinite(now) || credential.credentialId !== locator.credentialId ||
      credential.serverUrl !== operator.serverUrl || credential.expiresAt <= now) throw new CoreHostCommandRefused()
    const adapter = await ports.start(file)
    let closing: Promise<void> | undefined
    return { close: () => closing ??= Promise.resolve().then(() => adapter.close()).catch(() => { throw new CoreHostCommandRefused() }) }
  } catch { throw new CoreHostCommandRefused() }
}
