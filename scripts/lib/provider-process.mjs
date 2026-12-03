// Executable provenance, not a substring search: tool arguments, titles and a generic Node
// process cannot establish which provider owns a pane. A missing native id stays unknown;
// an explicit conflicting resume/session id always refuses the association.
export function readProviderProcess(command) {
  if (typeof command !== 'string' || !command.trim()) return null
  const words = [...command.matchAll(/"([^"\n]*)"|'([^'\n]*)'|([^\s]+)/g)].map(m => m[1] ?? m[2] ?? m[3])
  if (!words.length) return null
  const base = value => value.split('/').pop().toLowerCase()
  let executable = words[0]
  let offset = 1
  if (['node', 'nodejs', 'bun'].includes(base(executable))) {
    // Do not interpret eval payloads or arbitrary flags as a provider launcher.
    if (!words[1] || words[1].startsWith('-')) return null
    executable = words[1]
    offset = 2
  }
  const name = base(executable)
  let family = ({ codex: 'codex', claude: 'claude', agy: 'antigravity', antigravity: 'antigravity', gemini: 'antigravity', opencode: 'opencode' })[name]
  if (!family && /\/@openai\/codex\/bin\/codex\.js$/.test(executable)) family = 'codex'
  if (!family && /\/@anthropic-ai\/claude-code\/cli\.js$/.test(executable)) family = 'claude'
  if (!family && /\/@google\/gemini-cli\/dist\/index\.js$/.test(executable)) family = 'antigravity'
  if (!family) return null
  let nativeSessionId = null
  const args = words.slice(offset)
  const flags = family === 'opencode' ? ['--session', '-s'] : ['--session-id', '--resume']
  for (let i = 0; i < args.length; i++) {
    const flag = flags.find(flag => args[i] === flag || args[i].startsWith(flag+'='))
    const value = flag ? (args[i].includes('=') ? args[i].slice(flag.length+1) : args[i+1])
      : family === 'codex' && args[i] === 'resume' ? args[i+1] : null
    if (value && !value.startsWith('-')) {
      if (nativeSessionId && nativeSessionId !== value) return null
      nativeSessionId = value
    }
  }
  return { family, nativeSessionId }
}

/** @param {string} family */
function normalizedFamily(family) { return family === 'gemini' ? 'antigravity' : family }

/**
 * @param {number} panePid
 * @param {Array<{pid: number, ppid: number, command: string}>} processes
 * @param {{family: string, nativeSessionId?: string}} expected
 * @returns {number | undefined}
 */
export function selectProviderProcessPid(panePid, processes, expected) {
  const byPid = new Map(processes.map(row => [row.pid, row]))
  if (!byPid.has(panePid)) return undefined
  const children = new Map()
  for (const row of processes) children.set(row.ppid, [...(children.get(row.ppid) || []), row.pid])
  const pending = [panePid]
  const seen = new Set()
  const owners = []
  while (pending.length) {
    const pid = pending.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    const row = byPid.get(pid)
    const provider = row && readProviderProcess(row.command)
    if (provider) {
      owners.push({ pid, ...provider })
      // A provider's tools or nested providers cannot become this pane's independent owner.
      continue
    }
    pending.push(...(children.get(pid) || []))
  }
  if (owners.length !== 1) return undefined
  const owner = owners[0]
  if (owner.family !== normalizedFamily(expected.family)) return undefined
  // Only an explicitly native ID may constrain CLI arguments. A runtime session ID
  // carries no native conversation identity, including during pane-bound registration.
  const native = expected.nativeSessionId
  if (owner.nativeSessionId && native && owner.nativeSessionId !== native) return undefined
  return owner.pid
}

/**
 * @param {number} pid
 * @param {{family: string, nativeSessionId?: string, unwrapShellWrapper?: boolean, maxWrapperHops?: number}} expected
 * @param {{spawnSync: Function, psBin?: string}} deps
 * @returns {{status: 'verified' | 'mismatch' | 'unknown', nativeSessionId?: string | null, resolvedPid?: number, reason?: string}}
 */
export function probeProviderProcess(pid, expected, { spawnSync, psBin = 'ps' }) {
  try {
    const probe = spawnSync(psBin, ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8', timeout: 2000 })
    if (probe.error) {
      const timedOut = probe.error.code === 'ETIMEDOUT'
      return { status: 'unknown', reason: timedOut ? 'ps_timeout' : `ps_unavailable:${probe.error.code || 'error'}` }
    }
    if (probe.signal) return { status: 'unknown', reason: probe.signal === 'SIGTERM' ? 'ps_timeout' : `ps_signal:${probe.signal}` }
    if (probe.status !== 0) return { status: 'unknown', reason: `process_not_listed:ps_exit_${probe.status}` }
    const command = String(probe.stdout || '').trim()
    const provider = readProviderProcess(command)
    if (!provider) {
      const hops = expected.maxWrapperHops ?? 2
      if (expected.unwrapShellWrapper && hops > 0 && isHookShellWrapper(command)) {
        const parent = spawnSync(psBin, ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf-8', timeout: 2000 })
        if (parent.error || parent.signal || parent.status !== 0) {
          return { status: 'unknown', reason: 'wrapper_parent_unavailable' }
        }
        const parentPid = Number.parseInt(String(parent.stdout || '').trim(), 10)
        if (!Number.isInteger(parentPid) || parentPid <= 1 || parentPid === pid) {
          return { status: 'unknown', reason: 'wrapper_parent_unavailable' }
        }
        return probeProviderProcess(parentPid, { ...expected, maxWrapperHops: hops - 1 }, { spawnSync, psBin })
      }
      return { status: 'unknown', reason: `unrecognised_executable:${executableLabel(command)}` }
    }
    if (provider.family !== normalizedFamily(expected.family)) return { status: 'mismatch', reason: `provider_family:${provider.family}` }
    if (provider.nativeSessionId && expected.nativeSessionId && provider.nativeSessionId !== expected.nativeSessionId) {
      return { status: 'mismatch', reason: 'native_session_mismatch' }
    }
    return { status: 'verified', nativeSessionId: provider.nativeSessionId, resolvedPid: pid }
  } catch { return { status: 'unknown', reason: 'probe_failed' } }
}

function isHookShellWrapper(command) {
  if (typeof command !== 'string' || !command.trim()) return false
  const words = [...command.matchAll(/"([^"\n]*)"|'([^'\n]*)'|([^\s]+)/g)].map(m => m[1] ?? m[2] ?? m[3])
  if (words.length < 3) return false
  const shell = words[0].split('/').pop().toLowerCase()
  if (!['sh', 'dash', 'bash', 'ash'].includes(shell)) return false
  for (let i = 1; i < words.length - 1; i++) {
    const arg = words[i]
    if (arg === '--' || !arg.startsWith('-')) return false
    if (arg === '-c' || /^-[A-Za-z]*c$/.test(arg)) return true
  }
  return false
}

// Basename only: the full command line can carry prompts, paths or session ids.
function executableLabel(command) {
  const first = command.split(/\s+/)[0] || ''
  return first.split('/').pop().replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 40) || 'empty'
}
