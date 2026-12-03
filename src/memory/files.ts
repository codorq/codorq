import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, normalize, relative } from 'node:path'
import type { MemoryScope } from './scopes.js'

const PROJECT_PATH_SCOPES: readonly MemoryScope[] = [
  'workspace',
  'repo',
  'preferences',
  'insights',
  'lessons',
  'session',
  'collaboration'
]

export interface MemorySourceRefInput {
  kind: string
  id?: string
  path?: string
  line?: number
}

export interface DailyMemoryEntryInput {
  note: string
  scope?: MemoryScope
  agent?: string
  agentFamily?: string
  sessionId?: string
  projectPath?: string
  tags?: string[]
  sensitivity?: 'public' | 'private' | 'confidential'
  importance?: number
  supersedes?: string
  key?: string
  type?: string
  memoryType?: string
  topic?: string
  sourceRef?: MemorySourceRefInput
  confidence?: 'low' | 'medium' | 'high'
}

export interface MemoryReadResult {
  path: string
  startLine: number
  endLine: number
  totalLines: number
  content: string
}

export interface MarkdownMemoryDoc {
  path: string
  scope: MemoryScope
  projectPath?: string
  agentFamily?: string
  content: string
  updatedAt: string
}

export interface CuratedMemoryLayer {
  path: string
  scope: 'global' | 'workspace'
  budgetChars: number
  usedChars: number
  utilization: number
  utilizationPercent: number
  overBudget: boolean
  entryKeys: string[]
  content: string
}

export interface CuratedMemoryWriteInput {
  scope: 'global' | 'workspace'
  budgetChars: number
  key: string
  value: string
  projectPath?: string
  topic?: string
  sourceRef?: MemorySourceRefInput
}

export class CuratedMemoryBudgetError extends Error {
  readonly path: string
  readonly budgetChars: number
  readonly attemptedChars: number
  readonly currentChars: number
  readonly utilization: number
  readonly entryKeys: string[]

  constructor(input: {
    path: string
    budgetChars: number
    attemptedChars: number
    currentChars: number
    utilization: number
    entryKeys: string[]
  }) {
    super(
      `Curated memory budget exceeded for ${input.path}: attempted ${input.attemptedChars}/${input.budgetChars} chars. ` +
      `Consolidate or replace existing entries: ${input.entryKeys.join(', ') || '(none)'}.`
    )
    this.name = 'CuratedMemoryBudgetError'
    this.path = input.path
    this.budgetChars = input.budgetChars
    this.attemptedChars = input.attemptedChars
    this.currentChars = input.currentChars
    this.utilization = input.utilization
    this.entryKeys = input.entryKeys
  }
}

export function ensureMemoryFiles(memoryDir: string, longTermMemoryPath: string): void {
  if (!existsSync(memoryDir)) {
    mkdirSync(memoryDir, { recursive: true })
  }
  for (const subDir of ['workspace', 'task', 'global', 'family', ...PROJECT_PATH_SCOPES.filter((scope) => scope !== 'workspace')]) {
    const dirPath = join(memoryDir, subDir)
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true })
    }
  }
  for (const family of ['claude', 'antigravity', 'codex', 'opencode']) {
    const familyDir = join(memoryDir, 'family', family)
    if (!existsSync(familyDir)) {
      mkdirSync(familyDir, { recursive: true })
    }
  }

  // Create initial index files for global and family memory
  const globalIndex = join(memoryDir, 'global', 'index.md')
  if (!existsSync(globalIndex)) {
    writeFileSync(globalIndex, '# Global Memory\n\nRules and lessons that apply across all workspaces.\n', 'utf-8')
  }

  for (const family of ['claude', 'antigravity', 'codex', 'opencode']) {
    const familyIndex = join(memoryDir, 'family', family, 'index.md')
    if (!existsSync(familyIndex)) {
      writeFileSync(familyIndex, `# ${family.charAt(0).toUpperCase() + family.slice(1)} Family Memory\n\nBehavioral tuning for ${family} agents.\n`, 'utf-8')
    }
  }

  if (!existsSync(longTermMemoryPath)) {
    writeFileSync(
      longTermMemoryPath,
      '# Long-Term Memory\n\nPersistent notes and decisions.\n',
      'utf-8'
    )
  }
}

