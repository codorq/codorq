// Which MCP servers a fresh session in a given directory actually pays for.
//
// Every enabled server's tool manifest is part of the startup baseline of every session, whether
// or not that session will ever call it. Scoping a server to the project that needs it, disabling
// it, or stashing it removes that cost from all the others. This resolves the effective exposure
// from the host configuration so the claim can be checked by reading files rather than by spawning
// a client — `claude mcp list` health-checks every server over the network and must never sit on a
// runtime request path.
//
// Four sources decide it, and reading only the first gives an answer that is wrong in both
// directions: global `mcpServers` in ~/.claude.json, the per-directory `mcpServers` beside it, the
// `.mcp.json` files found walking up from the directory (auto-enabled when
// `enableAllProjectMcpServers` is set, otherwise only when named in `enabledMcpjsonServers`), and
// three separate deny lists. Plugin-provided servers and managed remote connectors are not
// resolvable from this configuration and are deliberately excluded rather than guessed at.

export interface ClaudeProjectConfig {
  mcpServers?: Record<string, unknown>
  mcpServersStashed?: Record<string, unknown>
  enabledMcpjsonServers?: string[]
  disabledMcpjsonServers?: string[]
  // A second deny list, separate from the .mcp.json one: it also turns off servers that came from
  // ~/.claude.json itself.
  disabledMcpServers?: string[]
}

export interface ClaudeHostConfig extends ClaudeProjectConfig {
  projects?: Record<string, ClaudeProjectConfig>
}

export interface McpJsonSource {
  path: string
  servers: Record<string, unknown>
}

export interface McpExposureInput {
  hostConfig: ClaudeHostConfig
  // `enableAllProjectMcpServers` from ~/.claude/settings.json: with it set, every `.mcp.json`
  // server found on the walk is live without being named in `enabledMcpjsonServers`.
  enableAllProjectMcpServers?: boolean
  mcpJson?: McpJsonSource[]
}

export interface McpExposure {
  // Loaded in this directory, and therefore part of its startup baseline.
  active: { server: string; source: string }[]
  // Configured but off — stashed or denied. Absent from every session until re-enabled.
  onDemand: { server: string; reason: string }[]
  // Scoped to other directories, so this session does not pay for them.
  scopedElsewhere: { server: string; directories: string[] }[]
}

function names(record: Record<string, unknown> | undefined): string[] {
  return record ? Object.keys(record) : []
}

// A stash key may be qualified with the path it was stashed from (`atlassian@/Users/…`); the
// server name is what a session would see if it came back.
function stashedServerName(key: string): string {
  const at = key.indexOf('@')
  return at > 0 ? key.slice(0, at) : key
}

function isDisabledEntry(entry: unknown): boolean {
  return !!entry && typeof entry === 'object' && (entry as { disabled?: unknown }).disabled === true
}

export function resolveMcpExposure(input: McpExposureInput, directory: string): McpExposure {
  const { hostConfig } = input
  const project = hostConfig.projects?.[directory]
  const denied = new Map<string, string>()
  for (const server of project?.disabledMcpServers ?? []) denied.set(server, 'disabled for this directory')
  for (const server of project?.disabledMcpjsonServers ?? []) denied.set(server, 'disabled .mcp.json server')
  for (const server of hostConfig.disabledMcpjsonServers ?? []) {
    if (!denied.has(server)) denied.set(server, 'disabled .mcp.json server')
  }

  // Most specific first: a directory that configures a server overrides a global entry, including a
  // global entry that is marked disabled.
  const candidates: { server: string; source: string; entry: unknown }[] = []
  for (const server of names(project?.mcpServers)) {
    candidates.push({ server, source: 'directory', entry: project?.mcpServers?.[server] })
  }
  const namedEnabled = new Set([
    ...(hostConfig.enabledMcpjsonServers ?? []),
    ...(project?.enabledMcpjsonServers ?? [])
  ])
  for (const source of input.mcpJson ?? []) {
    for (const server of names(source.servers)) {
      if (!input.enableAllProjectMcpServers && !namedEnabled.has(server)) {
        if (!denied.has(server)) denied.set(server, `${source.path} not enabled`)
        continue
      }
      candidates.push({ server, source: source.path, entry: source.servers[server] })
    }
  }
  for (const server of names(hostConfig.mcpServers)) {
    candidates.push({ server, source: 'global', entry: hostConfig.mcpServers?.[server] })
  }

  const active: { server: string; source: string }[] = []
  const resolved = new Set<string>()
  for (const candidate of candidates) {
    if (resolved.has(candidate.server)) continue
    resolved.add(candidate.server)
    if (isDisabledEntry(candidate.entry)) {
      if (!denied.has(candidate.server)) denied.set(candidate.server, 'entry marked disabled')
      continue
    }
    if (denied.has(candidate.server)) continue
    active.push({ server: candidate.server, source: candidate.source })
  }
  active.sort((a, b) => a.server.localeCompare(b.server))

  const onDemand = new Map<string, string>()
  for (const key of [...names(hostConfig.mcpServersStashed), ...names(project?.mcpServersStashed)]) {
    onDemand.set(stashedServerName(key), 'stashed')
  }
  for (const [server, reason] of denied) {
    if (!onDemand.has(server)) onDemand.set(server, reason)
  }
  for (const { server } of active) onDemand.delete(server)

  const activeNames = new Set(active.map((entry) => entry.server))
  const elsewhere = new Map<string, string[]>()
  for (const [dir, cfg] of Object.entries(hostConfig.projects ?? {})) {
    if (dir === directory) continue
    for (const server of names(cfg.mcpServers)) {
      if (activeNames.has(server) || isDisabledEntry(cfg.mcpServers?.[server])) continue
      elsewhere.set(server, [...(elsewhere.get(server) ?? []), dir])
    }
  }

  return {
    active,
    onDemand: [...onDemand.entries()]
      .map(([server, reason]) => ({ server, reason }))
      .sort((a, b) => a.server.localeCompare(b.server)),
    scopedElsewhere: [...elsewhere.entries()]
      .map(([server, directories]) => ({ server, directories: directories.sort() }))
      .sort((a, b) => a.server.localeCompare(b.server))
  }
}

// A server that is expected to be gone but is still enabled costs every session its manifest,
// silently, forever. That regression is invisible in a long-lived pane — MCP configuration binds
// at session start, so a running session keeps paying for a server disabled days ago — which is
// why it needs an assertion rather than an eyeball check.
export function findUnexpectedlyActive(exposure: McpExposure, mustBeAbsent: string[]): string[] {
  const active = new Set(exposure.active.map((entry) => entry.server))
  return mustBeAbsent.filter((server) => active.has(server)).sort()
}

export function formatMcpExposure(exposure: McpExposure, directory: string): string {
  const lines = [`mcp exposure — ${directory}`]
  lines.push(
    `active (in every session's baseline): ${
      exposure.active.map((entry) => `${entry.server} [${entry.source}]`).join(', ') || 'none'
    }`
  )
  lines.push(
    `off (absent until re-enabled): ${
      exposure.onDemand.map((entry) => `${entry.server} [${entry.reason}]`).join(', ') || 'none'
    }`
  )
  for (const { server, directories } of exposure.scopedElsewhere) {
    lines.push(`scoped elsewhere: ${server} — ${directories.join(', ')}`)
  }
  lines.push('not resolvable from configuration: plugin-provided servers and managed remote connectors')
  return lines.join('\n')
}
