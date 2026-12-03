import type { SetupCheck, SetupFamily } from './contracts.js'

/** Initial copy only: opening the guide never launches probes. */
export function inspectSetupPrerequisites(families: SetupFamily[], nodeVersion: string, platform: NodeJS.Platform): SetupCheck[] {
  const nodeReady = /^v?22\./.test(nodeVersion) && platform !== 'win32'
  const postgresHelp = platform === 'win32'
    ? 'Use WSL 2 with Node.js 22 and PostgreSQL, then configure CODORQ_PG_* privately inside WSL.'
    : platform === 'darwin'
      ? 'Install and start PostgreSQL using your macOS package manager or installer, then configure CODORQ_PG_* privately.'
      : 'Install and start PostgreSQL using your distribution package manager, then configure CODORQ_PG_* privately.'
  return [
    { id: 'node', label: 'Node.js 22', status: nodeReady ? 'pass' : 'unknown', required: true,
      detail: nodeReady ? 'Supported Node.js runtime detected.' : 'A supported Node.js 22 runtime is required.',
      remediation: platform === 'win32' ? 'Run this guide inside WSL 2 with Node.js 22. Native Windows private ACL verification is not available.' : 'Use Node.js 22, then restart this guide and check again.' },
    { id: 'postgres', label: 'PostgreSQL target', status: 'unknown', required: true,
      detail: 'Database readiness has not been inspected. Missing PostgreSQL does not prove a fresh installation.',
      remediation: postgresHelp },
    { id: 'terminal', label: 'Terminal adapter', status: 'optional', required: false,
      detail: 'tmux is optional for terminal sessions and does not block core setup.',
      remediation: 'Configure a terminal adapter later if you want managed terminal sessions.' },
    ...families.map(family => ({ id: family, label: family, status: 'unknown' as const, required: true,
      detail: 'This selected client must pass its setup checks before installation.',
      remediation: family === 'opencode' ? 'OpenCode setup is not supported by this package. Deselect it to install core Codorq.' : 'Check the shipped hooks, skills and private client configuration, then retry.' }))
  ]
}
