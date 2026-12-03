import { execFileSync } from 'node:child_process'
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { relative, isAbsolute, basename } from 'node:path'
import { readProviderProcess, selectProviderProcessPid } from '../../scripts/lib/provider-process.mjs'
import type { PaneProcessLister, TmuxRunner } from '../terminal/tmux-orchestrator.js'

// These adapters are internal process evidence, never caller-supplied tool arguments.
export interface ContextResetOpenFile { path: string; device: number; inode: number }

export function readContextResetOpenFiles(pid: number): readonly ContextResetOpenFile[] {
  const output = execFileSync('lsof', ['-nP', '-a', '-p', String(pid), '-FpfinD'], {
    encoding: 'utf8', timeout: 2000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'ignore']
  })
  return parseContextResetOpenFiles(output, pid)
}

export function parseContextResetOpenFiles(output: string, pid: number): readonly ContextResetOpenFile[] {
  if (Buffer.byteLength(output) > 256 * 1024) throw new Error('open_files_output_limit')
  const lines = output.trimEnd().split('\n')
  if (lines[0] !== `p${pid}` || lines.some(line => line.startsWith('p') && line !== `p${pid}`)) throw new Error('unverified_open_files')
  const files: ContextResetOpenFile[] = []
  let file: { fd?: string; path?: string; device?: number; inode?: number } = {}
  const flush = () => {
    if (file.fd && /^\d+$/.test(file.fd) && file.path && Number.isSafeInteger(file.device) && Number.isSafeInteger(file.inode)) {
      files.push({ path: file.path, device: file.device!, inode: file.inode! })
    }
  }
  for (const line of lines.slice(1)) {
    if (line[0] === 'f') { flush(); file = { fd: line.slice(1) } }
    if (line[0] === 'n') file.path = line.slice(1)
    if (line[0] === 'D') file.device = Number(line.slice(1))
    if (line[0] === 'i') file.inode = Number(line.slice(1))
  }
  flush()
  return files
}

export function readContextResetProcessStart(pid: number): string | null {
  return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', timeout: 1000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore']
  }).trim() || null
}

export interface CodexResetSourceProof {
  nativeSessionId: string
  path: string
  device: number
  inode: number
  size: number
  generation: string
}

