import {
  type Dirent,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

type ClaudeMemoryBucket = 'global' | 'project'

interface ClaudeMemorySource {
  path: string
  label: string
  bucket: ClaudeMemoryBucket
}

interface RenderState {
  maxImportDepth: number
  resolvedImports: number
  missingImports: number
}

export interface SyncClaudeMemoryOptions {
  memoryDir: string
  projectPath?: string
  claudeDir?: string
  includeUser?: boolean
  includeProject?: boolean
  includeLocal?: boolean
  includeRules?: boolean
  maxFiles?: number
  maxImportDepth?: number
}

export interface SyncClaudeMemoryResult {
  projectPath: string | null
  claudeDir: string
  includeUser: boolean
  includeProject: boolean
  includeLocal: boolean
  includeRules: boolean
  globalDoc: {
    path: string
    files: number
  } | null
  projectDoc: {
    path: string
    files: number
  } | null
  totals: {
    files: number
    resolvedImports: number
    missingImports: number
  }
}

export function syncClaudeMemoryMarkdown(input: SyncClaudeMemoryOptions): SyncClaudeMemoryResult {
  const projectPath = normalizeProjectPath(input.projectPath)
  const claudeDir = input.claudeDir || join(homedir(), '.claude')
  const includeUser = input.includeUser !== false
  const includeProject = input.includeProject !== false
  const includeLocal = input.includeLocal !== false
  const includeRules = input.includeRules !== false
  const maxFiles = parsePositiveInt(input.maxFiles, 300)
  const maxImportDepth = parsePositiveInt(input.maxImportDepth, 5)

  const globalSources: ClaudeMemorySource[] = []
  const projectSources: ClaudeMemorySource[] = []
  const seen = new Set<string>()

  if (includeUser) {
    addSource(globalSources, seen, join(claudeDir, 'CLAUDE.md'), '~/.claude/CLAUDE.md', 'global')
    if (includeRules) {
      const ruleFiles = listMarkdownFiles(join(claudeDir, 'rules'), maxFiles)
      for (const file of ruleFiles) {
        addSource(globalSources, seen, file, `~/.claude/rules/${relativeTo(join(claudeDir, 'rules'), file)}`, 'global')
      }
    }
  }

  if (includeProject && projectPath) {
    addSource(projectSources, seen, join(projectPath, 'CLAUDE.md'), 'project/CLAUDE.md', 'project')
    addSource(projectSources, seen, join(projectPath, '.claude', 'CLAUDE.md'), 'project/.claude/CLAUDE.md', 'project')
    if (includeLocal) {
      addSource(projectSources, seen, join(projectPath, 'CLAUDE.local.md'), 'project/CLAUDE.local.md', 'project')
      addSource(projectSources, seen, join(projectPath, '.claude', 'CLAUDE.local.md'), 'project/.claude/CLAUDE.local.md', 'project')
    }
    if (includeRules) {
      const projectRuleFiles = listMarkdownFiles(join(projectPath, '.claude', 'rules'), maxFiles)
      for (const file of projectRuleFiles) {
        addSource(
          projectSources,
          seen,
          file,
          `project/.claude/rules/${relativeTo(join(projectPath, '.claude', 'rules'), file)}`,
          'project'
        )
      }
    }

    const claudeProjectMemoryDir = join(
      claudeDir,
      'projects',
      encodeClaudeProjectPath(projectPath),
      'memory'
    )
    const projectMemoryFiles = listMarkdownFiles(claudeProjectMemoryDir, maxFiles)
    for (const file of projectMemoryFiles) {
      addSource(
        projectSources,
        seen,
        file,
        `~/.claude/projects/${encodeClaudeProjectPath(projectPath)}/memory/${relativeTo(claudeProjectMemoryDir, file)}`,
        'project'
      )
    }
  }

  const state: RenderState = {
    maxImportDepth,
    resolvedImports: 0,
    missingImports: 0
  }

  const globalContent = renderBucket('global', globalSources, state)
  const projectContent = renderBucket('project', projectSources, state)

  let globalDoc: SyncClaudeMemoryResult['globalDoc'] = null
  const globalPath = join(input.memoryDir, 'global', 'index.md')
  if (globalSources.length > 0) {
    ensureMarkdownFile(globalPath, '# Global Memory\n\nRules and lessons that apply across all workspaces.\n')
    upsertManagedSection(
      globalPath,
      'claude-memory-sync-global',
      globalContent
    )
    globalDoc = {
      path: globalPath,
      files: globalSources.length
    }
  } else {
    removeManagedSection(globalPath, 'claude-memory-sync-global')
  }

  let projectDoc: SyncClaudeMemoryResult['projectDoc'] = null
  if (projectPath) {
    const projectKey = Buffer.from(projectPath, 'utf-8').toString('base64url')
    const projectDocPath = join(input.memoryDir, 'workspace', `${projectKey}.md`)
    if (projectSources.length > 0) {
      ensureMarkdownFile(projectDocPath, '# Workspace Memory\n\n')
      upsertManagedSection(
        projectDocPath,
        'claude-memory-sync-project',
        projectContent
      )
      projectDoc = {
        path: projectDocPath,
        files: projectSources.length
      }
    } else {
      removeManagedSection(projectDocPath, 'claude-memory-sync-project')
    }
  }

  return {
    projectPath: projectPath || null,
    claudeDir,
    includeUser,
    includeProject,
    includeLocal,
    includeRules,
    globalDoc,
    projectDoc,
    totals: {
      files: globalSources.length + projectSources.length,
      resolvedImports: state.resolvedImports,
      missingImports: state.missingImports
    }
  }
}

function parsePositiveInt(input: number | undefined, fallback: number): number {
  if (!Number.isFinite(input)) return fallback
  const value = Math.floor(Number(input))
  if (value <= 0) return fallback
  return value
}

function normalizeProjectPath(path: string | undefined): string | undefined {
  if (!path || !path.trim()) return undefined
  return resolve(path.trim())
}

function encodeClaudeProjectPath(projectPath: string): string {
  return projectPath.replaceAll('\\', '/').replaceAll('/', '-')
}

function addSource(
  target: ClaudeMemorySource[],
  seen: Set<string>,
  path: string,
  label: string,
  bucket: ClaudeMemoryBucket
): void {
  if (!existsSync(path)) return
  const resolved = resolve(path)
  if (seen.has(resolved)) return
  seen.add(resolved)
  target.push({
    path: resolved,
    label,
    bucket
  })
}

function listMarkdownFiles(root: string, maxFiles: number): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  const stack = [resolve(root)]

  while (stack.length > 0 && out.length < maxFiles) {
    const current = stack.pop()
    if (!current) continue
    let entries: Dirent[] = []
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        out.push(full)
        if (out.length >= maxFiles) break
      }
    }
  }

  return out
}

