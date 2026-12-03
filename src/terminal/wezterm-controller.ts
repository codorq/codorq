import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { resolveCurrentWeztermPane } from '../../scripts/lib/current-wezterm-pane.mjs'

export class WezTermNotInstalled extends Error {
  readonly code = 'WEZTERM_NOT_INSTALLED'
  constructor(message = 'wezterm binary not found on PATH') {
    super(message)
    this.name = 'WezTermNotInstalled'
  }
}

export class WezTermCommandFailed extends Error {
  readonly code = 'WEZTERM_COMMAND_FAILED'
  constructor(
    message: string,
    readonly args: ReadonlyArray<string>,
    readonly exitCode: number | null,
    readonly stderr: string
  ) {
    super(message)
    this.name = 'WezTermCommandFailed'
  }
}

export interface WezTermRunResult {
  status: number | null
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
}

export type WezTermRunner = (args: ReadonlyArray<string>) => WezTermRunResult

const defaultRunner: WezTermRunner = args => {
  const r: SpawnSyncReturns<string> = spawnSync('wezterm', args as string[], {
    encoding: 'utf8'
  })
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error as NodeJS.ErrnoException | undefined
  }
}

function isBinaryMissing(error: NodeJS.ErrnoException | undefined): boolean {
  return !!error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function runOrThrow(
  runner: WezTermRunner,
  args: ReadonlyArray<string>
): WezTermRunResult {
  const r = runner(args)
  if (isBinaryMissing(r.error)) throw new WezTermNotInstalled()
  if (r.status !== 0) {
    throw new WezTermCommandFailed(
      `wezterm ${args.join(' ')} failed (exit ${r.status}): ${r.stderr.trim()}`,
      args,
      r.status,
      r.stderr
    )
  }
  return r
}

export function weztermAvailable(runner: WezTermRunner = defaultRunner): boolean {
  const r = runner(['--version'])
  if (isBinaryMissing(r.error)) return false
  return r.status === 0
}

export interface WezTermFallbackSignal {
  ok: false
  reason: 'wezterm_not_installed'
  message: string
}

export interface WezTermWindowBinding {
  ok: true
  paneId: string
  tmuxSessionName: string
  tabTitle: string
}

export type OpenWezTermResult = WezTermWindowBinding | WezTermFallbackSignal

export interface OpenWezTermInput {
  tmuxSessionName: string
  workspaceTitle: string
  cwd?: string
}

export function openWezTermForTmuxSession(
  input: OpenWezTermInput,
  runner: WezTermRunner = defaultRunner
): OpenWezTermResult {
  if (!weztermAvailable(runner)) {
    return {
      ok: false,
      reason: 'wezterm_not_installed',
      message: 'wezterm binary not found; caller should persist binding with wezterm_window_id=null and surface tmux-only mode.'
    }
  }

  const spawnArgs: string[] = ['cli', 'spawn', '--new-window']
  if (input.cwd) {
    spawnArgs.push('--cwd', input.cwd)
  }
  spawnArgs.push('--', 'tmux', 'attach-session', '-t', input.tmuxSessionName)

  const spawnResult = runOrThrow(runner, spawnArgs)
  const paneId = spawnResult.stdout.trim()

  if (!paneId) {
    throw new WezTermCommandFailed(
      'wezterm cli spawn returned empty pane id',
      spawnArgs,
      spawnResult.status,
      spawnResult.stderr
    )
  }

  const tabTitle = `${normalizeWezTermPaneTitle(input.workspaceTitle)} · [tmux]`
  setWezTermTitles(paneId, tabTitle, runner)

  return {
    ok: true,
    paneId,
    tmuxSessionName: input.tmuxSessionName,
    tabTitle
  }
}

/** A stored outer pane id is only a hint; its tty must host the owned tmux pane. */
export function verifyWezTermPaneForTmux(
  paneId: string,
  tmuxPaneId: string,
  run: typeof spawnSync = spawnSync
): boolean {
  if (!/^\d+$/.test(paneId) || !/^%\d+$/.test(tmuxPaneId)) return false
  try {
    return resolveCurrentWeztermPane({
      env: { WEZTERM_PANE: paneId },
      tmuxPane: tmuxPaneId,
      spawnSync: run
    }) === paneId
  } catch {
    return false
  }
}

export function setWezTermTitles(
  paneId: string,
  title: string,
  runner: WezTermRunner = defaultRunner
): void {
  runOrThrow(runner, ['cli', 'set-tab-title', '--pane-id', paneId, title])
  runOrThrow(runner, ['cli', 'set-window-title', '--pane-id', paneId, title])
}

export function activateWezTermWindow(
  paneId: string,
  runner: WezTermRunner = defaultRunner
): void {
  runOrThrow(runner, ['cli', 'activate-pane', '--pane-id', paneId])
}

/**
 * agent-tab-title.mjs composes tmux-hosted tab titles as "<label> · [tmux]"
 * (SEPARATOR in scripts/lib/agent-tab-title-format.mjs; older captures show
 * "-" as the separator), so equality against the bare label never matches.
 * Strip that suffix before comparing.
 */
export function normalizeWezTermPaneTitle(title: string): string {
  return title.trim().replace(/\s*[-·]\s*\[tmux\]$/, '').trim()
}

export interface WezTermPaneListEntry {
  pane_id?: string | number
  tab_title?: string
  window_title?: string
}

export interface WezTermPaneMatch {
  paneId: string
  matchedTitle: string
}

export function matchWezTermPaneByLabels(
  panes: unknown,
  labels: ReadonlyArray<string>
): WezTermPaneMatch | undefined {
  const wanted = new Set(labels.map(normalizeWezTermPaneTitle).filter(label => label.length > 0))
  if (wanted.size === 0 || !Array.isArray(panes)) return undefined
  for (const raw of panes as WezTermPaneListEntry[]) {
    if (!raw || typeof raw !== 'object') continue
    if (raw.pane_id === undefined || raw.pane_id === null) continue
    for (const candidate of [raw.tab_title, raw.window_title]) {
      if (typeof candidate !== 'string') continue
      const normalized = normalizeWezTermPaneTitle(candidate)
      if (normalized && wanted.has(normalized)) {
        return { paneId: String(raw.pane_id), matchedTitle: candidate }
      }
    }
  }
  return undefined
}

export function findWezTermPaneByLabels(
  labels: ReadonlyArray<string>,
  runner: WezTermRunner = defaultRunner
): WezTermPaneMatch | undefined {
  const r = runOrThrow(runner, ['cli', 'list', '--format', 'json'])
  let parsed: unknown
  try {
    parsed = JSON.parse(r.stdout)
  } catch {
    return undefined
  }
  return matchWezTermPaneByLabels(parsed, labels)
}