export function getDailyMemoryPath(memoryDir: string, date = isoDate()): string {
  return join(memoryDir, `${date}.md`)
}

export function appendDailyMemoryEntry(
  memoryDir: string,
  input: DailyMemoryEntryInput
): { path: string; skipped?: boolean } {
  const scope: MemoryScope = input.scope || 'global'
  const path = getScopedMemoryPath(
    memoryDir,
    scope,
    input.projectPath,
    scope === 'task' ? isoDate() : undefined,
    input.agentFamily || input.agent
  )
  const note = input.note.trim()
  if (!note) return { path, skipped: true }

  const timestamp = new Date().toISOString()
  const memoryType = inferMemoryType(input, scope)
  const meta = [
    `scope=${scope}`,
    input.agent ? `agent=${input.agent}` : null,
    input.sessionId ? `session=${input.sessionId}` : null,
    input.projectPath ? `project=${input.projectPath}` : null,
    input.tags && input.tags.length ? `tags=${input.tags.join(',')}` : null,
    input.sensitivity ? `sensitivity=${input.sensitivity}` : null,
    Number.isFinite(input.importance) ? `importance=${input.importance}` : null,
    input.supersedes ? `supersedes=${input.supersedes}` : null,
    input.key ? `key=${input.key}` : null,
    input.type ? `type=${input.type}` : null,
    memoryType ? `memoryType=${encodeMetaValue(memoryType)}` : null,
    input.topic ? `topic=${encodeMetaValue(input.topic)}` : null,
    input.sourceRef?.kind ? `sourceType=${encodeMetaValue(input.sourceRef.kind)}` : null,
    input.sourceRef?.id ? `sourceId=${encodeMetaValue(input.sourceRef.id)}` : null,
    input.sourceRef?.path ? `sourcePath=${encodeMetaValue(input.sourceRef.path)}` : null,
    Number.isFinite(input.sourceRef?.line) ? `sourceLine=${input.sourceRef?.line}` : null,
    input.confidence ? `confidence=${encodeMetaValue(input.confidence)}` : null
  ]
    .filter(Boolean)
    .join(' | ')

  const block = [
    `## ${timestamp}`,
    meta ? `- ${meta}` : null,
    `- note: ${note}`,
    ''
  ]
    .filter(Boolean)
    .join('\n')

  const dir = dirname(path)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  appendFileSync(path, `${block}\n`, 'utf-8')
  return { path }
}

export function readCuratedMemoryLayer(
  memoryDir: string,
  input: {
    scope: 'global' | 'workspace'
    budgetChars: number
    projectPath?: string
  }
): CuratedMemoryLayer | null {
  const path = getCuratedMemoryPath(memoryDir, input.scope, input.projectPath)
  if (!existsSync(path)) return null
  const body = readFileSync(path, 'utf-8').trim()
  const entryKeys = extractCuratedEntryKeys(body)
  const injectedContent = renderInjectedCuratedContent(input.scope, input.budgetChars, body)
  const usedChars = injectedContent.length
  const utilization = input.budgetChars > 0 ? usedChars / input.budgetChars : 1
  const overBudget = usedChars > input.budgetChars
  const header = renderCuratedHeader({
    scope: input.scope,
    budgetChars: input.budgetChars,
    bodyChars: body.length,
    usedChars,
    entryKeys,
    overBudget
  })
  const content = overBudget
    ? [
        header,
        '',
        `Curated memory is over budget and was not injected. Use memory_get("${relativeToMemoryDir(memoryDir, path)}") to inspect and consolidate.`
      ].join('\n')
    : [header, '', body].filter(Boolean).join('\n')

  return {
    path: relativeToMemoryDir(memoryDir, path),
    scope: input.scope,
    budgetChars: input.budgetChars,
    usedChars,
    utilization,
    utilizationPercent: Math.round(utilization * 100),
    overBudget,
    entryKeys,
    content
  }
}