function renderBucket(
  bucket: ClaudeMemoryBucket,
  sources: ClaudeMemorySource[],
  state: RenderState
): string {
  const generatedAt = new Date().toISOString()
  const lines: string[] = [
    `## Claude Shared Memory (${bucket})`,
    `- generated_at: ${generatedAt}`,
    `- files: ${sources.length}`,
    '- managed_by: codorq sync-claude-memory',
    ''
  ]

  for (const source of sources) {
    lines.push(`### ${source.label}`)
    lines.push(`- source_path: ${source.path}`)
    lines.push('')
    lines.push(renderSourceWithImports(source.path, state, 0, new Set<string>()))
    lines.push('')
  }

  return lines.join('\n').trimEnd() + '\n'
}

function renderSourceWithImports(
  sourcePath: string,
  state: RenderState,
  depth: number,
  stack: Set<string>
): string {
  const resolvedPath = resolve(sourcePath)
  if (depth > state.maxImportDepth) {
    return `> [codorq] import depth exceeded at ${resolvedPath}`
  }
  if (stack.has(resolvedPath)) {
    return `> [codorq] import cycle skipped at ${resolvedPath}`
  }
  if (!existsSync(resolvedPath)) {
    state.missingImports += 1
    return `> [codorq] missing file ${resolvedPath}`
  }

  let text = ''
  try {
    text = readFileSync(resolvedPath, 'utf-8')
  } catch {
    state.missingImports += 1
    return `> [codorq] unreadable file ${resolvedPath}`
  }

  stack.add(resolvedPath)
  const out: string[] = []
  for (const rawLine of text.split('\n')) {
    const importPath = parseImportDirective(rawLine)
    if (!importPath) {
      out.push(rawLine)
      continue
    }

    const resolvedImport = resolveImportPath(dirname(resolvedPath), importPath)
    if (!resolvedImport || !existsSync(resolvedImport)) {
      state.missingImports += 1
      out.push(`> [codorq] unresolved import @${importPath}`)
      continue
    }

    state.resolvedImports += 1
    out.push(`<!-- import:@${importPath} (${resolvedImport}) -->`)
    out.push(
      renderSourceWithImports(resolvedImport, state, depth + 1, stack)
    )
    out.push(`<!-- end-import:@${importPath} -->`)
  }
  stack.delete(resolvedPath)
  return out.join('\n')
}

