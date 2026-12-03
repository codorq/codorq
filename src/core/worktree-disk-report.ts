import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { AGENT_DEFAULT_WORKTREE_NAME, resolveWorkspaceWorkRoots } from './workspace-work-roots.js'

export interface WorktreeRetentionRecord {
  owner: string
  reason: string
  expiresAt: string
  recordedAt?: string
  expired: boolean
}

export interface WorktreeDiskReportEntry {
  path: string
  registered: boolean
  agentId: string | null
  taskDirName: string | null
  taskId: string | null
  taskStatus: string | null
  taskTitle: string | null
  sizeKb: number | null
  head: string | null
  branch: string | null
  lastCommitAt: string | null
  lastCommitSubject: string | null
  reachableFromRef: boolean
  dirty: boolean
  inUse: boolean
  activeTask: boolean
  retained: WorktreeRetentionRecord | null
  safeToRetire: boolean
  blockReasons: string[]
}

export interface EvidenceCampaignReportEntry {
  path: string
  agentId: string
  campaignName: string
  taskId: string | null
  taskStatus: string | null
  sizeKb: number | null
  mtimeIso: string | null
  inUse: boolean
}

export interface WorktreeDiskReport {
  workspaceId: string
  repoPath: string
  worktreesDir: string
  evidenceDir: string
  generatedAt: string
  worktrees: WorktreeDiskReportEntry[]
  evidenceCampaigns: EvidenceCampaignReportEntry[]
  summary: {
    totalWorktrees: number
    totalWorktreesKb: number
    safeToRetireCount: number
    safeToRetireKb: number
    totalEvidenceDirs: number
    totalEvidenceKb: number
    expiredRetentionCount: number
  }
}

export interface WorktreeDiskReportRunners {
  git(cwd: string, args: string[]): { status: number; stdout: string }
  duKb(path: string): number | null
  processCwds(): string[]
  processCommands(): string[]
  processOpenFiles?(targetPath: string): { openPaths: string[]; complete: boolean }
}

export const defaultWorktreeDiskReportRunners: WorktreeDiskReportRunners = {
  git(cwd, args) {
    try {
      const stdout = execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 20_000
      })
      return { status: 0, stdout }
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : -1
      return { status, stdout: '' }
    }
  },
  duKb(path) {
    try {
      const out = execFileSync('du', ['-sk', path], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 20_000
      }).trim()
      const kb = Number.parseInt(out.split(/\s+/)[0] || '', 10)
      return Number.isFinite(kb) ? kb : null
    } catch {
      return null
    }
  },
  processCwds() {
    const res = spawnSync('lsof', ['-nP', '-a', '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000
    })
    if (res.error || res.status !== 0 || (res.stderr && res.stderr.trim().length > 0)) {
      throw new Error(`lsof cwd probe incomplete (status=${res.status ?? 'err'})`)
    }
    return (res.stdout || '').split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1))
  },
  processCommands() {
    const res = spawnSync('ps', ['-axww', '-o', 'pid=,command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000
    })
    if (res.error || res.status !== 0 || (res.stderr && res.stderr.trim().length > 0)) {
      throw new Error(`ps probe incomplete (status=${res.status ?? 'err'})`)
    }
    return (res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
  },
  processOpenFiles(targetPath) {
    const res = spawnSync('lsof', ['-nP', '+D', targetPath, '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000
    })
    // lsof +D exits 0 when matches are found, 1 with empty stderr when no process has open files in targetPath.
    if (res.error || (res.status !== 0 && res.status !== 1) || (res.stderr && res.stderr.trim().length > 0)) {
      return { openPaths: [], complete: false }
    }
    const openPaths = (res.stdout || '').split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1))
    return { openPaths, complete: true }
  }
}

const TERMINAL_TASK_STATUSES = new Set(['done', 'cancelled'])

function safeRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

