import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { sanitize } from './capture-hook.mjs'

export const NOTIFY_GATE_REASONS = new Set([
  'missing_pane_evidence',
  'shared_app_server_daemon',
  'presence_script_missing',
  'presence_child_refused',
  'presence_child_timed_out',
  'presence_child_signaled',
  'presence_child_unparseable',
  'presence_child_spawn_error',
  'presence_child_ok'
])

export const ALLOWLISTED_STAGES = new Set([
  'pane_gate',
  'presence_child'
])

export const ALLOWLISTED_STATUSES = new Set([
  'ok',
  'skipped',
  'failed',
  'refused',
  'timed_out'
])

export function token(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:%-]{1,128}$/.test(value) ? value : null
}

export function safeFingerprint(value) {
  if (typeof value !== 'string' || !value) return null
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

export function resolveRootOrigin(env = process.env) {
  return typeof env?.CODORQ_CHANNEL_STATE_DIR === 'string' && env.CODORQ_CHANNEL_STATE_DIR.length > 0
    ? 'override'
    : 'default'
}

export function resolveNotifyReceiptDir(stateDir, env = process.env) {
  if (typeof env?.CODORQ_NOTIFY_RECEIPT_DIR === 'string' && env.CODORQ_NOTIFY_RECEIPT_DIR.trim()) {
    return env.CODORQ_NOTIFY_RECEIPT_DIR.trim()
  }
  const base = stateDir && typeof stateDir === 'string' && stateDir.trim() ? dirname(stateDir) : ''
  return base ? join(base, 'notify-gate') : join(process.cwd(), 'notify-gate')
}

export function resolveSourceFingerprint(sourcePath) {
  try {
    if (!sourcePath || !existsSync(sourcePath)) return null
    return safeFingerprint(readFileSync(sourcePath, 'utf-8'))
  } catch {
    return null
  }
}

export function classifyPresenceChildResult(result) {
  if (!result || typeof result !== 'object') {
    return {
      status: 'failed',
      reason: 'presence_child_spawn_error',
      childExitCode: null,
      childSignal: null
    }
  }
  if (result.error) {
    const isTimeout = result.error.code === 'ETIMEDOUT'
    return {
      status: isTimeout ? 'timed_out' : 'failed',
      reason: isTimeout ? 'presence_child_timed_out' : 'presence_child_spawn_error',
      childExitCode: null,
      childSignal: null
    }
  }
  if (result.signal) {
    return {
      status: 'failed',
      reason: 'presence_child_signaled',
      childExitCode: null,
      childSignal: String(result.signal)
    }
  }
  const exitCode = typeof result.status === 'number' ? result.status : null
  if (exitCode !== 0) {
    return {
      status: 'refused',
      reason: 'presence_child_refused',
      childExitCode: exitCode,
      childSignal: null
    }
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout.trim() : ''
  if (stdout.length > 0) {
    try {
      const parsed = JSON.parse(stdout)
      if (parsed && typeof parsed === 'object' && parsed.ok === false) {
        return {
          status: 'refused',
          reason: 'presence_child_refused',
          childExitCode: exitCode,
          childSignal: null
        }
      }
    } catch {
      return {
        status: 'failed',
        reason: 'presence_child_unparseable',
        childExitCode: exitCode,
        childSignal: null
      }
    }
  }
  return {
    status: 'ok',
    reason: 'presence_child_ok',
    childExitCode: 0,
    childSignal: null
  }
}

export function buildNotifyGateReceipt({
  stage,
  status,
  reason,
  primaryPaneId,
  stateDir,
  sessionId,
  rootOrigin,
  sourceFingerprint,
  childResult,
  at
}) {
  const normalizedStage = ALLOWLISTED_STAGES.has(stage) ? stage : 'pane_gate'
  const normalizedStatus = ALLOWLISTED_STATUSES.has(status) ? status : 'failed'
  const normalizedReason = reason == null ? null : (NOTIFY_GATE_REASONS.has(reason) ? reason : 'unrecognized')
  return {
    trigger: 'codex_notify_gate',
    at: typeof at === 'string' ? at : new Date().toISOString(),
    stage: normalizedStage,
    status: normalizedStatus,
    reason: normalizedReason,
    primaryPaneId: token(primaryPaneId),
    rootOrigin: rootOrigin === 'override' ? 'override' : 'default',
    stateRootFingerprint: safeFingerprint(stateDir),
    sourceFingerprint: token(sourceFingerprint),
    sessionId: token(sessionId),
    childExitCode: Number.isInteger(childResult?.childExitCode) ? childResult.childExitCode : null,
    childSignal: token(childResult?.childSignal)
  }
}

export function assertSafeReceiptDir(receiptDir, {
  lstatSyncFn = lstatSync,
  mkdirSyncFn = mkdirSync,
  chmodSyncFn = chmodSync,
  platform = process.platform,
  getuidFn = () => (typeof process.getuid === 'function' ? process.getuid() : null)
} = {}) {
  if (!receiptDir || typeof receiptDir !== 'string') {
    return { ok: false, error: 'receipt_dir_missing' }
  }

  let stat = null
  try {
    stat = lstatSyncFn(receiptDir)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, error: 'receipt_dir_stat_failed' }
    }
  }

  if (!stat) {
    try {
      mkdirSyncFn(receiptDir, { recursive: true, mode: 0o700 })
      stat = lstatSyncFn(receiptDir)
    } catch {
      return { ok: false, error: 'receipt_dir_mkdir_failed' }
    }
  }

  if (!stat) {
    return { ok: false, error: 'receipt_dir_mkdir_failed' }
  }

  const isLink = typeof stat.isSymbolicLink === 'function' ? stat.isSymbolicLink() : Boolean(stat.isSymbolicLink)
  if (isLink) {
    return { ok: false, error: 'receipt_dir_symlink' }
  }

  const isDir = typeof stat.isDirectory === 'function' ? stat.isDirectory() : Boolean(stat.isDirectory)
  if (!isDir) {
    return { ok: false, error: 'receipt_dir_not_directory' }
  }

  if (platform !== 'win32') {
    const currentUid = getuidFn()
    if (currentUid !== null && typeof stat.uid === 'number' && stat.uid !== currentUid) {
      return { ok: false, error: 'receipt_dir_foreign_owner' }
    }
    if (typeof stat.mode === 'number' && (stat.mode & 0o077) !== 0) {
      try {
        chmodSyncFn(receiptDir, 0o700)
        const tightened = lstatSyncFn(receiptDir)
        if (typeof tightened?.mode === 'number' && (tightened.mode & 0o077) !== 0) {
          return { ok: false, error: 'receipt_dir_nonprivate_permissions' }
        }
      } catch {
        return { ok: false, error: 'receipt_dir_nonprivate_permissions' }
      }
    }
  }

  return { ok: true }
}