export function upsertCuratedMemoryEntry(
  memoryDir: string,
  input: CuratedMemoryWriteInput
): CuratedMemoryLayer {
  const note = input.value.trim()
  if (!note) {
    throw new Error('Curated memory value cannot be empty.')
  }
  const key = normalizeCuratedKey(input.key)
  const path = getCuratedMemoryPath(memoryDir, input.scope, input.projectPath)
  const existing = existsSync(path) ? readFileSync(path, 'utf-8').trim() : ''
  const entries = parseCuratedEntries(existing)
  const block = renderCuratedEntry({
    key,
    note,
    topic: input.topic,
    sourceRef: input.sourceRef
  })
  const nextEntries = entries.filter((entry) => entry.key !== key)
  nextEntries.push({ key, block })
  const nextBody = nextEntries.map((entry) => entry.block).join('\n\n').trim()
  const currentChars = existing.length
  const attemptedChars = renderInjectedCuratedContent(input.scope, input.budgetChars, nextBody).length
  if (attemptedChars > input.budgetChars) {
    throw new CuratedMemoryBudgetError({
      path: relativeToMemoryDir(memoryDir, path),
      budgetChars: input.budgetChars,
      attemptedChars,
      currentChars,
      utilization: input.budgetChars > 0 ? currentChars / input.budgetChars : 1,
      entryKeys: entries.map((entry) => entry.key)
    })
  }

  const dir = dirname(path)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(path, `${nextBody}\n`, 'utf-8')
  return readCuratedMemoryLayer(memoryDir, {
    scope: input.scope,
    budgetChars: input.budgetChars,
    projectPath: input.projectPath
  })!
}

export function appendLongTermMemory(
  longTermMemoryPath: string,
  title: string,
  content: string
): { path: string } {
  const timestamp = new Date().toISOString()
  const block = [`## ${title}`, `- captured_at: ${timestamp}`, '', content.trim(), '']
    .filter(Boolean)
    .join('\n')
  appendFileSync(longTermMemoryPath, `${block}\n`, 'utf-8')
  return { path: longTermMemoryPath }
}

export function readMemorySlice(
  dataDir: string,
  memoryDir: string,
  longTermMemoryPath: string,
  inputPath: string | undefined,
  startLine?: number,
  endLine?: number
): MemoryReadResult | null {
  const resolvedPath = resolveSafeMemoryPath(dataDir, memoryDir, longTermMemoryPath, inputPath)
  if (!resolvedPath) return null
  if (!existsSync(resolvedPath)) return null

  const lines = readFileSync(resolvedPath, 'utf-8').split('\n')
  const totalLines = lines.length
  const start = Math.max(1, startLine ?? 1)
  const end = Math.max(start, Math.min(endLine ?? totalLines, totalLines))
  const content = lines.slice(start - 1, end).join('\n')

  return {
    path: basename(resolvedPath) === 'MEMORY.md'
      ? 'MEMORY.md'
      : normalize(relative(dataDir, resolvedPath)).replaceAll('\\', '/'),
    startLine: start,
    endLine: end,
    totalLines,
    content
  }
}

