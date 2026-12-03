import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULT_AGENT_NAMES, validateAgentNames, type AgentNamePoolConfig } from '../shared-agent-names.js'

export function readAgentNamePool(dataDir?: string): AgentNamePoolConfig {
  const path = dataDir ? join(dataDir, 'agent-names.json') : ''
  const defaults = { names: [...DEFAULT_AGENT_NAMES], defaults: DEFAULT_AGENT_NAMES, source: 'default' as const, path }
  if (!path) return defaults
  try {
    if (statSync(path).size > 64 * 1024) throw new Error('Agent name configuration exceeds 64 KiB.')
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { agentNames?: unknown }
    return { ...defaults, source: 'file', names: validateAgentNames(stored?.agentNames) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults
    return { ...defaults, source: 'invalid-file', error: `Saved agent names could not be loaded; using defaults. ${error instanceof SyntaxError ? 'The file must be valid JSON.' : error instanceof Error ? error.message : 'Check the configuration file.'}` }
  }
}

// Atomic replacement lets MCP, web and CLI readers observe a complete old or new pool.
export function saveAgentNamePool(dataDir: string, input: unknown): AgentNamePoolConfig {
  const names = validateAgentNames(input)
  const path = join(dataDir, 'agent-names.json')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify({ agentNames: names }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
  return { names, defaults: DEFAULT_AGENT_NAMES, source: 'file', path }
}
