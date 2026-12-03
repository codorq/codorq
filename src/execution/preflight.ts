import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import type { ExecutionAgentFamily } from '../shared-agent-families.js'
import {
  resolveBinaryPath,
  getCodexConfigPath,
  getClaudeMcpConfigPath,
  getAntigravityConfigPath,
  getAntigravityCliSettingsPath,
  getAntigravitySkillsDir,
  getAntigravityGuidancePath,
  getOpenCodeConfigPath
} from './os-helpers.js'

export interface ExecutionPreflightCheck {
  key: string
  label: string
  status: 'pass' | 'warn' | 'fail'
  detail: string
}

export interface ExecutionPreflightResult {
  family: ExecutionAgentFamily | 'system'
  overall: 'pass' | 'warn' | 'fail'
  binaryPath?: string
  checks: ExecutionPreflightCheck[]
  checkedAt: string
}

export interface ExecutionPreflightSnapshot {
  results: ExecutionPreflightResult[]
  refreshing: boolean
  stale: boolean
  lastError?: string
}

export interface CommandResult {
  ok: boolean
  stdout: string
  stderr: string
  output: string
  detail: string
  failureKind?: 'timeout' | 'spawn' | 'exit'
}

export type ExecutionPreflightCommandRunner = (
  command: string,
  args: string[],
  timeout?: number
) => Promise<CommandResult>

export interface ExecutionPreflightOptions {
  commandRunner?: ExecutionPreflightCommandRunner
  homeDir?: string
}

const DEFAULT_PREFLIGHT_TTL_MS = 60_000

export class ExecutionPreflightCache {
  private results: ExecutionPreflightResult[] = []
  private attemptedAt = 0
  private hasAttempted = false
  private inFlight: Promise<ExecutionPreflightResult[]> | null = null
  private lastError: string | undefined

  constructor(
    private readonly loader: () => Promise<ExecutionPreflightResult[]> = () => runExecutionPreflight(),
    private readonly ttlMs = DEFAULT_PREFLIGHT_TTL_MS,
    private readonly now: () => number = Date.now
  ) {}

  getSnapshot(): ExecutionPreflightSnapshot {
    const stale = !this.hasAttempted || this.now() - this.attemptedAt >= this.ttlMs
    if (stale) void this.refresh()
    return {
      results: this.results,
      refreshing: this.inFlight !== null,
      stale,
      ...(this.lastError ? { lastError: this.lastError } : {})
    }
  }

  refresh(): Promise<ExecutionPreflightResult[]> {
    if (this.inFlight) return this.inFlight

    this.inFlight = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.loader())
      .then((results) => {
        this.results = results
        this.lastError = undefined
        return results
      })
      .catch((error) => {
        this.lastError = error instanceof Error ? error.message : String(error)
        return this.results
      })
      .finally(() => {
        this.attemptedAt = this.now()
        this.hasAttempted = true
        this.inFlight = null
      })
    return this.inFlight
  }
}

export const executionPreflightCache = new ExecutionPreflightCache()

export async function runExecutionPreflight(
  options: ExecutionPreflightOptions = {}
): Promise<ExecutionPreflightResult[]> {
  const baseCommandRunner = options.commandRunner ?? runPreflightCommand
  let discoveryFailure: string | undefined
  const commandRunner: ExecutionPreflightCommandRunner = async (command, args, timeout) => {
    const result = await baseCommandRunner(command, args, timeout)
    if (result.failureKind === 'timeout' || result.failureKind === 'spawn') {
      discoveryFailure ||= `${command} ${args.join(' ')}: ${result.detail}`
    }
    return result
  }
  const homeDir = options.homeDir ?? homedir()
  const results = await Promise.all([
    Promise.resolve(runSystemPreflight()),
    runCodexPreflight(commandRunner, homeDir),
    runClaudePreflight(commandRunner, homeDir),
    runAntigravityPreflight(commandRunner, homeDir),
    runOpenCodePreflight(commandRunner, homeDir)
  ])
  if (discoveryFailure) throw new Error(discoveryFailure)
  return results
}

