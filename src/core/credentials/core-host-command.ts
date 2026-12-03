import { dirname, isAbsolute, relative, sep } from 'node:path'
import { z } from 'zod'
import { coreHostRequestSchema, type CoreHostRequest } from './core-host-request.js'
import type { CoreHostProvisioningConfig } from './host-state.js'
import type { PrivateOperatorConfig } from './private-issuer.js'
import type { PrivateRegistryConnection } from './private-registry-config.js'

const receiptSchema = z.object({ operation: coreHostRequestSchema.shape.operation,
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), state: z.literal('active') }).strict()
export class CoreHostCommandRefused extends Error {
  constructor() { super('core_auth_private_repair_required') }
}
export interface CoreHostCommandPorts {
  activationGate(): void
  readRequest(fd: number): unknown
  closeRequest(fd: number): void
  assertPaths(config: CoreHostProvisioningConfig): void
  readOperator(dataDir: string, hostDir: string, installationId: string): PrivateOperatorConfig
  readRegistry(hostDir: string): PrivateRegistryConnection
  authenticate(request: CoreHostRequest, config: CoreHostProvisioningConfig): void
  provision(config: CoreHostProvisioningConfig, registry: PrivateRegistryConnection, request: CoreHostRequest): Promise<unknown>
  print(receipt: string): void
}
// Host-only shared prefix: callers supply one fixed schema parser, never model code.
// Keep gate errors outside normalization, preserving the original command contract.
export function readCoreHostCommandRequest<T>(requestFd: number,
  ports: Pick<CoreHostCommandPorts, 'activationGate' | 'readRequest' | 'closeRequest'>,
  parse: (raw: unknown) => T
): T {
  ports.activationGate()
  try {
    if (!Number.isInteger(requestFd) || requestFd < 3 || requestFd > 1024) throw new CoreHostCommandRefused()
    let raw: unknown
    try { raw = ports.readRequest(requestFd) } finally { ports.closeRequest(requestFd) }
    return parse(raw)
  } catch { throw new CoreHostCommandRefused() }
}
function outside(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
}
// All native/config/provisioner implementations are injected. Gate precedes
// EVERY FD/config/port effect; a closed feature does not touch the passed FD.
export async function executeCoreHostCommand(input: { requestFd: number; dataDir: string; hostFenceFile: string }, ports: CoreHostCommandPorts): Promise<void> {
  const request = readCoreHostCommandRequest(input.requestFd, ports, raw => coreHostRequestSchema.parse(raw))
  try {
    if (!isAbsolute(input.dataDir) || !isAbsolute(input.hostFenceFile) ||
      !outside(input.dataDir, input.hostFenceFile) || !outside(dirname(input.hostFenceFile), input.dataDir)) throw new CoreHostCommandRefused()
    // This candidate carries no authority. Only the existing path checker uses it.
    const candidate = { installationId: request.installationId, capabilityHash: '', dataDir: input.dataDir, hostFenceFile: input.hostFenceFile }
    ports.assertPaths(candidate)
    const operator = ports.readOperator(input.dataDir, dirname(input.hostFenceFile), request.installationId)
    const registry = ports.readRegistry(dirname(input.hostFenceFile))
    if (operator.installationId !== request.installationId) throw new CoreHostCommandRefused()
    const config = { ...candidate, installationId: operator.installationId, capabilityHash: operator.capabilityHash }
    ports.authenticate(request, config) // Before host lock, client, lease or write.
    const receipt = receiptSchema.parse(await ports.provision(config, registry, request))
    if (receipt.operation !== request.operation) throw new CoreHostCommandRefused()
    ports.print(JSON.stringify(receipt)) // Provisioner has finished and closed all ownership.
  } catch { throw new CoreHostCommandRefused() }
}
