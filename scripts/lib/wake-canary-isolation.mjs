// Isolation guard for the live wake canary (task 71dff89c). The canary starts a real runtime and
// real agent CLIs; one shared path, port, socket or database would let it wake the operator's
// agents or write the shared runtime state. The runner refuses to start unless this returns no
// violations.

import { isAbsolute, relative, resolve } from 'node:path'

export const SHARED_RUNTIME_PORTS = [8787, 4173]
export const CANARY_DATABASE_PREFIX = 'codorq_canary_'
export const MAX_SOCKET_PATH = 100

function inside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * @param {{ canaryRoot: string, codorqDir: string, tmuxTmpdir: string, socketPath: string,
 *   mcpPort: number, webPort: number, pgDatabase: string }} plan
 * @param {{ operatorCodorqDir: string, servingDirs?: string[], operatorPgDatabases?: string[],
 *   listeningPorts?: number[] }} shared
 * @returns {string[]} one line per violation; empty when the plan is isolated
 */
export function canaryIsolationViolations(plan, shared) {
  const violations = []
  for (const [name, path] of [['codorqDir', plan.codorqDir], ['tmuxTmpdir', plan.tmuxTmpdir], ['socketPath', plan.socketPath]]) {
    if (!isAbsolute(path)) violations.push(`${name} must be an absolute path: ${path}`)
    else if (!inside(plan.canaryRoot, path)) violations.push(`${name} is outside the canary root: ${path}`)
  }
  // macOS caps unix socket paths near 104 bytes; tmux adds /tmux-<uid>/default under its directory.
  if (plan.socketPath.length > MAX_SOCKET_PATH) violations.push(`socketPath is longer than ${MAX_SOCKET_PATH} bytes: ${plan.socketPath}`)
  if (plan.tmuxTmpdir.length + '/tmux-00000/default'.length > MAX_SOCKET_PATH) violations.push(`tmuxTmpdir leaves no room for the tmux socket: ${plan.tmuxTmpdir}`)
  for (const sharedDir of [shared.operatorCodorqDir, ...(shared.servingDirs ?? [])]) {
    if (inside(sharedDir, plan.canaryRoot) || inside(plan.canaryRoot, sharedDir)) {
      violations.push(`canary root overlaps a shared runtime directory: ${sharedDir}`)
    }
  }
  const listening = new Set(shared.listeningPorts ?? [])
  for (const [name, port] of [['mcpPort', plan.mcpPort], ['webPort', plan.webPort]]) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) violations.push(`${name} is not a valid unprivileged port: ${port}`)
    else if (SHARED_RUNTIME_PORTS.includes(port)) violations.push(`${name} ${port} is a shared runtime port`)
    else if (listening.has(port)) violations.push(`${name} ${port} is already in use`)
  }
  if (plan.mcpPort === plan.webPort) violations.push('mcpPort and webPort must differ')
  if (!plan.pgDatabase.startsWith(CANARY_DATABASE_PREFIX)) {
    violations.push(`database ${plan.pgDatabase} is not a disposable ${CANARY_DATABASE_PREFIX}* database`)
  }
  if ((shared.operatorPgDatabases ?? []).includes(plan.pgDatabase)) {
    violations.push(`database ${plan.pgDatabase} is the operator's database`)
  }
  return violations
}