export function assertSafeReceiptTarget(targetPath, {
  lstatSyncFn = lstatSync,
  platform = process.platform,
  getuidFn = () => (typeof process.getuid === 'function' ? process.getuid() : null)
} = {}) {
  let stat = null
  try {
    stat = lstatSyncFn(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, exists: false }
    }
    return { ok: false, error: 'target_stat_failed' }
  }

  const isLink = typeof stat.isSymbolicLink === 'function' ? stat.isSymbolicLink() : Boolean(stat.isSymbolicLink)
  if (isLink) {
    return { ok: false, error: 'target_is_symlink' }
  }

  const isReg = typeof stat.isFile === 'function' ? stat.isFile() : Boolean(stat.isFile)
  if (!isReg) {
    return { ok: false, error: 'target_not_regular_file' }
  }

  if (typeof stat.nlink === 'number' && stat.nlink > 1) {
    return { ok: false, error: 'hardlink_target' }
  }

  if (platform !== 'win32') {
    const currentUid = getuidFn()
    if (currentUid !== null && typeof stat.uid === 'number' && stat.uid !== currentUid) {
      return { ok: false, error: 'foreign_owner' }
    }
    if (typeof stat.mode === 'number' && (stat.mode & 0o077) !== 0) {
      return { ok: false, error: 'target_nonprivate_permissions' }
    }
  }

  return { ok: true, exists: true }
}