export function listMarkdownMemoryDocs(
  dataDir: string,
  memoryDir: string,
  longTermMemoryPath: string
): MarkdownMemoryDoc[] {
  const docs: MarkdownMemoryDoc[] = []

  if (existsSync(longTermMemoryPath)) {
    docs.push({
      path: 'MEMORY.md',
      scope: 'global',
      content: readFileSync(longTermMemoryPath, 'utf-8'),
      updatedAt: statSync(longTermMemoryPath).mtime.toISOString()
    })
  }

  if (!existsSync(memoryDir)) return docs

  const stack = [memoryDir]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) continue
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue

      const relToMemory = normalize(relative(memoryDir, fullPath))
      const path = `memory/${relToMemory}`
      const { scope, projectPath, agentFamily } = inferScopeAndProject(relToMemory)
      docs.push({
        path,
        scope,
        projectPath,
        agentFamily,
        content: readFileSync(fullPath, 'utf-8'),
        updatedAt: statSync(fullPath).mtime.toISOString()
      })
    }
  }

  return docs
}

function resolveSafeMemoryPath(
  dataDir: string,
  memoryDir: string,
  longTermMemoryPath: string,
  inputPath: string | undefined
): string | null {
  if (!inputPath || inputPath === 'MEMORY.md') return longTermMemoryPath
  const normalizedInputPath = normalizeInputPath(inputPath)
  if (!normalizedInputPath || normalizedInputPath === 'MEMORY.md') return longTermMemoryPath
  if (isDailyAliasPath(normalizedInputPath)) {
    return join(memoryDir, 'task', `${isoDate()}.md`)
  }
  if (normalizedInputPath.startsWith('/')) return null
  const legacySessionDate = parseLegacySessionDate(normalizedInputPath)
  if (legacySessionDate) {
    return join(memoryDir, 'task', `${legacySessionDate}.md`)
  }

  const candidate = normalize(join(dataDir, normalizedInputPath))
  const normalizedDataDir = normalize(dataDir)
  if (!candidate.startsWith(normalizedDataDir)) return null

  const normalizedMemoryDir = normalize(memoryDir)
  if (!candidate.startsWith(normalizedMemoryDir)) return null
  return candidate
}

function getCuratedMemoryPath(
  memoryDir: string,
  scope: 'global' | 'workspace',
  projectPath?: string
): string {
  if (scope === 'global') return join(memoryDir, 'curated', 'global.md')
  if (!projectPath) {
    throw new Error('Curated workspace memory requires projectPath.')
  }
  const key = Buffer.from(projectPath, 'utf-8').toString('base64url')
  return join(memoryDir, 'curated', 'workspace', key, 'index.md')
}

function renderCuratedHeader(input: {
  scope: 'global' | 'workspace'
  budgetChars: number
  bodyChars: number
  usedChars: number
  entryKeys: string[]
  overBudget: boolean
}): string {
  const utilization = input.budgetChars > 0 ? input.usedChars / input.budgetChars : 1
  return [
    `# Curated ${input.scope === 'global' ? 'Global' : 'Workspace'} Memory`,
    `- budgetChars=${input.budgetChars}`,
    `- usedChars=${input.usedChars}`,
    `- bodyChars=${input.bodyChars}`,
    `- utilization=${Math.round(utilization * 100)}%`,
    utilization >= 0.8 ? '- utilizationWarning=consolidate-or-replace-before-adding' : null,
    input.overBudget ? '- overBudget=true; content omitted from bootstrap injection until consolidated' : null,
    input.entryKeys.length ? `- entries=${input.entryKeys.join(', ')}` : '- entries=0'
  ].filter(Boolean).join('\n')
}

function renderInjectedCuratedContent(
  scope: 'global' | 'workspace',
  budgetChars: number,
  body: string
): string {
  const entryKeys = extractCuratedEntryKeys(body)
  let usedChars = body.length
  let content = ''
  for (let i = 0; i < 4; i += 1) {
    const header = renderCuratedHeader({
      scope,
      budgetChars,
      bodyChars: body.length,
      usedChars,
      entryKeys,
      overBudget: false
    })
    content = [header, '', body].filter(Boolean).join('\n')
    if (content.length === usedChars) break
    usedChars = content.length
  }
  return content
}