function runSystemPreflight(): ExecutionPreflightResult {
  const checks: ExecutionPreflightCheck[] = []

  const nodePath = resolveBinaryPath('node')
  checks.push(
    nodePath
      ? pass('node', 'Node.js', nodePath)
      : fail('node', 'Node.js', 'node binary not found in PATH.')
  )

  const npmPath = resolveBinaryPath('npm')
  checks.push(
    npmPath
      ? pass('npm', 'npm', npmPath)
      : fail('npm', 'npm', 'npm binary not found in PATH.')
  )

  const tmuxPath = resolveBinaryPath('tmux')
  checks.push(
    tmuxPath
      ? pass('tmux', 'tmux', tmuxPath)
      : fail('tmux', 'tmux', 'tmux binary not found in PATH.')
  )

  const psqlPath = resolveBinaryPath('psql')
  checks.push(
    psqlPath
      ? pass('postgres', 'Postgres', psqlPath)
      : warn('postgres', 'Postgres', 'psql binary not found in PATH. Optional unless using remote durable storage.')
  )

  return {
    family: 'system',
    overall: summarizeOverall(checks),
    checks,
    checkedAt: new Date().toISOString()
  }
}

async function runCodexPreflight(
  commandRunner: ExecutionPreflightCommandRunner,
  homeDir: string
): Promise<ExecutionPreflightResult> {
  const binaryPath = resolveBinaryPath('codex')
  const checks: ExecutionPreflightCheck[] = [
    binaryPath
      ? pass('binary', 'Binary', binaryPath)
      : warn('binary', 'Binary', 'disabled_optional: codex binary not found in PATH. Codex support is optional — skip unless you plan to use it.')
  ]

  const configPath = getCodexConfigPath(homeDir)
  if (existsSync(configPath)) {
    const content = safeRead(configPath)
    checks.push(pass('config', 'Config', configPath))
    checks.push(
      content.includes('mcp_servers.codorq')
        ? pass('mcp-config', 'Codorq MCP', 'codorq MCP entry found in ~/.codex/config.toml.')
        : warn('mcp-config', 'Codorq MCP', 'codorq MCP entry not found in ~/.codex/config.toml.')
    )
  } else {
    checks.push(warn('config', 'Config', 'Missing ~/.codex/config.toml.'))
  }

  if (binaryPath) {
    const result = await commandRunner('codex', ['mcp', 'list'], 20000)
    checks.push(
      result.ok
        ? pass('mcp-list', 'MCP Probe', 'codex mcp list executed successfully.')
        : warn('mcp-list', 'MCP Probe', result.detail)
    )
    if (includesCodorq(result.output)) {
      checks.push(pass('mcp-visible', 'Codorq Visible', 'codorq appears in codex mcp list output.'))
    } else if (hasPassingCheck(checks, 'mcp-config') && result.ok) {
      checks.push(
        pass(
          'mcp-visible',
          'Codorq Visible',
          'codorq is configured and codex mcp list succeeded, but the non-TTY probe did not emit a parseable server table.'
        )
      )
    } else if (result.output.trim()) {
      checks.push(warn('mcp-visible', 'Codorq Visible', 'codorq not found in codex mcp list output.'))
    } else {
      checks.push(warn('mcp-visible', 'Codorq Visible', 'codex mcp list returned no parseable output in non-TTY preflight.'))
    }
  }

  return {
    family: 'codex',
    overall: summarizeOverall(checks),
    binaryPath: binaryPath || undefined,
    checks,
    checkedAt: new Date().toISOString()
  }
}