export function writePrivateReceiptFile(targetPath, serialized, {
  writeFileSyncFn = writeFileSync,
  renameSyncFn = renameSync,
  unlinkSyncFn = unlinkSync,
  chmodSyncFn = chmodSync,
  lstatSyncFn = lstatSync,
  platform = process.platform,
  getuidFn = () => (typeof process.getuid === 'function' ? process.getuid() : null)
} = {}) {
  const targetCheck = assertSafeReceiptTarget(targetPath, { lstatSyncFn, platform, getuidFn })
  if (!targetCheck.ok) return targetCheck

  const dir = dirname(targetPath)
  const rand = randomBytes(6).toString('hex')
  const tempPath = join(dir, `.tmp-${process.pid || 'p'}-${Date.now()}-${rand}.receipt`)

  try {
    writeFileSyncFn(tempPath, serialized, { mode: 0o600, flag: 'wx' })

    const tempStat = lstatSyncFn(tempPath)
    const isLink = typeof tempStat.isSymbolicLink === 'function' ? tempStat.isSymbolicLink() : Boolean(tempStat.isSymbolicLink)
    const isReg = typeof tempStat.isFile === 'function' ? tempStat.isFile() : Boolean(tempStat.isFile)
    if (isLink || !isReg) {
      try { unlinkSyncFn(tempPath) } catch {}
      return { ok: false, error: 'temp_not_regular_file' }
    }

    if (platform !== 'win32') {
      const currentUid = getuidFn()
      if (currentUid !== null && typeof tempStat.uid === 'number' && tempStat.uid !== currentUid) {
        try { unlinkSyncFn(tempPath) } catch {}
        return { ok: false, error: 'temp_foreign_owner' }
      }
      if (typeof tempStat.mode === 'number' && (tempStat.mode & 0o777) !== 0o600) {
        try { chmodSyncFn(tempPath, 0o600) } catch {}
      }
    }

    renameSyncFn(tempPath, targetPath)
    return { ok: true, path: targetPath }
  } catch (err) {
    try { unlinkSyncFn(tempPath) } catch {}
    return { ok: false, error: 'write_failed', detail: err?.message }
  }
}

export function writeNotifyGateReceipt(receipt, {
  receiptDir,
  sessionId,
  writeFileSyncFn = writeFileSync,
  mkdirSyncFn = mkdirSync,
  lstatSyncFn = lstatSync,
  chmodSyncFn = chmodSync,
  renameSyncFn = renameSync,
  unlinkSyncFn = unlinkSync,
  platform = process.platform,
  getuidFn = () => (typeof process.getuid === 'function' ? process.getuid() : null)
} = {}) {
  try {
    const dirCheck = assertSafeReceiptDir(receiptDir, {
      lstatSyncFn,
      mkdirSyncFn,
      chmodSyncFn,
      platform,
      getuidFn
    })
    if (!dirCheck.ok) return dirCheck

    const serialized = JSON.stringify(receipt, null, 2) + '\n'
    const writtenPaths = []

    const lastPath = join(receiptDir, 'codex-notify-gate-last.json')
    const lastResult = writePrivateReceiptFile(lastPath, serialized, {
      writeFileSyncFn,
      renameSyncFn,
      unlinkSyncFn,
      chmodSyncFn,
      lstatSyncFn,
      platform,
      getuidFn
    })
    if (!lastResult.ok) return lastResult
    writtenPaths.push(lastPath)

    if (sessionId) {
      const sanitized = sanitize(sessionId)
      if (sanitized) {
        const sessionPath = join(receiptDir, `codex-${sanitized}.notify-gate.json`)
        const sessionResult = writePrivateReceiptFile(sessionPath, serialized, {
          writeFileSyncFn,
          renameSyncFn,
          unlinkSyncFn,
          chmodSyncFn,
          lstatSyncFn,
          platform,
          getuidFn
        })
        if (!sessionResult.ok) return sessionResult
        writtenPaths.push(sessionPath)
      }
    }

    return { ok: true, paths: writtenPaths }
  } catch (err) {
    return { ok: false, error: 'write_failed', detail: err?.message }
  }
}