function renderCuratedEntry(input: {
  key: string
  note: string
  topic?: string
  sourceRef?: MemorySourceRefInput
}): string {
  const meta = [
    input.topic ? `topic=${encodeMetaValue(input.topic)}` : null,
    input.sourceRef?.kind ? `sourceType=${encodeMetaValue(input.sourceRef.kind)}` : null,
    input.sourceRef?.id ? `sourceId=${encodeMetaValue(input.sourceRef.id)}` : null,
    input.sourceRef?.path ? `sourcePath=${encodeMetaValue(input.sourceRef.path)}` : null,
    Number.isFinite(input.sourceRef?.line) ? `sourceLine=${input.sourceRef?.line}` : null
  ].filter(Boolean).join(' | ')
  return [`## ${input.key}`, meta ? `- ${meta}` : null, input.note].filter(Boolean).join('\n')
}

function parseCuratedEntries(content: string): Array<{ key: string; block: string }> {
  const entries: Array<{ key: string; block: string }> = []
  const lines = content.split('\n')
  let current: string[] = []
  const flush = () => {
    const block = current.join('\n').trim()
    current = []
    if (!block) return
    const key = extractCuratedEntryKey(block)
    if (key) entries.push({ key, block })
  }
  for (const line of lines) {
    if (line.startsWith('## ') && current.length > 0) flush()
    current.push(line)
  }
  flush()
  return entries
}

function extractCuratedEntryKeys(content: string): string[] {
  return parseCuratedEntries(content).map((entry) => entry.key)
}

function extractCuratedEntryKey(block: string): string | null {
  const first = block.split('\n')[0]?.trim()
  if (!first?.startsWith('## ')) return null
  return normalizeCuratedKey(first.slice(3))
}

function normalizeCuratedKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').slice(0, 120)
}

function relativeToMemoryDir(memoryDir: string, path: string): string {
  return `memory/${normalize(relative(memoryDir, path)).replaceAll('\\', '/')}`
}

function isoDate(): string {
  return new Date().toISOString().slice(0, 10)
}

function normalizeInputPath(inputPath: string): string {
  return inputPath.trim().replaceAll('\\', '/')
}

function encodeMetaValue(value: string): string {
  return encodeURIComponent(value.trim())
}

function inferMemoryType(input: DailyMemoryEntryInput, scope: MemoryScope): string {
  const explicit = input.memoryType?.trim()
  if (explicit) return explicit

  const type = input.type?.trim()
  if (type === 'upsert') return 'preference'
  if (type) return type

  switch (scope) {
    case 'preferences':
      return 'preference'
    case 'lessons':
      return 'lesson'
    case 'insights':
      return 'insight'
    case 'collaboration':
      return 'status'
    case 'session':
      return 'session'
    case 'task':
      return 'task'
    case 'global':
    case 'family':
    case 'workspace':
    case 'repo':
    default:
      return 'note'
  }
}

function isDailyAliasPath(inputPath: string | undefined): boolean {
  if (!inputPath) return false
  const normalized = normalizeInputPath(inputPath)
  return normalized === 'daily' || normalized === 'daily.md' || normalized === 'memory/daily.md'
}

function parseLegacySessionDate(inputPath: string): string | null {
  const bareMatch = inputPath.match(/^(\d{4}-\d{2}-\d{2})\.md$/)
  if (bareMatch) return bareMatch[1] || null
  const memoryMatch = inputPath.match(/^memory\/(\d{4}-\d{2}-\d{2})\.md$/)
  if (memoryMatch) return memoryMatch[1] || null
  return null
}

