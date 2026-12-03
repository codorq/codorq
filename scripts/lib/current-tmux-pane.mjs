/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   tmuxBin?: string,
 *   psBin?: string,
 *   spawnSync?: (command: string, args: string[]) => { status: number, stdout: string },
 *   pid?: number,
 *   ppid?: number
 *   allowMissingTmuxEnv?: boolean
 * }} [options]
 */
export function resolveCurrentTmuxPane(options = {}) {
  return resolveCurrentTmuxPaneEvidence(options).paneId
}

/**
 * Same resolution as resolveCurrentTmuxPane, plus why it failed: `tmux_unavailable`, or
 * `process_table_unavailable` when ps is denied (agent sandboxes) and the chain from this process
 * cannot be walked past its parent, or `no_owned_pane` when the walked chain reaches no pane.
 *
 * @param {Parameters<typeof resolveCurrentTmuxPane>[0]} [options]
 * @returns {{ paneId: string, source: 'environment' | 'process-ancestry' | null, reason: string | null }}
 */
export function resolveCurrentTmuxPaneEvidence({
  env = process.env,
  tmuxBin = 'tmux',
  psBin = 'ps',
  spawnSync,
  pid = process.pid,
  ppid = process.ppid,
  allowMissingTmuxEnv = false
} = {}) {
  // Process-scoped pane evidence is authoritative. In a shared tmux client,
  // `tmux display-message -p '#{pane_id}'` reports the focused client pane, not
  // necessarily the pane running this process, so this resolver intentionally
  // never falls back to that active-client lookup.
  const envPane = readNonEmpty(env.TMUX_PANE)
  // TMUX_PANE is normally process-scoped, but restored Codex processes can inherit the pane id
  // from the environment that launched the original session. When tmux/process evidence is
  // available, validate it instead of blindly binding the restored process to that stale pane.
  // A caller without a command runner cannot perform that validation and retains the historical
  // environment-only behavior.
  if (typeof spawnSync !== 'function') {
    return envPane
      ? { paneId: envPane, source: 'environment', reason: null }
      : { paneId: '', source: null, reason: 'tmux_unavailable' }
  }
  if (!allowMissingTmuxEnv && !envPane && !readNonEmpty(env.TMUX)) {
    return { paneId: '', source: null, reason: 'tmux_unavailable' }
  }

  const panes = listTmuxPanes({ tmuxBin, spawnSync })
  if (panes.length === 0) {
    return envPane
      ? { paneId: envPane, source: 'environment', reason: null }
      : { paneId: '', source: null, reason: 'tmux_unavailable' }
  }
  // Once live panes are available, process ancestry is authoritative even when TMUX_PANE names
  // no pane in the current server. Restored tmux servers can renumber panes, leaving precisely
  // that stale environment value behind; trusting it would bind onboarding to a nonexistent pane.
  const { ancestors, complete } = processAncestorSet({ psBin, spawnSync, pid, ppid })

  const owned = panes.find((pane) => pane.panePid !== null && ancestors.has(pane.panePid))
  if (owned) {
    return owned.paneId === envPane
      ? { paneId: owned.paneId, source: 'environment', reason: null }
      : { paneId: owned.paneId, source: 'process-ancestry', reason: null }
  }
  return { paneId: '', source: null, reason: complete ? 'no_owned_pane' : 'process_table_unavailable' }
}

function listTmuxPanes({ tmuxBin, spawnSync }) {
  const result = spawnSync(
    tmuxBin,
    ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}\t#S\t#I\t#P'],
    { encoding: 'utf-8', timeout: 2000 }
  )
  if ((result?.status ?? 1) !== 0) return []
  return String(result.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [paneIdRaw, panePidRaw, sessionNameRaw, windowIndexRaw, paneIndexRaw] = line.split('\t')
      return {
        paneId: readNonEmpty(paneIdRaw) || '',
        panePid: parsePositiveInt(panePidRaw),
        sessionName: readNonEmpty(sessionNameRaw),
        windowIndex: parseNonNegativeInt(windowIndexRaw),
        paneIndex: parseNonNegativeInt(paneIndexRaw)
      }
    })
    .filter((pane) => pane.paneId)
}

const MAX_ANCESTRY_DEPTH = 64

function processAncestorSet({ psBin, spawnSync, pid, ppid }) {
  const parents = new Map()
  const result = spawnSync(psBin, ['-axo', 'pid=,ppid='], { encoding: 'utf-8', timeout: 2000 })
  const tableAvailable = (result?.status ?? 1) === 0
  if (tableAvailable) {
    for (const line of String(result.stdout || '').split('\n')) {
      const [pidRaw, ppidRaw] = line.trim().split(/\s+/)
      const childPid = parsePositiveInt(pidRaw)
      const parentPid = parsePositiveInt(ppidRaw)
      if (childPid !== null && parentPid !== null) {
        parents.set(childPid, parentPid)
      }
    }
  }
  // Some sandboxes refuse a whole-table listing but still answer for one process at a time, which
  // is all the walk needs: it only ever asks for the parent of a process it already reached.
  let complete = tableAvailable
  const parentOf = (child) => {
    if (parents.has(child)) return parents.get(child)
    if (tableAvailable) return null
    const single = spawnSync(psBin, ['-o', 'ppid=', '-p', String(child)], { encoding: 'utf-8', timeout: 2000 })
    const parent = (single?.status ?? 1) === 0 ? parsePositiveInt(String(single.stdout || '').trim()) : null
    if (parent === null && child > 1) return undefined
    if (parent !== null) parents.set(child, parent)
    return parent
  }

  const ancestors = new Set()
  let walkedToRoot = true
  for (const start of [parsePositiveInt(pid), parsePositiveInt(ppid)]) {
    let cursor = start
    for (let depth = 0; cursor !== null && !ancestors.has(cursor) && depth < MAX_ANCESTRY_DEPTH; depth += 1) {
      ancestors.add(cursor)
      const parent = parentOf(cursor)
      if (parent === undefined) {
        walkedToRoot = false
        break
      }
      cursor = parent
    }
  }
  if (!tableAvailable) complete = walkedToRoot
  return { ancestors, complete }
}

function readNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parsePositiveInt(value) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function parseNonNegativeInt(value) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}
