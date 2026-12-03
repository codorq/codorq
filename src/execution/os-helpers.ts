import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export function getPlatformExecutableCommand(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'where' : 'which'
}

export function resolveBinaryPath(command: string, platform: NodeJS.Platform = process.platform): string | null {
  const cmd = getPlatformExecutableCommand(platform)
  const result = spawnSync(cmd, [command], {
    encoding: 'utf8',
    timeout: 5000,
    shell: platform === 'win32'
  })
  if (result.status === 0) {
    const out = String(result.stdout || '').trim()
    if (!out) return null
    // On Windows, `where` might return multiple paths separated by newlines. Take the first.
    return out.split(/\r?\n/)[0].trim() || null
  }
  return null
}

export function getCodexConfigPath(homeDir: string): string {
  return join(homeDir, '.codex', 'config.toml')
}

export function getClaudeMcpConfigPath(homeDir: string): string {
  return join(homeDir, '.mcp.json')
}

export function getAntigravityConfigPath(homeDir: string): string {
  return join(homeDir, '.gemini', 'config', 'mcp_config.json')
}

export function getAntigravityCliSettingsPath(homeDir: string): string {
  return join(homeDir, '.gemini', 'antigravity-cli', 'settings.json')
}

export function getAntigravitySkillsDir(homeDir: string): string {
  return join(homeDir, '.gemini', 'antigravity', 'skills')
}

export function getAntigravityGuidancePath(homeDir: string): string {
  return join(homeDir, '.gemini', 'GEMINI.md')
}

export function getOpenCodeConfigPath(homeDir: string): string {
  return join(homeDir, '.config', 'opencode', 'opencode.json')
}