export function checkWorktreeInUse(
  targetPath: string,
  cwds: string[] | null,
  commands: string[] | null,
  openFilesProbe?: (targetPath: string) => { openPaths: string[]; complete: boolean }
): { inUse: boolean; probeError: boolean } {
  if (cwds === null || commands === null) return { inUse: true, probeError: true }
  const real = safeRealpath(targetPath)
  const prefix = real.endsWith(sep) ? real : `${real}${sep}`
  for (const cwd of cwds) {
    const cwdReal = safeRealpath(cwd)
    if (cwdReal === real || cwdReal.startsWith(prefix)) {
      return { inUse: true, probeError: false }
    }
  }
  for (const cmd of commands) {
    if (cmd.includes(real) || cmd.includes(targetPath)) {
      return { inUse: true, probeError: false }
    }
  }
  if (openFilesProbe) {
    try {
      const openRes = openFilesProbe(real)
      if (!openRes.complete) return { inUse: true, probeError: true }
      for (const p of openRes.openPaths) {
        const pReal = safeRealpath(p)
        if (pReal === real || pReal.startsWith(prefix)) {
          return { inUse: true, probeError: false }
        }
      }
    } catch {
      return { inUse: true, probeError: true }
    }
  }
  return { inUse: false, probeError: false }
}

interface ParsedPorcelainWorktree {
  path: string
  head: string | null
  branch: string | null
}

function parsePorcelainWorktrees(stdout: string): ParsedPorcelainWorktree[] {
  const entries: ParsedPorcelainWorktree[] = []
  let current: ParsedPorcelainWorktree | null = null
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd()
    if (!line) {
      if (current) {
        entries.push(current)
        current = null
      }
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: line.slice('worktree '.length).trim(), head: null, branch: null }
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim() || null
    } else if (current && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim()
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    }
  }
  if (current) entries.push(current)
  return entries
}

export function extractRetentionRecord(metadata: Record<string, unknown> | undefined, nowMs: number): WorktreeRetentionRecord | null {
  if (!metadata || typeof metadata !== 'object') return null
  const raw = metadata.worktreeRetention
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const owner = typeof rec.owner === 'string' ? rec.owner.trim() : ''
  const reason = typeof rec.reason === 'string' ? rec.reason.trim() : ''
  const expiresAt = typeof rec.expiresAt === 'string' ? rec.expiresAt.trim() : ''
  if (!owner || !reason || !expiresAt) return null
  const expMs = Date.parse(expiresAt)
  const expired = Number.isFinite(expMs) ? expMs <= nowMs : false
  return {
    owner,
    reason,
    expiresAt,
    ...(typeof rec.recordedAt === 'string' ? { recordedAt: rec.recordedAt } : {}),
    expired
  }
}

interface TaskMatchInfo {
  id: string
  title: string
  status: string
  metadata: Record<string, unknown>
}