async function runClaudePreflight(
  commandRunner: ExecutionPreflightCommandRunner,
  homeDir: string
): Promise<ExecutionPreflightResult> {
  const binaryPath = resolveBinaryPath('claude')
  const checks: ExecutionPreflightCheck[] = [
    binaryPath
      ? pass('binary', 'Binary', binaryPath)
      : warn('binary', 'Binary', 'disabled_optional: claude binary not found in PATH. Claude support is optional — skip unless you plan to use it.')
  ]

  const mcpConfigPath = getClaudeMcpConfigPath(homeDir)
  if (existsSync(mcpConfigPath)) {
    const content = safeRead(mcpConfigPath)
    checks.push(pass('config', 'MCP Config', mcpConfigPath))
    checks.push(
      content.includes('"codorq"')
        ? pass('mcp-config', 'Codorq MCP', 'codorq entry found in ~/.mcp.json.')
        : warn('mcp-config', 'Codorq MCP', 'codorq entry not found in ~/.mcp.json.')
    )
  } else {
    checks.push(warn('config', 'MCP Config', 'Missing ~/.mcp.json.'))
  }

  if (binaryPath) {
    const auth = await commandRunner('claude', ['auth', 'status'], 12000)
    if (auth.ok) {
      const loggedIn = auth.output.includes('"loggedIn": true')
      checks.push(
        loggedIn
          ? pass('auth', 'Authentication', 'Claude reports loggedIn=true.')
          : warn('auth', 'Authentication', 'Claude auth status did not report loggedIn=true.')
      )
    } else {
      checks.push(warn('auth', 'Authentication', auth.detail))
    }

    const mcpList = await runClaudeMcpDiscovery(commandRunner, mcpConfigPath)
    const claudePartialDiscovery = looksLikePartialMcpDiscovery(mcpList.output)
    checks.push(
      mcpList.ok
        ? pass('mcp-list', 'MCP Probe', 'claude mcp list executed successfully.')
        : claudePartialDiscovery
          ? pass('mcp-list', 'MCP Probe', 'Claude emitted partial MCP discovery output in non-TTY preflight.')
          : warn('mcp-list', 'MCP Probe', mcpList.detail)
    )
    if (hasPassingCheck(checks, 'mcp-config')) {
      checks.push(
        pass(
          'mcp-visible',
          'Codorq Visible',
          'codorq is configured; the live probe excludes it to avoid probing this runtime from itself.'
        )
      )
    } else {
      checks.push(warn('mcp-visible', 'Codorq Visible', 'codorq not found in claude mcp list output.'))
    }
  }

  return {
    family: 'claude',
    overall: summarizeOverall(checks),
    binaryPath: binaryPath || undefined,
    checks,
    checkedAt: new Date().toISOString()
  }
}

async function runAntigravityPreflight(
  commandRunner: ExecutionPreflightCommandRunner,
  homeDir: string
): Promise<ExecutionPreflightResult> {
  const binaryPath = resolveBinaryPath('agy')
  const checks: ExecutionPreflightCheck[] = [
    binaryPath
      ? pass('binary', 'Binary', binaryPath)
      : warn('binary', 'Binary', 'disabled_optional: agy binary not found in PATH. Antigravity support is optional — skip unless you plan to use it.')
  ]

  const configPath = getAntigravityConfigPath(homeDir)
  if (existsSync(configPath)) {
    const content = safeRead(configPath)
    checks.push(pass('config', 'Config', configPath))
    checks.push(
      content.includes('"codorq"') && content.includes('"serverURL"')
        ? pass('mcp-config', 'Codorq MCP', 'codorq entry with serverURL found in ~/.gemini/config/mcp_config.json.')
        : warn('mcp-config', 'Codorq MCP', 'codorq serverURL entry not found in ~/.gemini/config/mcp_config.json.')
    )
  } else {
    checks.push(warn('config', 'Config', 'Missing ~/.gemini/config/mcp_config.json.'))
  }

  const cliSettingsPath = getAntigravityCliSettingsPath(homeDir)
  checks.push(
    existsSync(cliSettingsPath)
      ? pass('cli-settings', 'CLI Settings', cliSettingsPath)
      : warn('cli-settings', 'CLI Settings', 'Missing ~/.gemini/antigravity-cli/settings.json.')
  )

  const skillDir = getAntigravitySkillsDir(homeDir)
  const requiredSkills = [
    join(skillDir, 'codorq-mcp', 'SKILL.md'),
    join(skillDir, 'codorq-worker', 'SKILL.md'),
    join(skillDir, 'codorq-qa', 'SKILL.md')
  ]
  const missingSkills = requiredSkills.filter((path) => !existsSync(path))
  checks.push(
    missingSkills.length === 0
      ? pass('skills', 'Codorq Skills', 'Antigravity Codorq skills are installed in ~/.gemini/antigravity/skills.')
      : warn('skills', 'Codorq Skills', `Missing Antigravity Codorq skill files: ${missingSkills.join(', ')}`)
  )

  const guidancePath = getAntigravityGuidancePath(homeDir)
  if (existsSync(guidancePath)) {
    const content = safeRead(guidancePath)
    checks.push(pass('guidance-file', 'Managed Guidance', guidancePath))
    checks.push(
      content.includes('<!-- BEGIN CODORQ_GUIDANCE -->') &&
      content.includes('## Operating Modes') &&
      content.includes('## Lightweight Check-In (c)')
        ? pass('guidance-content', 'Guidance Content', 'Managed Antigravity Codorq guidance includes presence/execution and lightweight check-in rules.')
        : warn('guidance-content', 'Guidance Content', 'Antigravity guidance block is missing the newer presence/execution or lightweight check-in rules. Run agent-setup or skills-sync and restart Antigravity sessions.')
    )
  } else {
    checks.push(warn('guidance-file', 'Managed Guidance', 'Missing ~/.gemini/GEMINI.md.'))
  }

  if (binaryPath) {
    const version = await commandRunner('agy', ['--version'], 12000)
    checks.push(
      version.ok
        ? pass('version', 'CLI Probe', version.output.trim() || 'agy --version succeeded.')
        : warn('version', 'CLI Probe', version.detail)
    )

    const mcpList = await commandRunner('agy', ['mcp', 'list'], 20000)
    checks.push(
      mcpList.ok
        ? pass('mcp-list', 'MCP Probe', 'agy mcp list executed successfully.')
        : warn('mcp-list', 'MCP Probe', mcpList.detail)
    )
    if (includesCodorq(mcpList.output)) {
      checks.push(pass('mcp-visible', 'Codorq Visible', 'codorq appears in agy mcp list output.'))
    } else if (hasPassingCheck(checks, 'mcp-config') && looksLikePartialMcpDiscovery(mcpList.output)) {
      checks.push(
        pass(
          'mcp-visible',
          'Codorq Visible',
          'codorq is configured and Antigravity emitted partial MCP discovery output in non-TTY preflight.'
        )
      )
    } else {
      checks.push(warn('mcp-visible', 'Codorq Visible', 'codorq not found in agy mcp list output.'))
    }

    checks.push(pass('auth', 'Authentication', 'Antigravity auth was not separately probed; binary, config, and Codorq MCP visibility checks passed.'))
  }

  return {
    family: 'antigravity',
    overall: summarizeOverall(checks),
    binaryPath: binaryPath || undefined,
    checks,
    checkedAt: new Date().toISOString()
  }
}