function getScopedMemoryPath(
  memoryDir: string,
  scope: MemoryScope,
  projectPath?: string,
  date?: string,
  agentFamily?: string
): string {
  switch (scope) {
    case 'workspace': {
      if (!projectPath) {
        throw new Error('Scope "workspace" requires projectPath. Pass the absolute path to the repository root.')
      }
      return getProjectScopedMemoryPath(memoryDir, scope, projectPath)
    }
    case 'repo':
      if (!projectPath) {
        throw new Error('Scope "repo" requires projectPath. Pass the absolute path to the repository root.')
      }
      return getProjectScopedMemoryPath(memoryDir, scope, projectPath)
    case 'task':
      return join(memoryDir, 'task', `${date || isoDate()}.md`)
    case 'family':
      if (!agentFamily) {
        throw new Error('Scope "family" requires agentFamily (e.g. claude, antigravity, codex, opencode).')
      }
      return join(memoryDir, 'family', agentFamily, 'index.md')
    case 'preferences':
    case 'insights':
    case 'lessons':
    case 'session':
    case 'collaboration':
      if (!projectPath) return join(memoryDir, 'global', 'index.md')
      return getProjectScopedMemoryPath(memoryDir, scope, projectPath)
    case 'global':
    default:
      return join(memoryDir, 'global', 'index.md')
  }
}

function getProjectScopedMemoryPath(
  memoryDir: string,
  scope: Extract<MemoryScope, 'workspace' | 'repo' | 'preferences' | 'insights' | 'lessons' | 'session' | 'collaboration'>,
  projectPath: string
): string {
  const key = encodeProjectPath(projectPath)
  return join(memoryDir, scope, `${key}.md`)
}

function inferScopeAndProject(relToMemory: string): {
  scope: MemoryScope
  projectPath?: string
  agentFamily?: string
} {
  if (relToMemory === 'global/index.md') return { scope: 'global' }
  if (relToMemory === 'curated/global.md') return { scope: 'global' }
  if (relToMemory.startsWith('curated/workspace/')) {
    const parts = relToMemory.split('/')
    const projectPath = parts[2] ? decodeProjectPathFile(parts[2]) : undefined
    if (projectPath) {
      return {
        scope: 'workspace',
        projectPath
      }
    }
    return { scope: 'workspace' }
  }
  if (relToMemory.startsWith('family/')) {
    const parts = relToMemory.split('/')
    return { scope: 'family', agentFamily: parts[1] }
  }
  if (relToMemory.startsWith('task/')) return { scope: 'task' }
  if (relToMemory.startsWith('workspace/')) {
    const projectPath = decodeProjectPathFile(basename(relToMemory, '.md'))
    if (projectPath) {
      return {
        scope: 'workspace',
        projectPath
      }
    }
    return { scope: 'workspace' }
  }

  for (const scope of PROJECT_PATH_SCOPES.filter((item) => item !== 'workspace')) {
    if (!relToMemory.startsWith(`${scope}/`)) continue
    const projectPath = decodeProjectPathFile(basename(relToMemory, '.md'))
    if (projectPath) {
      return {
        scope,
        projectPath
      }
    }
    if (scope === 'session') return { scope: 'task' }
    return { scope }
  }

  // Legacy fallbacks
  if (relToMemory === 'global.md') return { scope: 'global' }
  if (relToMemory === 'preferences.md' || relToMemory === 'insights.md' || relToMemory === 'lessons.md' || relToMemory === 'collaboration.md') return { scope: 'workspace' }
  if (relToMemory.startsWith('session/')) return { scope: 'task' }
  if (relToMemory.startsWith('repo/')) {
    const projectPath = decodeProjectPathFile(basename(relToMemory, '.md'))
    if (projectPath) {
      return {
        scope: 'repo',
        projectPath
      }
    }
    return { scope: 'repo' }
  }

  if (/^\d{4}-\d{2}-\d{2}\.md$/.test(relToMemory)) {
    return { scope: 'task' }
  }

  return { scope: 'global' }
}

function encodeProjectPath(projectPath: string): string {
  return Buffer.from(projectPath, 'utf-8').toString('base64url')
}

function decodeProjectPathFile(file: string): string | undefined {
  try {
    const decoded = Buffer.from(file, 'base64url').toString('utf-8')
    return encodeProjectPath(decoded) === file ? decoded : undefined
  } catch {
    return undefined
  }
}