function matchTaskForName(
  dirName: string,
  fullPath: string,
  tasks: TaskMatchInfo[],
  repoPath: string
): TaskMatchInfo | null {
  const realTarget = safeRealpath(fullPath)
  for (const task of tasks) {
    const wt = typeof task.metadata?.worktreePath === 'string' ? task.metadata.worktreePath : ''
    if (wt) {
      const resolved = wt.startsWith('/') ? wt : join(repoPath, wt)
      if (safeRealpath(resolved) === realTarget) return task
    }
  }
  const baseName = dirName.replace(/-c\d+$/, '')
  if (baseName.length >= 6) {
    for (const task of tasks) {
      if (task.id === baseName || task.id.startsWith(baseName)) return task
    }
  }
  const leadingPrefix = dirName.split('-')[0] || ''
  if (leadingPrefix.length >= 6) {
    for (const task of tasks) {
      if (task.id.startsWith(leadingPrefix)) return task
    }
  }
  return null
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export interface WorktreeDiskReportServicePort {
  findWorkspaceAsync(workspaceId: string): Promise<{ id: string; primaryPath?: string | null; metadata?: Record<string, unknown> | null } | null>
  getTaskGraphAsync(listId: string): Promise<{ tasks: Array<{ id: string; title: string; status: string; metadata?: Record<string, unknown> }> }>
}

export async function buildWorktreeDiskReport(
  service: WorktreeDiskReportServicePort,
  options: { workspaceId: string; namespace?: string; nowMs?: number },
  runners: WorktreeDiskReportRunners = defaultWorktreeDiskReportRunners
): Promise<WorktreeDiskReport> {
  const nowMs = options.nowMs ?? Date.now()
  const namespace = options.namespace || 'work'
  const workspace = await service.findWorkspaceAsync(options.workspaceId)
  if (!workspace) {
    throw new Error(`Workspace '${options.workspaceId}' not found`)
  }
  const roots = resolveWorkspaceWorkRoots(workspace)
  const graph = await service.getTaskGraphAsync(`${namespace}::workspace-${workspace.id}`)
  const tasks: TaskMatchInfo[] = graph.tasks.map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    metadata: t.metadata ?? {}
  }))

  let cwds: string[] | null = null
  let commands: string[] | null = null
  try { cwds = runners.processCwds() } catch { cwds = null }
  try { commands = runners.processCommands() } catch { commands = null }

  const repoReal = safeRealpath(roots.repoPath)
  const wtListRes = runners.git(roots.repoPath, ['worktree', 'list', '--porcelain'])
  const porcelain = wtListRes.status === 0 ? parsePorcelainWorktrees(wtListRes.stdout) : []

  const seenPaths = new Set<string>()
  const worktreeCandidates: Array<{ path: string; registered: boolean; head: string | null; branch: string | null }> = []

  for (const entry of porcelain) {
    const real = safeRealpath(entry.path)
    if (real === repoReal) continue
    seenPaths.add(real)
    worktreeCandidates.push({ path: entry.path, registered: true, head: entry.head, branch: entry.branch })
  }

  // Also include unregistered directories under <worktreesDir>/<agentId>/<taskDir>
  if (existsSync(roots.worktreesDir)) {
    for (const agentEntry of safeReaddir(roots.worktreesDir)) {
      const agentDir = join(roots.worktreesDir, agentEntry)
      let st
      try { st = lstatSync(agentDir) } catch { continue }
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      for (const taskEntry of safeReaddir(agentDir)) {
        const candidatePath = join(agentDir, taskEntry)
        let tst
        try { tst = lstatSync(candidatePath) } catch { continue }
        if (!tst.isDirectory() || tst.isSymbolicLink()) continue
        const real = safeRealpath(candidatePath)
        if (!seenPaths.has(real)) {
          seenPaths.add(real)
          worktreeCandidates.push({ path: candidatePath, registered: false, head: null, branch: null })
        }
      }
    }
  }

  const worktreesDirReal = safeRealpath(roots.worktreesDir)
  const worktrees: WorktreeDiskReportEntry[] = []

  for (const candidate of worktreeCandidates) {
    const wtReal = safeRealpath(candidate.path)
    let agentId: string | null = null
    let taskDirName: string | null = null
    const rel = relative(worktreesDirReal, wtReal)
    if (rel && !rel.startsWith('..') && !rel.startsWith(sep)) {
      const parts = rel.split(sep).filter(Boolean)
      if (parts.length >= 2) {
        agentId = parts[0]
        taskDirName = parts[1]
      }
    } else {
      taskDirName = basename(wtReal)
    }

    const matchedTask = taskDirName
      ? matchTaskForName(taskDirName, candidate.path, tasks, roots.repoPath)
      : null
    const isAgentDefault = taskDirName === AGENT_DEFAULT_WORKTREE_NAME

    const statusRes = existsSync(candidate.path)
      ? runners.git(candidate.path, ['status', '--porcelain', '--ignore-submodules'])
      : { status: -1, stdout: '' }
    const dirty = statusRes.status !== 0 || statusRes.stdout.trim().length > 0

    let head = candidate.head
    if (!head && existsSync(candidate.path)) {
      const headRes = runners.git(candidate.path, ['rev-parse', '--verify', 'HEAD'])
      if (headRes.status === 0 && headRes.stdout.trim()) head = headRes.stdout.trim()
    }

    let branch = candidate.branch
    if (!branch && existsSync(candidate.path)) {
      const brRes = runners.git(candidate.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      if (brRes.status === 0 && brRes.stdout.trim()) branch = brRes.stdout.trim()
    }

    let lastCommitAt: string | null = null
    let lastCommitSubject: string | null = null
    if (head && existsSync(candidate.path)) {
      const logRes = runners.git(candidate.path, ['log', '-1', '--format=%cI%n%s', head])
      if (logRes.status === 0 && logRes.stdout.trim()) {
        const lines = logRes.stdout.split('\n')
        lastCommitAt = lines[0]?.trim() || null
        lastCommitSubject = lines[1]?.trim() || null
      }
    }

    let reachableFromRef = false
    if (head) {
      const refRes = runners.git(roots.repoPath, ['for-each-ref', '--contains', head])
      reachableFromRef = refRes.status === 0 && refRes.stdout.trim().length > 0
    }

    const usage = checkWorktreeInUse(candidate.path, cwds, commands, runners.processOpenFiles)
    const activeTask = matchedTask !== null && !TERMINAL_TASK_STATUSES.has(matchedTask.status)
    const retained = matchedTask ? extractRetentionRecord(matchedTask.metadata, nowMs) : null

    const blockReasons: string[] = []
    if (isAgentDefault) blockReasons.push('agent_default_worktree')
    if (dirty) blockReasons.push(statusRes.status !== 0 ? 'git_status_unreadable' : 'dirty_uncommitted_changes')
    if (usage.inUse) blockReasons.push(usage.probeError ? 'process_probe_failed' : 'in_use_by_live_process')
    if (!reachableFromRef) blockReasons.push('head_unreachable_from_any_ref')
    if (activeTask) blockReasons.push(`active_task:${matchedTask?.status}`)
    if (retained && !retained.expired) blockReasons.push(`retained_until:${retained.expiresAt}`)

    const safeToRetire = blockReasons.length === 0
    const sizeKb = existsSync(candidate.path) ? runners.duKb(candidate.path) : null

    worktrees.push({
      path: candidate.path,
      registered: candidate.registered,
      agentId,
      taskDirName,
      taskId: matchedTask?.id ?? null,
      taskStatus: matchedTask?.status ?? null,
      taskTitle: matchedTask?.title ?? null,
      sizeKb,
      head,
      branch,
      lastCommitAt,
      lastCommitSubject,
      reachableFromRef,
      dirty,
      inUse: usage.inUse,
      activeTask,
      retained,
      safeToRetire,
      blockReasons
    })
  }

  const evidenceCampaigns: EvidenceCampaignReportEntry[] = []
  if (existsSync(roots.evidenceDir)) {
    for (const agentEntry of safeReaddir(roots.evidenceDir)) {
      const agentDir = join(roots.evidenceDir, agentEntry)
      let st
      try { st = lstatSync(agentDir) } catch { continue }
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      for (const campaignName of safeReaddir(agentDir)) {
        const campaignPath = join(agentDir, campaignName)
        let cst
        try { cst = lstatSync(campaignPath) } catch { continue }
        if (!cst.isDirectory() || cst.isSymbolicLink()) continue
        const childDirs = safeReaddir(campaignPath).filter((child) => {
          try {
            const stChild = lstatSync(join(campaignPath, child))
            return stChild.isDirectory() && !stChild.isSymbolicLink()
          } catch { return false }
        })
        const targets = childDirs.length > 0
          ? childDirs.map((runName) => ({ path: join(campaignPath, runName), label: `${campaignName}/${runName}` }))
          : [{ path: campaignPath, label: campaignName }]
        const matchedTask = matchTaskForName(campaignName, campaignPath, tasks, roots.repoPath)
        for (const target of targets) {
          const usage = checkWorktreeInUse(target.path, cwds, commands, runners.processOpenFiles)
          let mtimeIso: string | null = null
          try { mtimeIso = statSync(target.path).mtime.toISOString() } catch { /* ignore */ }
          evidenceCampaigns.push({
            path: target.path,
            agentId: agentEntry,
            campaignName: target.label,
            taskId: matchedTask?.id ?? null,
            taskStatus: matchedTask?.status ?? null,
            sizeKb: runners.duKb(target.path),
            mtimeIso,
            inUse: usage.inUse
          })
        }
      }
    }
  }

  const totalWorktreesKb = worktrees.reduce((sum, w) => sum + (w.sizeKb ?? 0), 0)
  const safeEntries = worktrees.filter((w) => w.safeToRetire)
  const safeToRetireKb = safeEntries.reduce((sum, w) => sum + (w.sizeKb ?? 0), 0)
  const totalEvidenceKb = evidenceCampaigns.reduce((sum, e) => sum + (e.sizeKb ?? 0), 0)
  const expiredRetentionCount = worktrees.filter((w) => w.retained?.expired).length

  return {
    workspaceId: workspace.id,
    repoPath: roots.repoPath,
    worktreesDir: roots.worktreesDir,
    evidenceDir: roots.evidenceDir,
    generatedAt: new Date(nowMs).toISOString(),
    worktrees,
    evidenceCampaigns,
    summary: {
      totalWorktrees: worktrees.length,
      totalWorktreesKb,
      safeToRetireCount: safeEntries.length,
      safeToRetireKb,
      totalEvidenceDirs: evidenceCampaigns.length,
      totalEvidenceKb,
      expiredRetentionCount
    }
  }
}
