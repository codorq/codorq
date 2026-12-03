import { cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface SnapshotItem {
  name: string
  source: string
  target: string
  status: 'copied' | 'missing'
  type: 'file' | 'dir'
}

export interface SnapshotResult {
  id: string
  path: string
  manifestPath: string
  items: SnapshotItem[]
}

export interface RestoreResult {
  id: string
  path: string
  restored: SnapshotItem[]
  skipped: SnapshotItem[]
  dryRun: boolean
}

export function createSnapshot(input: {
  dataDir: string
  memoryDir: string
  longTermMemoryPath: string
  dbPath: string
  eventsDir: string
  snapshotsDir: string
  namespace: string
  id?: string
  note?: string
}): SnapshotResult {
  const snapshotId = sanitizeSnapshotId(input.id) || isoTimestampId()
  const snapshotPath = join(input.snapshotsDir, snapshotId)
  ensureDir(input.snapshotsDir)
  if (existsSync(snapshotPath)) {
    throw new Error(`Snapshot already exists: ${snapshotPath}`)
  }
  ensureDir(snapshotPath)

  const items = copySnapshotItems(
    [
      { name: 'memory.db', source: input.dbPath, target: join(snapshotPath, 'memory.db') },
      { name: 'MEMORY.md', source: input.longTermMemoryPath, target: join(snapshotPath, 'MEMORY.md') },
      { name: 'memory', source: input.memoryDir, target: join(snapshotPath, 'memory') },
      { name: 'events', source: input.eventsDir, target: join(snapshotPath, 'events') }
    ],
    { force: false }
  )

  const manifest = {
    id: snapshotId,
    timestamp: new Date().toISOString(),
    namespace: input.namespace,
    note: input.note || null,
    dataDir: input.dataDir,
    items: items.map((item) => ({
      name: item.name,
      status: item.status,
      type: item.type
    }))
  }
  const manifestPath = join(snapshotPath, 'manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8')

  return {
    id: snapshotId,
    path: snapshotPath,
    manifestPath,
    items
  }
}

export function restoreSnapshot(input: {
  snapshotIdOrPath: string
  dataDir: string
  memoryDir: string
  longTermMemoryPath: string
  dbPath: string
  eventsDir: string
  snapshotsDir: string
  force?: boolean
  dryRun?: boolean
}): RestoreResult {
  const snapshotPath = resolveSnapshotPath(input.snapshotIdOrPath, input.snapshotsDir)
  const items = [
    { name: 'memory.db', source: join(snapshotPath, 'memory.db'), target: input.dbPath },
    { name: 'MEMORY.md', source: join(snapshotPath, 'MEMORY.md'), target: input.longTermMemoryPath },
    { name: 'memory', source: join(snapshotPath, 'memory'), target: input.memoryDir },
    { name: 'events', source: join(snapshotPath, 'events'), target: input.eventsDir }
  ]

  const restored: SnapshotItem[] = []
  const skipped: SnapshotItem[] = []
  const dryRun = input.dryRun === true

  for (const item of items) {
    if (!existsSync(item.source)) {
      skipped.push({ ...item, status: 'missing', type: 'file' })
      continue
    }
    const type = statSync(item.source).isDirectory() ? 'dir' : 'file'
    if (!dryRun) {
      prepareDestination(item.target, type, input.force === true)
      copyPath(item.source, item.target, type)
    }
    restored.push({ ...item, status: 'copied', type })
  }

  return {
    id: basenameSnapshotId(snapshotPath),
    path: snapshotPath,
    restored,
    skipped,
    dryRun
  }
}

function resolveSnapshotPath(snapshotIdOrPath: string, snapshotsDir: string): string {
  const resolved = resolve(snapshotIdOrPath)
  if (existsSync(resolved)) return resolved
  const candidate = join(snapshotsDir, snapshotIdOrPath)
  if (existsSync(candidate)) return candidate
  throw new Error(`Snapshot not found: ${snapshotIdOrPath}`)
}

function copySnapshotItems(
  items: Array<{ name: string; source: string; target: string }>,
  options: { force: boolean }
): SnapshotItem[] {
  return items.map((item) => {
    if (!existsSync(item.source)) {
      return { ...item, status: 'missing', type: 'file' }
    }
    const type = statSync(item.source).isDirectory() ? 'dir' : 'file'
    copyPath(item.source, item.target, type, options.force)
    return { ...item, status: 'copied', type }
  })
}

function copyPath(source: string, target: string, type: 'file' | 'dir', force = true): void {
  if (type === 'dir') {
    cpSync(source, target, { recursive: true, force })
  } else {
    cpSync(source, target, { force })
  }
}

function prepareDestination(target: string, type: 'file' | 'dir', force: boolean): void {
  if (!existsSync(target)) return
  if (!force) {
    throw new Error(`Destination exists, use --force: ${target}`)
  }
  if (type === 'dir') {
    rmSync(target, { recursive: true, force: true })
  } else {
    rmSync(target, { force: true })
  }
}

function ensureDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true })
  }
}

function isoTimestampId(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function sanitizeSnapshotId(input?: string): string {
  if (!input) return ''
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
}

function basenameSnapshotId(snapshotPath: string): string {
  const parts = snapshotPath.split('/')
  return parts[parts.length - 1] || snapshotPath
}