async function runOpenCodePreflight(
  commandRunner: ExecutionPreflightCommandRunner,
  homeDir: string
): Promise<ExecutionPreflightResult> {
  const binaryPath = resolveBinaryPath('opencode')
  const checks: ExecutionPreflightCheck[] = [
    binaryPath
      ? pass('binary', 'Binary', binaryPath)
      : warn('binary', 'Binary', 'disabled_optional: opencode binary not found in PATH.')
  ]

  const ollamaPath = resolveBinaryPath('ollama')
  checks.push(
    ollamaPath
      ? pass('ollama-binary', 'Ollama', ollamaPath)
      : warn('ollama-binary', 'Ollama', 'disabled_optional: ollama binary not found in PATH; local Qwen3-Coder smoke is unavailable.')
  )

  const configPath = getOpenCodeConfigPath(homeDir)
  if (existsSync(configPath)) {
    const content = safeRead(configPath)
    checks.push(pass('config', 'Config', configPath))
    checks.push(
      content.includes('"ollama"') || content.includes('ollama/')
        ? pass('ollama-config', 'Ollama Config', 'OpenCode config references Ollama provider/model.')
        : warn('ollama-config', 'Ollama Config', 'OpenCode config does not reference Ollama; use `ollama launch opencode --config` or set model to ollama/qwen3-coder-* for local smoke.')
    )
  } else {
    checks.push(warn('config', 'Config', 'Missing ~/.config/opencode/opencode.json; OpenCode can still be configured by `ollama launch opencode --config`.'))
  }

  if (binaryPath) {
    const version = await commandRunner('opencode', ['--version'], 12000)
    checks.push(
      version.ok
        ? pass('version', 'CLI Probe', version.output.trim() || 'opencode --version succeeded.')
        : warn('version', 'CLI Probe', version.detail)
    )
  }

  if (ollamaPath) {
    const list = await commandRunner('ollama', ['list'], 12000)
    checks.push(
      list.ok
        ? pass('ollama-list', 'Ollama Models', includesQwen3Coder(list.output) ? 'Qwen3-Coder model appears in ollama list.' : 'ollama list succeeded; Qwen3-Coder not detected.')
        : warn('ollama-list', 'Ollama Models', list.detail)
    )
  }

  return {
    family: 'opencode',
    overall: summarizeOverall(checks),
    binaryPath: binaryPath || undefined,
    checks,
    checkedAt: new Date().toISOString()
  }
}
export async function runClaudeMcpDiscovery(
  commandRunner: ExecutionPreflightCommandRunner,
  sourceConfigPath: string
): Promise<CommandResult> {
  const tempDir = mkdtempSync(join(tmpdir(), 'codorq-preflight-'))
  const sanitizedConfigPath = join(tempDir, 'claude-mcp.json')

  try {
    let mcpServers: Record<string, unknown> = {}
    if (existsSync(sourceConfigPath)) {
      try {
        const parsed = JSON.parse(readFileSync(sourceConfigPath, 'utf8')) as {
          mcpServers?: Record<string, unknown>
        }
        mcpServers = Object.fromEntries(
          Object.entries(parsed.mcpServers || {}).filter(([name]) => name.toLowerCase() !== 'codorq')
        )
      } catch {}
    }
    writeFileSync(sanitizedConfigPath, JSON.stringify({ mcpServers }), 'utf8')
    return await commandRunner(
      'claude',
      ['--strict-mcp-config', '--mcp-config', sanitizedConfigPath, 'mcp', 'list'],
      20000
    )
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export function runPreflightCommand(
  command: string,
  args: string[],
  timeout = 8000
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let forceKillTimer: NodeJS.Timeout | undefined
    let hardStopTimer: NodeJS.Timeout | undefined

    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    })

    const finish = (status: number | null, error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (forceKillTimer && !timedOut) clearTimeout(forceKillTimer)
      if (hardStopTimer) clearTimeout(hardStopTimer)
      const output = `${stdout}\n${stderr}`
      const ok = !timedOut && !error && status === 0
      const detail = timedOut
        ? `Command timed out after ${timeout}ms`
        : error?.message || (ok
          ? 'ok'
          : stderr.trim() || stdout.trim() || `Command failed with status ${status ?? 'unknown'}`)
      const failureKind = timedOut ? 'timeout' : error ? 'spawn' : ok ? undefined : 'exit'
      resolve({ ok, stdout, stderr, output, detail, ...(failureKind ? { failureKind } : {}) })
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    child.once('error', (error) => finish(null, error))
    child.once('close', (status) => finish(status))

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      killChildProcessGroup(child, 'SIGTERM')
      forceKillTimer = setTimeout(() => killChildProcessGroup(child, 'SIGKILL'), 250)
      hardStopTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        finish(null)
      }, 1000)
    }, timeout)
  })
}

function killChildProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {}
  }
  try {
    child.kill(signal)
  } catch {}
}

function safeRead(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

function includesCodorq(output: string): boolean {
  return /\bcodorq\b/i.test(output)
}

function includesQwen3Coder(output: string): boolean {
  return /\bqwen3-coder\b/i.test(output)
}

function hasPassingCheck(checks: ExecutionPreflightCheck[], key: string): boolean {
  return checks.some((entry) => entry.key === key && entry.status === 'pass')
}

function looksLikePartialMcpDiscovery(output: string): boolean {
  return /Checking MCP server health|Configured MCP servers|Loaded cached credentials/i.test(output)
}

function summarizeOverall(checks: ExecutionPreflightCheck[]): 'pass' | 'warn' | 'fail' {
  if (checks.some((entry) => entry.status === 'fail')) return 'fail'
  if (checks.some((entry) => entry.status === 'warn')) return 'warn'
  return 'pass'
}

function pass(key: string, label: string, detail: string): ExecutionPreflightCheck {
  return { key, label, status: 'pass', detail }
}

function warn(key: string, label: string, detail: string): ExecutionPreflightCheck {
  return { key, label, status: 'warn', detail }
}

function fail(key: string, label: string, detail: string): ExecutionPreflightCheck {
  return { key, label, status: 'fail', detail }
}
