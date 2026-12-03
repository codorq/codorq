import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, parse, sep } from 'node:path'
import { FAMILY_SKILL_DIRS, type SkillFamily } from '../shared-skill-paths.js'
import { SHARED_SKILL_NAMES, FAMILY_SKILL_NAMES } from '../shared-skill-manifest.js'
import { SetupRefusal } from './postgres.js'

const MCP_URL = 'http://127.0.0.1:8787/mcp'
const MAX_OUTPUT = 1024 * 1024
/** Reject symlink traversal before the existing fixed writers touch selected client locations. */
async function noSymlink(path: string): Promise<void> {
  const absolute = resolve(path)
  let current = parse(absolute).root
  for (const part of absolute.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part)
    try { if ((await lstat(current)).isSymbolicLink()) throw new SetupRefusal() }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}
function managedPaths(family: SkillFamily): string[] {
  const home = homedir()
  return family === 'codex' ? [join(home, '.codex', 'config.toml'), FAMILY_SKILL_DIRS.codex] :
    family === 'claude' ? [join(home, '.claude', 'settings.json'), join(home, '.mcp.json'), join(home, '.claude', 'rules', 'codorq.md'), FAMILY_SKILL_DIRS.claude] :
      [join(home, '.gemini', 'config', 'hooks.json'), join(home, '.gemini', 'config', 'mcp_config.json'), join(home, '.gemini', 'GEMINI.md'), FAMILY_SKILL_DIRS.antigravity]
}
async function treeHashes(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  let bytes = 0
  async function walk(relative: string, depth: number) {
    if (depth > 12 || result.size > 256) throw new SetupRefusal()
    const path = join(root, relative)
    await noSymlink(path)
    const stat = await lstat(path)
    if (stat.isDirectory()) {
      const names = await readdir(path)
      if (names.length > 256) throw new SetupRefusal()
      for (const name of names.sort()) await walk(join(relative, name), depth + 1)
    } else {
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new SetupRefusal()
      bytes += stat.size
      if (bytes > 8 * 1024 * 1024) throw new SetupRefusal()
      result.set(relative, createHash('sha256').update(await readFile(path)).digest('hex'))
    }
  }
  await walk('', 0)
  return result
}
/** Fixed argv, no shell, no inherited stdio. Captured output remains private memory only. */
async function command(rootDir: string, family: SkillFamily, dryRun: boolean): Promise<unknown> {
  const entry = join(rootDir, 'dist', 'index.js')
  await noSymlink(entry)
  if (!(await lstat(entry)).isFile()) throw new SetupRefusal()
  const args = [entry, 'agent-setup', '--agent', family, '--root', rootDir, '--mcp-url', MCP_URL]
  if (dryRun) args.push('--dry-run')
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, args, { cwd: rootDir, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    const fail = () => { failed = true; child.kill('SIGTERM') }
    const timer = setTimeout(fail, 60_000)
    const hardStop = setTimeout(() => { if (failed) child.kill('SIGKILL') }, 65_000)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_OUTPUT) fail()
      else chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_OUTPUT) fail() })
    child.once('error', () => { failed = true })
    child.once('close', code => {
      clearTimeout(timer); clearTimeout(hardStop)
      if (failed || code !== 0) { reject(new SetupRefusal()); return }
      try { accept(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown) }
      catch { reject(new SetupRefusal()) }
    })
  })
}
export function validClientReport(raw: unknown, family: SkillFamily, verified: boolean): boolean {
  if (!raw || typeof raw !== 'object') return false
  const value = raw as Record<string, any>
  return value.ok === true && value.family === family && value.dryRun === true &&
    value.hookReport?.ok === true && Array.isArray(value.hookReport.agents) && value.hookReport.agents.length === 1 &&
    value.hookReport.agents[0]?.agent === family && value.hookReport.agents[0].checks?.length > 0 &&
    value.hookReport.agents[0].checks.every((check: { configured?: boolean }) => check.configured === true) &&
    (!verified || value.hookReport.agents[0].changed === false) &&
    value.skillReport?.ok === true && value.skillReport?.clean === false && value.skillReport.families?.length === 1 &&
    value.skillReport.families[0]?.family === family && value.skillReport.families[0].missing?.length === 0 &&
    value.mcpReport?.ok === true && value.guidanceReport?.ok === true &&
    (!verified || (value.mcpReport.changed === false && value.guidanceReport.changed === false))
}
export async function inspectClient(rootDir: string, family: SkillFamily, verified: boolean): Promise<void> {
  for (const path of managedPaths(family)) await noSymlink(path)
  let sourceRoot = join(rootDir, 'skills')
  try { await lstat(sourceRoot) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    sourceRoot = join(rootDir, 'templates', 'skills')
  }
  for (const name of [...SHARED_SKILL_NAMES, ...FAMILY_SKILL_NAMES[family]]) {
    const source = await treeHashes(join(sourceRoot, name))
    if (!source.has('SKILL.md')) throw new SetupRefusal()
    const destination = join(FAMILY_SKILL_DIRS[family], name)
    // Inspect existing destination descendants even before setup, to prevent cp through symlinks.
    try { await treeHashes(destination) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (verified) {
      const installed = await treeHashes(destination)
      for (const [file, hash] of source) if (installed.get(file) !== hash) throw new SetupRefusal()
    }
  }
  // Existing agent-setup's dry-run guards ALL mkdir/cp/config/guidance/backup writes.
  // Do not use doctorHooks(root), which probes unselected families as well.
  if (!validClientReport(await command(rootDir, family, true), family, verified)) throw new SetupRefusal()
}
export async function configureClient(rootDir: string, family: SkillFamily): Promise<void> {
  await inspectClient(rootDir, family, false)
  await command(rootDir, family, false)
  await inspectClient(rootDir, family, true)
}
