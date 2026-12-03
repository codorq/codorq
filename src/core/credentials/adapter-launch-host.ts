import type { Command } from 'commander'
import { closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { executeCoreAdapterLaunch, type CoreAdapterLaunchPorts } from './adapter-launch.js'
import { assertCoreCredentialActivationReady, assertCoreCredentialReader } from './activation.js'
import { readPrivateCoreHostPolicy, readPrivateIssuerDescriptor, readPrivateOperatorConfigAt } from './private-issuer.js'
import { assertIndependentCoreHostPath } from './host-state.js'
import { readHostCredential } from './host-adapter.js'
import { startCoreStdioHttpAdapter } from './stdio-http-adapter.js'

// The supported trusted host adapter: one issued credential, bridged from stdio to the core
// HTTP endpoint. Only its public metadata reaches the launch checks; the secret stays in the
// private credential file read by the adapter's own transport.
export function registerCoreAdapterCommand(program: Command): void {
  program.command('core-adapter')
    .description('Private core MCP stdio adapter for one issued credential (disabled until complete boundary review).')
    .requiredOption('--request-fd <number>', 'Inherited owner-private locator descriptor; never put a credential in argv')
    .requiredOption('--host-fence-file <path>', 'Absolute independent fence locator; never authority or a secret')
    .action(async (options: { requestFd: string; hostFenceFile: string }) => {
      // FIRST, even before deriving paths/config or constructing launch ports.
      assertCoreCredentialActivationReady()
      await launchCoreAdapter(options)
    })
}

// Production launch ports. Both the activation gate and the reader guard refuse while the
// feature is disabled, so no credential metadata is read and no adapter starts.
export const coreAdapterLaunchPorts: CoreAdapterLaunchPorts = {
  activationGate: assertCoreCredentialActivationReady,
  readRequest: readPrivateIssuerDescriptor,
  closeRequest: closeSync,
  assertPaths: assertIndependentCoreHostPath,
  assertReader: assertCoreCredentialReader,
  readHostPolicy: readPrivateCoreHostPolicy,
  readOperator: readPrivateOperatorConfigAt,
  readCredential: file => {
    const { state, credentialId, serverUrl, expiresAt } = readHostCredential(file)
    return { state, credentialId, serverUrl, expiresAt }
  },
  now: Date.now,
  start: startCoreStdioHttpAdapter
}

async function launchCoreAdapter(options: { requestFd: string; hostFenceFile: string }): Promise<void> {
  const adapter = await executeCoreAdapterLaunch({ requestFd: Number(options.requestFd),
    hostFenceFile: options.hostFenceFile, dataDir: process.env.CODORQ_DIR || join(homedir(), '.codorq') }, coreAdapterLaunchPorts)
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => { adapter.close().then(() => process.exit(0), () => process.exit(1)) })
  }
}