// Prove ownership independently of notifier IDs, filenames and retained native aliases.
// The recorded owner may be the Node Codex launcher; only its single direct Codex
// binary child may supply open-file evidence. Tools/nested sessions are never searched.
export function proveCodexResetSource(input: {
  paneId: string
  ownerPid: number | undefined
  ownerStartedAt: string | undefined
  sourcePath?: string
  // Internal observer discovery only: resume arguments name the starting conversation,
  // while renewed unique open-file custody can prove the current resumed rollout.
  currentProcessRollout?: boolean
  // Usage observation only: Codex can keep an internal guardian transcript open beside the
  // primary conversation. Reset/input callers retain the strict single-open-rollout contract.
  ignoreGuardianRollouts?: boolean
  sessionsRoot: string
}, deps: {
  tmuxRunner: TmuxRunner
  processLister: PaneProcessLister
  processStartTimeReader: (pid: number) => string | null
  openFiles: (pid: number) => readonly ContextResetOpenFile[]
}): CodexResetSourceProof | null {
  try {
    if (!input.ownerPid || !input.ownerStartedAt) return null
    const pane = deps.tmuxRunner(['display-message', '-p', '-t', input.paneId, '#{pane_pid}'])
    const panePid = Number(pane.stdout.trim())
    if (pane.status !== 0 || pane.error || !Number.isInteger(panePid) || panePid <= 1) return null
    const rows = [...deps.processLister(panePid)]
    if (new Set(rows.map(row => row.pid)).size !== rows.length) return null
    const ownerPid = selectProviderProcessPid(panePid, rows, { family: 'codex' })
    if (!ownerPid || ownerPid !== input.ownerPid) return null
    const start = (pid: number) => {
      const value = deps.processStartTimeReader(pid)
      const ms = value ? Date.parse(value) : NaN
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null
    }
    const ownerStart = start(ownerPid)
    if (ownerStart !== input.ownerStartedAt) return null
    const owner = rows.find(row => row.pid === ownerPid)!
    const launcher = /^(?:\S*\/)?(?:node|nodejs|bun)\s/.test(owner.command)
    let provider = owner
    if (launcher) {
      const children = rows.filter(row => row.ppid === ownerPid && readProviderProcess(row.command)?.family === 'codex')
      if (children.length !== 1 || /^(?:\S*\/)?(?:node|nodejs|bun)\s/.test(children[0].command)) return null
      provider = children[0]
    }
    const providerStart = start(provider.pid)
    if (!providerStart) return null
    const root = realpathSync(input.sessionsRoot)
    const inRoot = (path: string) => {
      const rel = relative(root, path)
      return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
    }
    const requestedPath = input.sourcePath ? realpathSync(input.sourcePath) : null
    if (requestedPath && !inRoot(requestedPath)) return null
    if (!requestedPath && !input.currentProcessRollout) return null
    const candidates = new Map<string, ContextResetOpenFile>()
    for (const file of deps.openFiles(provider.pid)) {
      if (!/^rollout-.*\.jsonl$/.test(basename(file.path))) continue
      const actual = realpathSync(file.path)
      if (inRoot(actual)) {
        const previous = candidates.get(actual)
        if (previous && (previous.device !== file.device || previous.inode !== file.inode)) return null
        candidates.set(actual, file)
      }
    }
    if (input.ignoreGuardianRollouts) {
      if (!input.currentProcessRollout || requestedPath || candidates.size > 8) return null
      for (const [candidatePath, owned] of candidates) {
        const candidateFd = openSync(candidatePath, 'r')
        try {
          const stat = fstatSync(candidateFd)
          if (!stat.isFile() || owned.device !== stat.dev || owned.inode !== stat.ino) return null
          const head = Buffer.alloc(Math.min(stat.size, 65536))
          const length = readSync(candidateFd, head, 0, head.length, 0)
          const text = head.subarray(0, length).toString('utf8')
          if (!text.includes('\n')) return null
          const first = JSON.parse(text.split('\n')[0])
          const id = first.payload?.id ?? first.payload?.session_id
          if (first.type !== 'session_meta' || typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) return null
          // Exclude only the exact provider-authored classification seen in installed Codex.
          // Unknown subagents and two possible primary conversations remain ambiguous.
          if (first.payload?.source?.subagent?.other === 'guardian') candidates.delete(candidatePath)
        } finally { closeSync(candidateFd) }
      }
    }
    if (candidates.size !== 1) return null
    const path = requestedPath ?? candidates.keys().next().value!
    if (!candidates.has(path)) return null
    const fd = openSync(path, 'r')
    try {
      const stat = fstatSync(fd)
      const owned = candidates.get(path)!
      if (!stat.isFile() || owned.device !== stat.dev || owned.inode !== stat.ino) return null
      const head = Buffer.alloc(Math.min(stat.size, 65536))
      const length = readSync(fd, head, 0, head.length, 0)
      const text = head.subarray(0, length).toString('utf8')
      if (!text.includes('\n')) return null
      const first = JSON.parse(text.split('\n')[0])
      const nativeSessionId = first.payload?.id ?? first.payload?.session_id
      if (first.type !== 'session_meta' || typeof nativeSessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(nativeSessionId)) return null
      if (input.ignoreGuardianRollouts && first.payload?.source?.subagent != null) return null
      const flag = readProviderProcess(provider.command)?.nativeSessionId
      if (flag && flag !== nativeSessionId && !input.currentProcessRollout) return null
      const afterPane = deps.tmuxRunner(['display-message', '-p', '-t', input.paneId, '#{pane_pid}'])
      const afterRows = [...deps.processLister(panePid)]
      const unchanged = (pid: number) => {
        const before = rows.find(row => row.pid === pid)
        const after = afterRows.filter(row => row.pid === pid)
        return before && after.length === 1 && before.ppid === after[0].ppid && before.command === after[0].command
      }
      if (afterPane.status !== 0 || afterPane.error || Number(afterPane.stdout.trim()) !== panePid ||
        selectProviderProcessPid(panePid, afterRows, { family: 'codex' }) !== ownerPid ||
        !unchanged(ownerPid) || !unchanged(provider.pid) || start(ownerPid) !== ownerStart || start(provider.pid) !== providerStart) return null
      if (launcher) {
        const afterChildren = afterRows.filter(row => row.ppid === ownerPid && readProviderProcess(row.command)?.family === 'codex')
        if (afterChildren.length !== 1 || afterChildren[0].pid !== provider.pid) return null
      }
      return { nativeSessionId, path, device: stat.dev, inode: stat.ino, size: stat.size,
        generation: JSON.stringify([panePid, ownerPid, ownerStart, owner.command, provider.pid, providerStart, provider.command]) }
    } finally { closeSync(fd) }
  } catch { return null }
}

export function sameCodexResetSource(a: CodexResetSourceProof, b: CodexResetSourceProof | null): boolean {
  return Boolean(b && a.generation === b.generation && a.path === b.path && a.device === b.device &&
    a.inode === b.inode && a.nativeSessionId === b.nativeSessionId && b.size >= a.size)
}
