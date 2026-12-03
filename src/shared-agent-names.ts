// The name is one terminal-safe spoken suffix, never an identity or pane-binding token.
export const DEFAULT_AGENT_NAMES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota'] as const
export const MAX_AGENT_NAMES = 128
export const MAX_AGENT_NAME_LENGTH = 32

export function validateAgentNames(input: unknown): string[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_AGENT_NAMES) {
    throw new Error(`Enter between 1 and ${MAX_AGENT_NAMES} agent names, one per line.`)
  }
  const names: string[] = []
  const seen = new Set<string>()
  for (const value of input) {
    if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
      throw new Error('Agent names must be text without terminal control characters.')
    }
    const name = value.trim().toLowerCase()
    if (!/^[a-z][a-z0-9]{0,31}$/.test(name)) {
      throw new Error(`Each name must start with an English letter and contain only letters or digits, up to ${MAX_AGENT_NAME_LENGTH} characters. Empty names, spaces, hyphens and punctuation are not supported.`)
    }
    if (name === 'lead') throw new Error('The name lead is reserved for an explicitly named workspace lead.')
    if (seen.has(name)) throw new Error(`Duplicate agent name: ${name}. Names are case-insensitive.`)
    seen.add(name)
    names.push(name)
  }
  return names
}

export interface AgentNamePoolConfig {
  names: string[]
  defaults: readonly string[]
  source: 'default' | 'file' | 'invalid-file'
  path: string
  error?: string
}
