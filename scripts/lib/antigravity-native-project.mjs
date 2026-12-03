import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { realpathSync, statSync, readlinkSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'

export function canonicalNativeDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path)) return null
  try {
    const canonical = realpathSync(path)
    return statSync(canonical).isDirectory() ? canonical : null
  } catch { return null }
}

// Read only the proven native client's cwd. Hook cwd, shell PWD, pane focus and
// recent global workspace caches are deliberately not resolution sources.
/**
 * @param {any} payload
 * @param {{ok: boolean, clientPid?: number}} owner
 * @param {{probe?: Function, platform?: string, canonicalDirectory?: Function, readlink?: Function}} [options]
 */
export function resolveNativeAntigravityProject(payload, owner, {
  probe = spawnSync, platform = process.platform, canonicalDirectory = canonicalNativeDirectory,
  readlink = readlinkSync
} = {}) {
  if (!owner?.ok || !Number.isSafeInteger(owner.clientPid) || owner.clientPid <= 1) return { ok: false, reason: 'no_owned_client' }
  const before = nativeAntigravityClientFingerprint(owner, probe)
  if (!before) return { ok: false, reason: 'client_identity_unavailable' }
  let rawCwd = null
  try {
    if (platform === 'linux') rawCwd = readlink(`/proc/${owner.clientPid}/cwd`)
    else if (platform === 'darwin') {
      const result = probe('lsof', ['-a', '-p', String(owner.clientPid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 2000 })
      const lines = String(result.stdout || '').trim().split('\n')
      const paths = lines.filter(line => line.startsWith('n'))
      if (result.status === 0 && lines.filter(line => line.startsWith('p')).length === 1
        && lines[0] === `p${owner.clientPid}` && paths.length === 1) rawCwd = paths[0].slice(1)
    }
  } catch { /* Unreadable client cwd cannot authorize a fallback to hook cwd. */ }
  const clientCwd = canonicalDirectory(rawCwd)
  if (!clientCwd) return { ok: false, reason: 'client_cwd_unavailable' }
  if (nativeAntigravityClientFingerprint(owner, probe) !== before) return { ok: false, reason: 'client_identity_changed' }
  if (payload?.workspacePaths === undefined || (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length === 0)) {
    return { ok: true, projectPath: clientCwd, source: 'client_cwd', clientFingerprint: before }
  }
  if (!Array.isArray(payload.workspacePaths) || payload.workspacePaths.length > 64) return { ok: false, reason: 'invalid_workspace_paths' }
  const candidates = payload.workspacePaths.map(path => canonicalDirectory(path))
  if (candidates.some(path => !path)) return { ok: false, reason: 'invalid_workspace_paths' }
  const matches = [...new Set(candidates)].filter(path => {
    const child = relative(path, clientCwd)
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
  })
  if (matches.length !== 1) return { ok: false, reason: matches.length ? 'ambiguous_workspace_paths' : 'workspace_client_mismatch' }
  return { ok: true, projectPath: matches[0], source: 'workspace_paths', clientFingerprint: before }
}

/** @param {{clientPid?: number}} owner @param {Function} [probe] */
export function nativeAntigravityClientFingerprint(owner, probe = spawnSync) {
  try {
    const result = probe('ps', ['-p', String(owner.clientPid), '-o', 'pid=,ppid=,lstart=,comm='], { encoding: 'utf8', timeout: 2000 })
    const text = String(result.stdout || '').trim()
    const row = /^(\d+)\s+(\d+)\s+\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+\s+(.+)$/.exec(text)
    return result.status === 0 && row && Number(row[1]) === owner.clientPid
      && /^(?:agy|antigravity)(?:\.exe)?$/.test(basename(row[3])) ? createHash('sha256').update(text).digest('hex') : null
  } catch { return null }
}