function parseImportDirective(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('@')) return null
  const raw = trimmed.slice(1).trim()
  if (!raw) return null
  const first = raw.split(/\s+/)[0]
  if (!first) return null
  if (first.startsWith('http://') || first.startsWith('https://')) return null
  const normalized = stripQuotes(first)
  const looksLikePath = normalized.includes('/')
    || normalized.includes('\\')
    || normalized.toLowerCase().endsWith('.md')
    || normalized.startsWith('.')
  if (!looksLikePath) return null
  return normalized
}

function stripQuotes(value: string): string {
  if (!value) return value
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
    return value.slice(1, -1)
  }
  if (value.startsWith('`') && value.endsWith('`')) {
    return value.slice(1, -1)
  }
  return value
}

function resolveImportPath(baseDir: string, importPath: string): string | null {
  if (!importPath) return null
  const normalized = importPath.replaceAll('\\', '/')
  const candidates: string[] = []
  if (normalized.startsWith('/')) {
    candidates.push(normalized)
  } else {
    candidates.push(resolve(baseDir, normalized))
  }
  if (!normalized.toLowerCase().endsWith('.md')) {
    candidates.push(`${candidates[0]}.md`)
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate)
  }
  return null
}

function ensureMarkdownFile(path: string, initialContent: string): void {
  const dir = dirname(path)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  if (!existsSync(path)) {
    writeFileSync(path, initialContent, 'utf-8')
  }
}

function upsertManagedSection(path: string, sectionId: string, content: string): void {
  const startMarker = `<!-- codorq:${sectionId}:start -->`
  const endMarker = `<!-- codorq:${sectionId}:end -->`
  const block = `${startMarker}\n${content.trimEnd()}\n${endMarker}\n`

  const current = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  const start = current.indexOf(startMarker)
  const end = current.indexOf(endMarker)
  let next = current

  if (start >= 0 && end >= start) {
    const after = end + endMarker.length
    next = `${current.slice(0, start)}${block}${current.slice(after)}`
  } else {
    const separator = current.endsWith('\n') ? '\n' : '\n\n'
    next = `${current}${separator}${block}`
  }

  writeFileSync(path, next, 'utf-8')
}

function removeManagedSection(path: string, sectionId: string): void {
  if (!existsSync(path)) return
  const startMarker = `<!-- codorq:${sectionId}:start -->`
  const endMarker = `<!-- codorq:${sectionId}:end -->`
  const current = readFileSync(path, 'utf-8')
  const start = current.indexOf(startMarker)
  const end = current.indexOf(endMarker)
  if (start < 0 || end < start) return
  const after = end + endMarker.length
  const next = `${current.slice(0, start)}${current.slice(after)}`.replace(/\n{3,}/g, '\n\n')
  writeFileSync(path, next, 'utf-8')
}

function relativeTo(baseDir: string, fullPath: string): string {
  const base = resolve(baseDir)
  const full = resolve(fullPath)
  if (full.startsWith(base)) {
    return full.slice(base.length).replace(/^[/\\]/, '')
  }
  return full
}
