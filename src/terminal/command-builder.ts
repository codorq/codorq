import { type ExecutionAgentFamily } from '../shared-agent-families.js'
import { join } from 'node:path'

export type OpenCodeTerminalMode = 'linear' | 'native-tui'

/** Native OpenCode TUI plus Codorq MCP is the supported interactive path; the linear adapter is opt-in. */
export const DEFAULT_OPENCODE_TERMINAL_MODE: OpenCodeTerminalMode = 'native-tui'

export function codexIdentityConfigArgs(env: Record<string, string | undefined>): string[] {
  return ['CODORQ_WORKSPACE_ID', 'CODORQ_AGENT_ID', 'CODORQ_SESSION_ID', 'TMUX_PANE']
    .flatMap((key) => env[key] ? ['-c', `shell_environment_policy.set.${key}=${JSON.stringify(env[key])}`] : [])
}

// Match config.ts's boolean semantics without projecting arbitrary environment values into
// commands. Unset stays unset; invalid explicit values retain the runtime's secure true default.
function explicitPostgresSsl(env: Record<string, string | undefined>): string | undefined {
  const raw = env.CODORQ_PG_SSL
  if (raw === undefined) return undefined
  return ['0', 'false', 'no', 'n', 'off'].includes(raw.trim().toLowerCase()) ? 'false' : 'true'
}

export function codexPostgresSslConfigArgs(env: Record<string, string | undefined>): string[] {
  const ssl = explicitPostgresSsl(env)
  return ssl === undefined ? [] : ['-c', `shell_environment_policy.set.CODORQ_PG_SSL=${JSON.stringify(ssl)}`]
}

export interface AgentLaunchOptions {
  family: ExecutionAgentFamily | string
  model?: string
  effort?: string
  profile?: string
  resumeId?: string
  cwd?: string
  workspaceId?: string
  agentId?: string
  codorqSessionId?: string
  adapterKey?: string
  openCodeMode?: OpenCodeTerminalMode
  runtimeRoot?: string
  /** Authoritative launcher environment; only the nonsecret PG SSL flag is projected. */
  env?: Record<string, string | undefined>
}

/**
 * Builds a CLI command string for launching or resuming an agent.
 * Handles family-specific flags for model, effort/profile, and resume.
 */
export function buildAgentLaunchCommand(options: AgentLaunchOptions): string {
  const parts: string[] = []
  
  if (options.cwd) {
    parts.push(`cd ${shellQuote(options.cwd)} &&`)
  }

  const family = options.family.toLowerCase()
  const env = options.env ?? process.env
  const ssl = ['claude', 'antigravity', 'codex', 'opencode'].includes(family)
    ? explicitPostgresSsl(env) : undefined
  const identity = family === 'codex' ? {
    CODORQ_WORKSPACE_ID: options.workspaceId,
    CODORQ_AGENT_ID: options.agentId,
    CODORQ_SESSION_ID: options.codorqSessionId
  } : {}
  const identityEntries = Object.entries(identity).filter((entry): entry is [string, string] => Boolean(entry[1]))
  const launchEntries = [...(ssl === undefined ? [] : [['CODORQ_PG_SSL', ssl]]), ...identityEntries]
  if (launchEntries.length) {
    // tmux's long-lived server and an rc-free target shell may have a different environment.
    // Put the explicitly configured flag on the actual agent invocation, including resume.
    parts.push('env', ...launchEntries.map(([key, value]) => `${key}=${shellQuote(value)}`))
  }
  
  if (family === 'claude') {
    parts.push('claude')
    if (options.model) {
      parts.push('--model', shellQuote(options.model))
    }
  } else if (family === 'antigravity') {
    parts.push('agy')
    if (options.model) {
      parts.push('--model', shellQuote(options.model))
    }
    if (options.resumeId) parts.push('--conversation', shellQuote(options.resumeId))
  } else if (family === 'codex') {
    // The shared app-server daemon would run this pane's turns, and its notify, outside the pane
    // with another pane's environment, so notify could never resolve this pane (task bf37e5ff).
    parts.push('codex', '--no-daemon')
    parts.push(...codexIdentityConfigArgs(identity).map(shellQuote))
    parts.push(...codexPostgresSslConfigArgs(env).map(shellQuote))
    if (identityEntries.length) {
      // Expand only the pane-local tmux variable, in the target shell. Codex's
      // tool-shell environment filter must not discard the launcher's binding.
      parts.push('-c', '"shell_environment_policy.set.TMUX_PANE=\\\"$TMUX_PANE\\\""')
    }
    if (options.model) {
      parts.push('-m', shellQuote(options.model))
    }
    const prof = options.profile || options.effort
    if (prof) {
      parts.push('-p', shellQuote(prof))
    }
    if (options.resumeId) parts.push('resume', shellQuote(options.resumeId))
  } else if (family === 'opencode') {
    if ((options.openCodeMode ?? DEFAULT_OPENCODE_TERMINAL_MODE) === 'native-tui') {
      parts.push('opencode')
      if (options.model) parts.push('-m', shellQuote(options.model))
      if (options.resumeId) parts.push('--session', shellQuote(options.resumeId))
    } else {
      const runtimeRoot = options.runtimeRoot || process.env.CODORQ_RUNTIME_ROOT || process.cwd()
      parts.push('node', shellQuote(join(runtimeRoot, 'scripts', 'opencode-terminal-adapter.mjs')))
      if (options.workspaceId) parts.push('--workspace', shellQuote(options.workspaceId))
      if (options.adapterKey || options.agentId) {
        parts.push('--adapter-key', shellQuote(options.adapterKey || options.agentId!))
      }
      if (options.agentId) parts.push('--agent-id', shellQuote(options.agentId))
      if (options.codorqSessionId) parts.push('--codorq-session', shellQuote(options.codorqSessionId))
      if (options.model) parts.push('--model', shellQuote(options.model))
      if (options.resumeId) parts.push('--session', shellQuote(options.resumeId))
      // Without this, the adapter wrapper -- the pane's only durable process, since each turn
      // attaches through a short-lived `opencode run` child -- has no liveness claim of its own,
      // and the reaper's bounded-expiry path reaps the identity the moment the first turn's
      // child process exits (task 5c88dc64).
      parts.push('--enable-presence-claim', 'true')
    }
  } else {
    // Unknown family fallback: use the family name as the binary
    parts.push(family)
  }

  if (options.resumeId && family === 'claude') {
    // Claude accepts --resume; Codex, Antigravity, and OpenCode use distinct native syntax above.
    parts.push('--resume', shellQuote(options.resumeId))
  }

  return parts.join(' ')
}

/**
 * Specifically builds a resume command, usually assuming the agent was previously
 * running and we have a session or resume ID.
 */
export function buildAgentResumeCommand(options: AgentLaunchOptions): string {
  if (!options.resumeId) {
    // If no resume ID, it's just a normal launch (but potentially with flags)
    return buildAgentLaunchCommand(options)
  }
  return buildAgentLaunchCommand(options)
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}
