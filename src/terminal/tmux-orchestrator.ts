import { codexPromptFitsComposer } from './composer-budget.js'
import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  computeLayout,
  type AgentRoster,
  type LayoutPlan,
  type LayoutPane,
  type LayoutSplit
} from './layout.js'
import { buildAgentLaunchCommand } from './command-builder.js'
import { isStyledContentDim, stripAnsi } from '../../scripts/lib/terminal-styles.mjs'

// A long-lived background runtime process (an MCP daemon started from a system service,
// login item, or another process with a minimal environment) can have a PATH that never
// picked up an interactive shell's profile-sourced additions -- so bare `spawnSync('tmux', ...)`
// throws ENOENT even though the operator's own shell resolves tmux immediately (finding
// dc28d76d). CODORQ_TMUX_BIN is an explicit escape hatch; the common install locations below
// cover the overwhelming majority of real installs (Homebrew on Apple Silicon and Intel, and
// the standard Linux system paths) without needing a shell to evaluate PATH.
export const COMMON_TMUX_INSTALL_PATHS = [
  '/opt/homebrew/bin/tmux',
  '/usr/local/bin/tmux',
  '/usr/bin/tmux',
  '/bin/tmux'
]

export function resolveTmuxBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync
): string {
  const override = env.CODORQ_TMUX_BIN
  if (override) return override
  for (const candidate of COMMON_TMUX_INSTALL_PATHS) {
    if (fileExists(candidate)) return candidate
  }
  return 'tmux'
}

let cachedTmuxBinaryPath: string | undefined

export class TmuxNotInstalled extends Error {
  readonly code = 'TMUX_NOT_INSTALLED'
  constructor(message = 'tmux binary not found on PATH') {
    super(message)
    this.name = 'TmuxNotInstalled'
  }
}

export class TmuxCommandFailed extends Error {
  readonly code = 'TMUX_COMMAND_FAILED'
  constructor(
    message: string,
    readonly args: ReadonlyArray<string>,
    readonly exitCode: number | null,
    readonly stderr: string
  ) {
    super(message)
    this.name = 'TmuxCommandFailed'
  }
}

export class TmuxCommandTimedOut extends Error {
  readonly code = 'TMUX_COMMAND_TIMED_OUT'
  constructor(
    message: string,
    readonly args: ReadonlyArray<string>,
    readonly timeoutMs: number,
    readonly signal: NodeJS.Signals | string | null
  ) {
    super(message)
    this.name = 'TmuxCommandTimedOut'
  }
}

export interface TmuxDeliveryFailureDiagnostic {
  status: 'delivery_failed'
  target: string
  reason:
    | 'prompt_still_pending_after_enter_retry'
    | 'target_busy_prompt_still_pending'
    | 'target_in_copy_mode'
    | 'prompt_insertion_unverified'
    | 'prompt_exceeds_composer_budget'
    | 'prompt_ownership_changed'
    // Native submitted-turn verification: consumed input alone does not prove a turn started.
    | 'prompt_consumed_without_submitted_turn'
    // The pane started work while the prompt was being pasted; it was left in the composer unsubmitted.
    | 'native_turn_active'
    | 'native_turn_unverified'
    | 'native_compact_observed'
    | 'target_busy_before_submit'
    | 'target_busy_before_insert'
    | 'target_claude_composer_occupied'
    | 'target_claude_composer_unverified'
    | 'claude_wake_insertion_pending'
    | 'target_identity_changed'
    // The native identity read failed at a revalidation point; a change is not proven either way.
    | 'target_identity_unavailable'
  inputPreview: string
  captureAfterFirstEnter: string
  captureAfterRetry: string
  captureAfterInsertion?: string
  attempts?: TmuxDeliveryAttempt[]
  // Identity fingerprints (pane id and native CLI PIDs) compared at an identity refusal.
  nativeIdentity?: { expected: string | null; current: string | null }
}

export interface TmuxDeliveryAttempt {
  action:
    | 'paste'
    | 'paste_verify'
    | 'paste_reobserve'
    | 'initial_enter'
    | 'enter_retry'
    | 'delayed_enter_retry'
    | 'delayed_verify'
    | 'clear_input'
    | 'literal_retype'
    | 'copy_mode_cancel'
  key?: 'C-m' | 'Enter' | 'C-u' | 'literal' | 'cancel' | 'paste'
  pendingAfter: boolean
  // What a paste_reobserve read saw. Never pane text: a frame can hold operator input. `changed`:
  // the composer no longer shows the directive still painting, and the frame does not prove it.
  observation?: 'exact' | 'rendering' | 'unreadable' | 'changed' | 'busy' | 'modal' | 'pane_changed' | 'width_changed'
  acknowledgementBranch?: 'busy_row' | 'echo'
}

export interface TmuxDeliveryVerification {
  status: 'delivered'
  target: string
  inputPreview: string
  attempts: TmuxDeliveryAttempt[]
}

export class TmuxDeliveryFailed extends Error {
  readonly code = 'TMUX_DELIVERY_FAILED'
  constructor(readonly diagnostic: TmuxDeliveryFailureDiagnostic) {
    super(`delivery_failed: ${diagnostic.reason} for ${diagnostic.target}`)
    this.name = 'TmuxDeliveryFailed'
  }
}

export interface TmuxRunResult {
  status: number | null
  stdout: string
  stderr: string
  signal?: NodeJS.Signals | string | null
  error?: NodeJS.ErrnoException
}

export type TmuxRunner = (args: ReadonlyArray<string>) => TmuxRunResult

export interface PaneProcessInfo {
  pid: number
  ppid: number
  command: string
}

export type PaneProcessLister = (panePid: number) => ReadonlyArray<PaneProcessInfo>

export interface PaneProcessEvidenceDiagnostic {
  source: 'process_table' | 'tmux_pane_pid'
  failure: 'read_failed' | 'timeout' | 'invalid_pane_pid' | 'empty_process_table' | 'ancestry_incomplete' | 'ancestry_cycle'
  errorCode?: string
  exitStatus?: number
}

/** Bounded evidence-read diagnostics only: never include stderr or process arguments. */
export class PaneProcessEvidenceUnavailable extends Error {
  readonly code = 'PANE_PROCESS_EVIDENCE_UNAVAILABLE'
  constructor(readonly diagnostic: PaneProcessEvidenceDiagnostic) {
    super(`Pane ancestry evidence unavailable: ${diagnostic.source}/${diagnostic.failure}`)
    this.name = 'PaneProcessEvidenceUnavailable'
  }

  static fromResult(source: PaneProcessEvidenceDiagnostic['source'], result: Pick<TmuxRunResult, 'status' | 'error'>): PaneProcessEvidenceUnavailable {
    const errorCode = ['EPERM', 'EACCES', 'ETIMEDOUT', 'ENOENT', 'ENOBUFS'].includes(result.error?.code ?? '')
      ? result.error!.code : undefined
    return new PaneProcessEvidenceUnavailable({
      source,
      failure: errorCode === 'ETIMEDOUT' ? 'timeout' : 'read_failed',
      ...(errorCode ? { errorCode } : {}),
      ...(typeof result.status === 'number' && Number.isInteger(result.status) ? { exitStatus: result.status } : {})
    })
  }
}

const TMUX_COMMAND_TIMEOUT_MS = 10_000
export const CODORQ_PANE_BORDER_FORMAT = '#{?pane_active,#[fg=colour214 bold],#[fg=colour39]} #{pane_index} #{pane_id}: #{pane_title} '

export const defaultTmuxRunner: TmuxRunner = args => {
  if (cachedTmuxBinaryPath === undefined) cachedTmuxBinaryPath = resolveTmuxBinaryPath()
  const r: SpawnSyncReturns<string> = spawnSync(cachedTmuxBinaryPath, args as string[], {
    encoding: 'utf8',
    timeout: TMUX_COMMAND_TIMEOUT_MS
  })
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    signal: r.signal ?? null,
    error: r.error as NodeJS.ErrnoException | undefined
  }
}
export type AsyncTmuxRunner = (
  args: ReadonlyArray<string>, options: { timeoutMs: number; signal: AbortSignal }
) => Promise<TmuxRunResult>

// Read-only preselection uses this adapter, never the synchronous delivery runner.
export const defaultAsyncTmuxRunner: AsyncTmuxRunner = (args, options) => new Promise(resolve => {
  if (cachedTmuxBinaryPath === undefined) cachedTmuxBinaryPath = resolveTmuxBinaryPath()
  execFile(cachedTmuxBinaryPath, [...args], {
    encoding: 'utf8', timeout: options.timeoutMs, signal: options.signal,
    killSignal: 'SIGKILL', maxBuffer: 64 * 1024
  }, (error, stdout, stderr) => {
    resolve({ status: error ? null : 0, stdout: stdout ?? '', stderr: stderr ?? '',
      error: error as NodeJS.ErrnoException | undefined })
  })
})

const defaultRunner = defaultTmuxRunner

function isBinaryMissing(error: NodeJS.ErrnoException | undefined): boolean {
  return !!error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function runOrThrow(runner: TmuxRunner, args: ReadonlyArray<string>): TmuxRunResult {
  const r = runner(args)
  if (isBinaryMissing(r.error)) {
    throw new TmuxNotInstalled()
  }
  if (r.signal) {
    throw new TmuxCommandTimedOut(
      `tmux ${args.join(' ')} timed out (signal ${r.signal})`,
      args,
      TMUX_COMMAND_TIMEOUT_MS,
      r.signal
    )
  }
  if (r.status !== 0) {
    throw new TmuxCommandFailed(
      `tmux ${args.join(' ')} failed (exit ${r.status}): ${r.stderr.trim()}`,
      args,
      r.status,
      r.stderr
    )
  }
  return r
}

function isInvalidTmuxOption(error: unknown, optionName: string): boolean {
  return error instanceof TmuxCommandFailed &&
    error.args.includes(optionName) &&
    /invalid option/i.test(error.stderr)
}

function setWindowOptionIfSupported(
  sessionName: string,
  optionName: string,
  value: string,
  runner: TmuxRunner
): void {
  try {
    runOrThrow(runner, ['set-window-option', '-t', sessionName, optionName, value])
  } catch (error) {
    if (isInvalidTmuxOption(error, optionName)) return
    throw error
  }
}

export function buildWorkspaceSessionName(workspaceId: string): string {
  const slug = workspaceId.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
  return `codorq-ws-${slug}`
}

export function ensureTmuxInstalled(runner: TmuxRunner = defaultRunner): void {
  const r = runner(['-V'])
  if (isBinaryMissing(r.error)) {
    throw new TmuxNotInstalled()
  }
}

export function tmuxSessionExists(
  sessionName: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  const r = runner(['has-session', '-t', sessionName])
  if (isBinaryMissing(r.error)) {
    throw new TmuxNotInstalled()
  }
  return r.status === 0
}

export function probePaneAlive(
  target: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  const r = runner(['display-message', '-p', '-t', target, '#{pane_dead}'])
  if (isBinaryMissing(r.error)) {
    throw new TmuxNotInstalled()
  }
  if (r.status !== 0) return false
  const dead = (r.stdout || '').trim()
  return dead !== '1'
}

// Positive counterpart of the shell_pane_no_agent classifier: a pane whose current
// command is a real (non-shell) process is running a live agent CLI. Used as runtime
// pane evidence when the durable session heartbeat has lapsed but the CLI is still
// sitting at its pane, so the scheduler can revive it instead of treating it as a ghost.
export function paneRunsLiveAgentCli(
  target: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  const command = paneCurrentCommand(target, runner)
  if (!command) return false
  return !SHELL_COMMAND_NAMES.has(command)
}

const AGENT_FAMILY_COMMAND_NAMES: Record<string, ReadonlySet<string>> = {
  codex: new Set(['codex']),
  claude: new Set(['claude']),
  antigravity: new Set(['agy', 'antigravity', 'gemini']),
  gemini: new Set(['agy', 'antigravity', 'gemini']),
  opencode: new Set(['opencode'])
}

// Stronger than the generic non-shell check above: this is process evidence for a
// particular bound family, suitable for liveness decisions when a harness (notably
// Antigravity) cannot provide a durable session pid or presence daemon. Editors,
// build tools and another agent family do not vouch for the bound identity.
export function paneRunsBoundAgentFamilyCli(
  target: string,
  family: string,
  runner: TmuxRunner = defaultRunner,
  processLister: PaneProcessLister = defaultPaneProcessLister
): boolean {
  const command = paneCurrentCommand(target, runner)
  if (!command) return false
  const normalized = command.trim().toLowerCase()
  if (AGENT_FAMILY_COMMAND_NAMES[family.toLowerCase()]?.has(normalized) === true) return true
  // Claude panes can expose the CLI's provider-controlled version title (for example
  // `2.1.269`) instead of the executable name. Treat the strict semver shape as Claude
  // evidence; arbitrary foreground commands remain rejected.
  if (family.toLowerCase() === 'claude' && /^\d+\.\d+\.\d+(?:[-+][0-9a-z.-]+)?$/i.test(normalized)) return true
  return paneProcessTreeContainsAgentFamily(target, family, runner, processLister)
}

// A provider can leave a temporary foreground child (git, node, npm, ... ) in the
// pane while its CLI remains the owning process. pane_current_command is therefore
// only a hint; inspect the pane process tree before declaring the binding dead.
export function defaultPaneProcessLister(
  panePid: number,
  readProcessTable: () => TmuxRunResult = () => spawnSync('ps', ['-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    timeout: 1000
  })
): ReadonlyArray<PaneProcessInfo> {
  let processResult: TmuxRunResult
  try {
    processResult = readProcessTable()
  } catch (error) {
    throw PaneProcessEvidenceUnavailable.fromResult('process_table', { status: null, error: error as NodeJS.ErrnoException })
  }
  if (processResult.status !== 0 || processResult.error) throw PaneProcessEvidenceUnavailable.fromResult('process_table', processResult)
  return (processResult.stdout || '').split('\n').map((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    return match ? { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] } : null
  }).filter((row): row is PaneProcessInfo => row !== null)
}

// True when pid is the pane's root process or one of its descendants on the server the runner
// reaches. Evidence that a process lives in this pane, unlike a pane id that merely exists there.
export function processRunsInsidePane(
  pid: number,
  tmuxPaneId: string,
  runner: TmuxRunner = defaultTmuxRunner,
  processLister: PaneProcessLister = defaultPaneProcessLister
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const pidResult = runner(['display-message', '-p', '-t', tmuxPaneId, '#{pane_pid}'])
  const panePid = pidResult.status === 0 ? Number((pidResult.stdout || '').trim()) : NaN
  if (!Number.isInteger(panePid) || panePid <= 0) return false
  let parentOf: Map<number, number>
  try {
    parentOf = new Map(processLister(panePid).map((row) => [row.pid, row.ppid] as const))
  } catch {
    return false
  }
  const seen = new Set<number>()
  for (let current: number | undefined = pid; current && current > 1 && !seen.has(current); current = parentOf.get(current)) {
    if (current === panePid) return true
    seen.add(current)
  }
  return false
}

function paneProcessTreeContainsAgentFamily(target: string, family: string, runner: TmuxRunner, processLister: PaneProcessLister): boolean {
  const pidResult = runner(['display-message', '-p', '-t', target, '#{pane_pid}'])
  if (pidResult.status !== 0 || isBinaryMissing(pidResult.error)) return false
  const panePid = Number((pidResult.stdout || '').trim())
  if (!Number.isInteger(panePid) || panePid <= 0) return false

  let rows: ReadonlyArray<PaneProcessInfo>
  try {
    rows = processLister(panePid)
  } catch {
    return false
  }
  const children = new Map<number, number[]>()
  for (const row of rows) children.set(row.ppid, [...(children.get(row.ppid) || []), row.pid])
  const familyNames = AGENT_FAMILY_COMMAND_NAMES[family.toLowerCase()]
  if (!familyNames) return false
  const seen = new Set<number>()
  const pending = [panePid]
  while (pending.length > 0) {
    const current = pending.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    const row = rows.find((candidate) => candidate.pid === current)
    if (row && [...familyNames].some((name) => new RegExp(`(?:^|[\\s/])${name}(?:$|[\\s/])`, 'i').test(row.command))) return true
    pending.push(...(children.get(current) || []))
  }
  return false
}

export function listPaneTitles(
  sessionName: string,
  runner: TmuxRunner = defaultRunner
): string[] {
  const r = runOrThrow(runner, [
    'list-panes',
    '-t',
    sessionName,
    '-F',
    '#{pane_title}'
  ])
  return r.stdout.split('\n').map(s => s.trim()).filter(s => s.length > 0)
}

export function listPaneIds(
  sessionName: string,
  runner: TmuxRunner = defaultRunner
): string[] {
  const r = runOrThrow(runner, [
    'list-panes',
    '-t',
    sessionName,
    '-F',
    '#{pane_id}'
  ])
  return r.stdout.split('\n').map(s => s.trim()).filter(s => s.length > 0)
}

export interface TmuxPaneSnapshot {
  paneId: string
  sessionName: string
  windowIndex?: number
  paneIndex?: number
  paneTitle: string
  currentPath: string
  currentCommand?: string
  pid?: number
  dead?: boolean
}

export interface TmuxIdentityPaneSnapshot {
  paneId: string
  windowIndex: number
  paneIndex: number
  pid: number
  dead: boolean
  sessionName: string
}

// Printable separators survive tmux 3.3a's tab normalization. Authority scalars precede
// the opaque routing name. Never include user-controlled titles, paths or
// commands: raw tabs/newlines in those fields can shift pane_dead in the general UI snapshot.
export const IDENTITY_PANE_FORMAT = '#{pane_id}|#{window_index}|#{pane_index}|#{pane_pid}|#{pane_dead}|#{session_name}'

// tmux restarts %N pane ids with each server, so evidence older than this start belongs to an
// earlier server's pane that merely shared the id. Null when no server answers.
export function readTmuxServerStartTimeMs(runner: TmuxRunner = defaultRunner): number | null {
  const result = runner(['list-sessions', '-F', '#{start_time}'])
  const seconds = result.status === 0 ? Number((result.stdout || '').split('\n')[0]?.trim()) : NaN
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : null
}

export function listIdentityPaneSnapshots(runner: TmuxRunner = defaultRunner): TmuxIdentityPaneSnapshot[] {
  const args = ['list-panes', '-a', '-F', IDENTITY_PANE_FORMAT]
  const result = runOrThrow(runner, args)
  if (result.error) throw new TmuxCommandFailed('Identity pane snapshot failed; liveness is unverifiable', args, result.status, '')
  const lines = result.stdout.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const seen = new Set<string>()
  return lines.map((line) => {
    // Only numeric authority fields are delimited. The entire remaining tail is the session
    // name, including any pipes; titles, paths and commands never enter this parser.
    const fields = /^(%\d+)\|(\d+)\|(\d+)\|(\d+)\|([01])\|([^\x00-\x1f\x7f]+)$/.exec(line)
    const [, paneId, windowRaw, paneRaw, pidRaw, deadRaw, sessionName] = fields || []
    const integer = (raw: string | undefined) => typeof raw === 'string' && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))
    if (!fields || !/^%\d+$/.test(paneId || '') || seen.has(paneId) ||
      !integer(windowRaw) || !integer(paneRaw) || !integer(pidRaw) || Number(pidRaw) <= 0 ||
      (deadRaw !== '0' && deadRaw !== '1') || !sessionName || /[\x00-\x1f\x7f]/.test(sessionName)) {
      throw new TmuxCommandFailed('Malformed identity pane snapshot; liveness is unverifiable', args, result.status, '')
    }
    seen.add(paneId)
    return { paneId, windowIndex: Number(windowRaw), paneIndex: Number(paneRaw), pid: Number(pidRaw), dead: deadRaw === '1', sessionName }
  })
}

// Per-server retirement needs authority coordinates and the current command, never UI text.
// The second batched query keeps each command in an opaque tail after its stable pane id.
// Both observations must contain exactly the same unique ids; a race or malformed command
// invalidates the whole observation instead of becoming evidence that a pane closed.
export function listPanePresenceSnapshots(runner: TmuxRunner = defaultRunner): TmuxPaneSnapshot[] {
  const panes = listIdentityPaneSnapshots(runner)
  const args = ['list-panes', '-a', '-F', '#{pane_id}|#{pane_current_command}']
  const result = runOrThrow(runner, args)
  const lines = result.stdout.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const commands = new Map<string, string>()
  const ids = new Set(panes.map(pane => pane.paneId))
  for (const line of lines) {
    const fields = /^(%\d+)\|([^\x00-\x1f\x7f]*)$/.exec(line)
    if (result.error || !fields || !ids.has(fields[1]) || commands.has(fields[1])) {
      throw new TmuxCommandFailed('Malformed pane commands; liveness is unverifiable', args, result.status, '')
    }
    commands.set(fields[1], fields[2])
  }
  if (result.error || commands.size !== panes.length) {
    throw new TmuxCommandFailed('Pane commands changed during observation; liveness is unverifiable', args, result.status, '')
  }
  return panes.map(pane => ({ ...pane, paneTitle: '', currentPath: '', currentCommand: commands.get(pane.paneId) }))
}

// A %pane id is local to one tmux server. The server a pane lives on is named by its socket path,
// and tmux reports it only when the pane exists there, so a null answer means "not on the server
// this runner reaches", never "the pane is gone everywhere".
export function tmuxSocketPathForPane(paneId: string, runner: TmuxRunner = defaultRunner): string | null {
  try {
    const r = runner(['display-message', '-p', '-t', paneId, '#{socket_path}'])
    if (r.error || r.signal || r.status !== 0) return null
    const socketPath = r.stdout.trim()
    return socketPath.startsWith('/') ? socketPath : null
  } catch {
    return null
  }
}

// Runs every command against one specific tmux server instead of whatever the environment selects.
export function tmuxRunnerForSocket(socketPath: string, runner: TmuxRunner = defaultRunner): TmuxRunner {
  return (args) => runner(['-S', socketPath, ...args])
}

export function listAllPaneSnapshots(
  runner: TmuxRunner = defaultRunner
): TmuxPaneSnapshot[] {
  const r = runOrThrow(runner, [
    'list-panes',
    '-a',
    '-F',
    '#{pane_id}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_title}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_pid}\t#{pane_dead}'
  ])
  return r.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [paneId, sessionName, windowIndexRaw, paneIndexRaw, paneTitle, currentPath, currentCommand, pidRaw, deadRaw] = line.split('\t')
      return {
        paneId,
        sessionName,
        windowIndex: parseOptionalInteger(windowIndexRaw),
        paneIndex: parseOptionalInteger(paneIndexRaw),
        paneTitle: paneTitle || '',
        currentPath: currentPath || '',
        currentCommand: currentCommand || '',
        pid: parseOptionalInteger(pidRaw),
        dead: deadRaw === '1'
      }
    })
    .filter((pane) => pane.paneId && pane.sessionName)
}

function parseOptionalInteger(value: string | undefined): number | undefined {
  if (value == null || value === '') return undefined
  const n = Number(value)
  return Number.isInteger(n) ? n : undefined
}

export function killPane(
  sessionName: string,
  paneIndex: number,
  runner: TmuxRunner = defaultRunner
): void {
  const ids = listPaneIds(sessionName, runner)
  const id = ids[paneIndex]
  if (id) {
    runOrThrow(runner, ['kill-pane', '-t', id])
  }
}

export function selectPane(
  sessionName: string,
  paneIndex: number,
  runner: TmuxRunner = defaultRunner
): void {
  const ids = listPaneIds(sessionName, runner)
  const id = ids[paneIndex]
  if (id) {
    runOrThrow(runner, ['select-pane', '-t', id])
  }
}

export function buildSendKeysArgs(
  target: string,
  input: string,
  enter: boolean
): string[] {
  return ['send-keys', '-t', target, '-l', input]
}

export function buildEnterKeyArgs(target: string): string[] {
  return ['send-keys', '-t', target, 'C-m']
}

export function buildEnterRetryKeyArgs(target: string): string[] {
  return ['send-keys', '-t', target, 'Enter']
}

function buildClearInputKeyArgs(target: string): string[] {
  return ['send-keys', '-t', target, 'C-u']
}

export function buildPaneInModeArgs(target: string): string[] {
  return ['display-message', '-p', '-t', target, '#{pane_in_mode}']
}

export function buildCancelPaneModeArgs(target: string): string[] {
  return ['send-keys', '-X', '-t', target, 'cancel']
}

// A prompt char directly preceded by a digit is a reading, not a prompt: agent status bars render
// "46% | 463K/1M", and matching that percent sign made every idle Opus pane look like it held typed
// input, permanently protecting a free agent from QA work and from automatic clear/wake prompts
// (task 430a6add). A real shell prompt never has a digit welded to its marker.
const PROMPT_MARK_CHARS = '[$%>#❯]'
const SHELL_PROMPT_INPUT_PATTERN = new RegExp(`(?<![0-9])${PROMPT_MARK_CHARS}\\s\\S`)
const TUI_INPUT_LINE_PATTERN = /^\s*[│┃]\s*[>›❯]\s/
const UNBORDERED_TUI_INPUT_LINE_PATTERN = /^\s*[›❯]\s/
// tmux capture-pane -p strips trailing whitespace, so an idle Antigravity/Gemini ">" prompt
// arrives as ">" with no trailing space (task 102303f8).
const BARE_UNBORDERED_TUI_INPUT_LINE_PATTERN = /^\s*>(?:\s|$)/
// A run of box-drawing glyphs and nothing else: the rules an agent CLI draws above and below its
// composer.
const TUI_BOX_BORDER_LINE_PATTERN = /^[─━═│┃┄┅┈┉╌╍╭╮╯╰┌┐└┘├┤┬┴┼\s]{3,}$/

// The right-hand status row an agent CLI keeps below its composer ("Gemini 3.8 Flash · medium"),
// which is all that remains of the footer while a turn is running.
const TUI_STATUS_FOOTER_PATTERN = /(?:·|\b(?:Thinking|Thought|Running)\b|Claude|Sonnet|Opus|Haiku|GPT|Gemini|Codex)/i

const TUI_FOOTER_PATTERN = /^\s*(?:\? for shortcuts|esc to cancel|esc to interrupt|ctrl\+[a-z]\b|press esc\b|[a-z0-9._-]+(?:\s+[a-z0-9._-]+)*\s+·\s+~)/i
const PENDING_INPUT_SCAN_LINES = 12
const CODEX_SUGGESTION_PLACEHOLDERS = new Set([
  'Implement {feature}',
  'Explain this codebase',
  'Find and fix a bug in @filename',
  'Run /review on my current changes',
  'Use /skills to list available skills',
  // Seen as dim composer hints on live Codex panes in the runtime logs (task e2582210). The wake
  // guard now trusts only this list, so every hint a CLI really renders has to be named here.
  'Summarize recent commits',
  'Write tests for @filename',
  'Improve documentation in @filename',
  'Press up to edit queued messages',
  // Codex's own empty-composer hint. Dim styling already classifies it as a placeholder on the
  // -e capture path, but the plain-capture fallback read it as typed operator input.
  'Ask Codex to do anything'
])
// Antigravity renders this mode-status placeholder INSIDE the input box the moment the
// field receives focus, before any character is typed -- its leading 'A' was being read as
// operator input (task 4389f6af). It is replaced by real content the instant typing begins,
// so a prefix match cannot shadow genuine typed text.
const ANTIGRAVITY_MODE_STATUS_PLACEHOLDER_PATTERN = /^Accept-edits mode:/

// Observed Antigravity Auto mode hint (task 0421fee5).
// Per Lead decision: protecting operator text takes priority. Because native tmux capture and cursor
// coordinates cannot distinguish the native Auto mode placeholder from an identical typed draft
// with cursor at start (cursor.x <= promptEnd), the system strictly fails closed and treats this
// geometry as user_input. Automatic acceptance of the ambiguous hint is explicitly not required.
export const ANTIGRAVITY_AUTO_MODE_PLACEHOLDER_PATTERN =
  /^Auto mode: edits & safe commands auto-approved(?:\s*\(shift\+tab to cycle\))?\s*$/
const CODEX_TAKE_TASK_SUGGESTION_PATTERN = /^take [0-9a-f]{8}(?:-[0-9a-f]{4}){0,3}(?:-[0-9a-f]{12})?$/i
const AUTOMATED_WAKE_PROMPT_PATTERN = /\bcodorq-wake:/
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}
// Kept apart from the wake pattern on purpose. A wake left in the composer is self-clearing: the
// agent or the wake-submission redrive submits it. A stranded clear/compact directive has no such
// redrive, so folding it into the wake pattern turned a wedged pane into a silent dedupe that held
// the agent as occupied with no reroute and no lead alert (task cc318fd1, finding 8c5ab384).
const RUNTIME_DIRECTIVE_PROMPT_PATTERN = /\bcodorq-(?:clear|compact):/
// Both wordings of the same thing. Claude Code up to 2.0 wrote "Messages to be submitted after
// next tool call"; 2.1.263 renders "Press up to edit queued messages" in the same position for the
// same state. Recognising only the older one meant a queued wake was invisible on the current CLI,
// so the scheduler queued a second one behind it.
const QUEUED_MESSAGES_MARKER_PATTERN =
  /Messages to be submitted after next tool call|Press up to edit queued messages/i


export interface PaneInputInspection {
  status: 'empty' | 'placeholder' | 'user_input' | 'probe_failed'
  inputPreview?: string
  busy?: boolean
}

function previewPaneInput(input: string): string {
  return input.length <= 80 ? input : `${input.slice(0, 77)}...`
}

// Given a styled (ESC-bearing) input-box line, isolate the content after the
// prompt marker and report whether it is an entirely dim ghost suggestion.
function isTuiInputLineDim(styledLine: string): boolean {
  const markerIndex = styledLine.search(/[>›❯]/)
  if (markerIndex === -1) return false
  return isStyledContentDim(styledLine.slice(markerIndex + 1))
}

// Codex animates its empty-composer hint with braille spinner glyphs drawn after it on the same
// row. Only that shape is accepted: the exact hint text followed by nothing but spaces and braille.
// Braille anywhere else -- alone, inside the hint's words or among other text -- is the operator's
// own and stays as typed, so it never reads as an empty or placeholder composer (QA 3972039d).
const TRAILING_SPINNER_PATTERN = /^[\s\u2800-\u28FF]+$/
function normalizeHintText(content: string): string {
  const trimmed = content.trim()
  for (const hint of CODEX_SUGGESTION_PLACEHOLDERS) {
    if (trimmed.length > hint.length && trimmed.startsWith(hint) && TRAILING_SPINNER_PATTERN.test(trimmed.slice(hint.length))) return hint
  }
  return trimmed
}

/**
 * The subset of placeholder shapes that a person cannot plausibly have TYPED. Only these are safe
 * to honour outside a rendered input box, where the text under the cursor is the operator's own.
 *
 * `Try ...`, `? ...` and the `take <task-id>` suggestion are deliberately excluded: inside a TUI box
 * the TUI draws them, but at a bare prompt they are ordinary input, and `take 1324b469` in
 * particular is a literal Codorq idiom an operator types into an agent pane (finding f5cc261b).
 */
function isRenderedStatusPlaceholder(content: string): boolean {
  const normalized = normalizeHintText(content)
  return normalized.length === 0 ||
    CODEX_SUGGESTION_PLACEHOLDERS.has(normalized) ||
    ANTIGRAVITY_MODE_STATUS_PLACEHOLDER_PATTERN.test(normalized)
}

function isTuiPlaceholderHint(content: string): boolean {
  const normalized = normalizeHintText(content)
  return normalized.length === 0 ||
    normalized.startsWith('Try ') ||
    normalized.startsWith('? ') ||
    CODEX_SUGGESTION_PLACEHOLDERS.has(normalized) ||
    CODEX_TAKE_TASK_SUGGESTION_PATTERN.test(normalized) ||
    ANTIGRAVITY_MODE_STATUS_PLACEHOLDER_PATTERN.test(normalized)
}

function classifyTuiInputContent(content: string): PaneInputInspection {
  const normalized = content.trim()
  if (normalized.length === 0) return { status: 'empty' }
  if (isTuiPlaceholderHint(normalized)) {
    return { status: 'placeholder', inputPreview: previewPaneInput(normalized) }
  }
  return { status: 'user_input', inputPreview: previewPaneInput(normalized) }
}

// Extracts typed content from TUI input lines (`│ > text … │` or Codex's
// unbordered `› text` line).
// Returns '' for non-input lines, empty input, and placeholder hints, so an
// idle agent pane stays wakeable. Agent CLIs render a footer below the input
// box, so the box line is rarely the last non-empty line of a capture.
function hasTuiFooterAfter(lines: string[], index: number): boolean {
  const nearby = lines.slice(index + 1, index + 6)
  const footerIndex = nearby.findIndex((line) => TUI_FOOTER_PATTERN.test(line.trim()))
  if (footerIndex === -1) return false
  return nearby.slice(0, footerIndex).every((line) => line.trim().length === 0)
}

function hasBarePromptFooterAfter(lines: string[], index: number): boolean {
  return lines.slice(index + 1, index + 9).some((line) => TUI_FOOTER_PATTERN.test(line.trim()))
}

function hasBareAntigravityFooterAfter(lines: string[], index: number): boolean {
  const tail = lines.slice(index + 1)
  let footerSeen = false
  for (const line of tail) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (
      TUI_BOX_BORDER_LINE_PATTERN.test(trimmed) ||
      ANTIGRAVITY_RUNNING_COMMAND_ROW_RE.test(line) ||
      ANTIGRAVITY_COMMAND_OVERFLOW_ROW_RE.test(line)
    ) continue
    if (TUI_FOOTER_PATTERN.test(trimmed) || TUI_STATUS_FOOTER_PATTERN.test(trimmed)) {
      footerSeen = true
      continue
    }
    return false
  }
  return footerSeen
}

function allowBarePromptForLine(lines: string[], index: number, options: { includeBareAntigravityFooter?: boolean } = {}): boolean {
  if (options.includeBareAntigravityFooter && hasBareAntigravityFooterAfter(lines, index)) return true
  return /^\s*>\s*$/.test(lines[index])
    ? hasBarePromptFooterAfter(lines, index)
    : hasTuiFooterAfter(lines, index)
}

// Antigravity/Gemini draws its composer inside a horizontal rule box and marks the input line
// with a plain ASCII '>', which matches none of the bordered or Codex-style patterns. Its footer
// is also not always present: a busy pane renders only the model status, so footer proximity
// alone cannot identify the input line. The box itself is the reliable signal -- a rule directly
// above the prompt and another below it, with only the prompt's own wrapped continuation lines in
// between -- and it does not occur in transcript text, which draws no rules (task b31d5553).
// Used only by the delivery-verification path, never by the wake input guard -- see the comment in
// currentTuiInputLineInspection for why the two must not share this widening.
function isInsideHorizontalRuleBox(lines: string[], index: number): boolean {
  const above = lines[index - 1]
  if (!above || !TUI_BOX_BORDER_LINE_PATTERN.test(above.trim())) return false
  // The closing rule is searched to the end of the capture rather than within a fixed few rows:
  // a composer grows with the prompt it holds, and a long wake wraps well past any small window.
  // A five-row lookahead was enough for a short prompt and silently stopped recognising the input
  // line once one wrapped further -- production then logged prompt_insertion_unverified with only
  // paste attempts, so no submit key was ever sent and the wake sat visible but unsubmitted (task
  // d68295b3). The last-box condition below is what bounds this, not the window size.
  const below = lines.slice(index + 1)
  const closingOffset = below.findIndex((line) => TUI_BOX_BORDER_LINE_PATTERN.test(line.trim()))
  if (closingOffset === -1) return false
  // Only the LAST rule box in the capture is the composer. The same CLI re-draws a submitted
  // prompt inside a box further up the transcript, and treating that as the input line would make
  // every delivery look unsubmitted forever. Nothing but the status footer follows the composer,
  // apart from Antigravity's ruled list of running commands (task 5dc87107).
  return lines.slice(index + 1 + closingOffset + 1).every((line) => line.trim().length === 0 ||
    TUI_BOX_BORDER_LINE_PATTERN.test(line.trim()) ||
    ANTIGRAVITY_RUNNING_COMMAND_ROW_RE.test(line) || ANTIGRAVITY_COMMAND_OVERFLOW_ROW_RE.test(line) ||
    TUI_FOOTER_PATTERN.test(line.trim()) || TUI_STATUS_FOOTER_PATTERN.test(line.trim()))
}

function tuiInputLineContent(line: string, opts: { allowBarePrompt?: boolean } = {}): string {
  if (TUI_INPUT_LINE_PATTERN.test(line)) {
    const content = line
      .replace(/[│┃]\s*$/, '')
      .replace(TUI_INPUT_LINE_PATTERN, '')
      .trim()
    return isTuiPlaceholderHint(content) ? '' : content
  }
  if (UNBORDERED_TUI_INPUT_LINE_PATTERN.test(line)) {
    const content = line
      .replace(UNBORDERED_TUI_INPUT_LINE_PATTERN, '')
      .trim()
    return isTuiPlaceholderHint(content) ? '' : content
  }
  if (opts.allowBarePrompt && BARE_UNBORDERED_TUI_INPUT_LINE_PATTERN.test(line)) {
    const content = line
      .replace(BARE_UNBORDERED_TUI_INPUT_LINE_PATTERN, '')
      .trim()
    return isTuiPlaceholderHint(content) ? '' : content
  }
  return ''
}

function isTuiInputLineCandidate(line: string, opts: { allowBarePrompt?: boolean } = {}): boolean {
  return TUI_INPUT_LINE_PATTERN.test(line) ||
    UNBORDERED_TUI_INPUT_LINE_PATTERN.test(line) ||
    (!!opts.allowBarePrompt && BARE_UNBORDERED_TUI_INPUT_LINE_PATTERN.test(line))
}

function tuiInputLineInspection(line: string, opts: { allowBarePrompt?: boolean } = {}): PaneInputInspection | null {
  if (TUI_INPUT_LINE_PATTERN.test(line)) {
    const content = line
      .replace(/[│┃]\s*$/, '')
      .replace(TUI_INPUT_LINE_PATTERN, '')
      .trim()
    return classifyTuiInputContent(content)
  }
  if (UNBORDERED_TUI_INPUT_LINE_PATTERN.test(line)) {
    const content = line
      .replace(UNBORDERED_TUI_INPUT_LINE_PATTERN, '')
      .trim()
    return classifyTuiInputContent(content)
  }
  if (opts.allowBarePrompt && BARE_UNBORDERED_TUI_INPUT_LINE_PATTERN.test(line)) {
    const content = line
      .replace(BARE_UNBORDERED_TUI_INPUT_LINE_PATTERN, '')
      .trim()
    return classifyTuiInputContent(content)
  }
  return null
}

// Where the upward input-line scan may start. The fixed window keeps an old transcript prompt from
// being read as the current input line, but it is counted from the bottom of the capture, and a
// composer is as tall as the prompt it holds. Claude's roughly 700-character codorq-clear directive
// wraps past twelve rows in a 61-column pane, so the "❯" row fell outside the window: insertion
// verification never found the paste, no submit key was sent, and the stranded text then vetoed
// every later wake as user input (task cc318fd1). The same blindness let long operator text in the
// composer read as an empty pane. A composer between the last two rules of the capture, whose first
// row is the only prompt row inside it and with no prompt row below it, is widened into the window.
function codexComposerFooterIndex(lines: string[]): number {
  // Inline Codex leaves unused viewport rows below its footer, especially
  // after a clear. Count from visible content, not the terminal's padded bottom.
  let end = lines.length - 1
  while (end >= 0 && !lines[end].trim()) end--
  const start = Math.max(0, end - PENDING_INPUT_SCAN_LINES + 1)
  let footer = -1
  for (let index = end; index >= start; index--) {
    if (/^\s*GPT-\S+\s+.*(?:\bContext \d+% used\b|·\s+(?:\/|~\/)[^\n]+)/i.test(lines[index])) {
      footer = index
      break
    }
  }
  return footer
}

function codexComposerBlockStart(lines: string[]): number | null {
  const footer = codexComposerFooterIndex(lines)
  if (footer < 0) return null
  let bottom = footer - 1
  while (bottom >= 0 && !lines[bottom].trim()) bottom--
  if (bottom < 0) return null
  let top = bottom
  while (top >= 0 && lines[top].trim()) top--
  // Transcript text may touch the composer without a blank separator. Use
  // the actual Codex prompt as the boundary inside this adjacent block.
  // If no prompt exists here, retain the block start so a separate operator
  // paragraph after a blank still fails closed instead of finding history.
  for (let index = top + 1; index <= bottom; index++) {
    if (/^\s*›\s/.test(lines[index])) return index
  }
  return top + 1
}

function inputLineScanStart(lines: string[]): number {
  const start = Math.max(0, lines.length - PENDING_INPUT_SCAN_LINES)
  // Codex has no closing rule, so the rule-box widening below cannot see a
  // lifecycle directive taller than twelve rows. Anchor to its actual model /
  // context footer and the adjacent non-blank composer block instead. Never
  // walk across a blank transcript separator to find an old prompt echo.
  const codexStart = codexComposerBlockStart(lines)
  if (codexStart !== null && codexStart < start && /^\s*›\s/.test(lines[codexStart])) return codexStart
  const isRule = (line: string) => TUI_BOX_BORDER_LINE_PATTERN.test(line.trim())
  let lower = lines.length - 1
  while (lower >= 0 && !isRule(lines[lower])) {
    if (isTuiInputLineCandidate(lines[lower])) return start
    lower--
  }
  let upper = lower - 1
  while (upper >= 0 && !isRule(lines[upper])) upper--
  const inputLine = upper + 1
  if (upper < 0 || inputLine >= lower || inputLine >= start) return start
  if (!isTuiInputLineCandidate(lines[inputLine])) return start
  for (let index = inputLine + 1; index < lower; index++) {
    if (isTuiInputLineCandidate(lines[index])) return start
  }
  return inputLine
}

export function currentTuiInputLineContent(lines: string[]): string | null {
  const start = inputLineScanStart(lines)
  for (let index = lines.length - 1; index >= start; index--) {
    const line = lines[index]
    const allowBarePrompt = allowBarePromptForLine(lines, index) || isInsideHorizontalRuleBox(lines, index)
    if (isTuiInputLineCandidate(line, { allowBarePrompt })) {
      return tuiInputLineContent(line, { allowBarePrompt })
    }
  }
  return null
}

function currentTuiInputLineInspection(
  lines: string[],
  styledLines: string[] | null,
  // Set only by the wake input guard. A CLI draws an unsent operator draft as dim as a ghost
  // suggestion (an unfocused Codex composer, task e2582210), and the runtime logs show dim text
  // that was a draft, a single key or a stranded wake far more often than an unknown hint. So there
  // dim text is a placeholder only when it is a known hint; anything else is the operator's.
  strictDim = false,
  cursor: { x: number | null; y: number } = { x: null, y: -1 }
): PaneInputInspection | null {
  // Check the block adjacent to the Codex footer before searching for a
  // marker. A marker still within twelve rows may precede a separate
  // operator paragraph, which must never be discarded from ownership.
  const codexStart = codexComposerBlockStart(lines)
  if (codexStart !== null && !isTuiInputLineCandidate(lines[codexStart])) {
    return { status: 'user_input', inputPreview: previewPaneInput(lines[codexStart].trim()) }
  }
  const start = inputLineScanStart(lines)
  for (let index = lines.length - 1; index >= start; index--) {
    const line = lines[index]
    // Deliberately NOT widened with isInsideHorizontalRuleBox: inspectPaneInput reaches this and
    // must keep declining the Antigravity box shape, so it falls through to the cursor heuristic
    // that tells a rendered placeholder from half-typed operator input. Taking the input-box path
    // here would run that text through the placeholder allowlist and deliver a wake over typing
    // that begins with "Try "/"? "/"take " (task b811c304, finding f5cc261b).
    const allowBarePrompt = allowBarePromptForLine(lines, index)
    const inspection = tuiInputLineInspection(line, { allowBarePrompt })
    if (!inspection) continue
    if (inspection.status === 'user_input') {
      const styledLine = styledLines ? styledLines[index] ?? '' : ''
      if (!strictDim && styledLines && isTuiInputLineDim(styledLine)) {
        return { status: 'placeholder', inputPreview: inspection.inputPreview }
      }
    }
    return inspection
  }
  return null
}

function visibleRuleSeparatedPromptContent(lines: string[]): string | null {
  const start = inputLineScanStart(lines)
  for (let index = lines.length - 1; index >= start; index--) {
    if (!isInsideHorizontalRuleBox(lines, index)) continue
    const line = lines[index]
    if (!isTuiInputLineCandidate(line, { allowBarePrompt: true })) continue
    const match = /(?<![0-9])[>›❯](\s+|$)/.exec(line)
    if (!match) continue
    const promptEnd = match.index + match[0].length
    const closingOffset = lines.slice(index + 1).findIndex((l) => TUI_BOX_BORDER_LINE_PATTERN.test(l.trim()))
    const continuationRows = closingOffset > 0 ? lines.slice(index + 1, index + 1 + closingOffset) : []
    const tail = [
      line.slice(promptEnd),
      ...continuationRows
    ]
      .map((l) => l.replace(/[│┃]\s*$/, ''))
      .join(' ')
      .trim()
    if (!tail || isRenderedStatusPlaceholder(tail)) continue
    return tail
  }
  return null
}

// Best-effort detection of non-empty operator input in the target pane.
// Probe failure must not block a wake; existing behavior is preserved when tmux
// is unavailable or capture-pane cannot read the pane. Checks both a shell
// prompt on the last line and typed text inside a TUI input box in the tail,
// because agent CLIs keep status/footer rows below the input box.
export function inspectPaneInput(
  target: string,
  runner: TmuxRunner = defaultRunner,
  options: { tuiOnly?: boolean; includeBusy?: boolean } = {}
): PaneInputInspection {
  // Prefer a styling-aware capture (-e) so dim ghost suggestions can be told
  // apart from bright typed input regardless of their text. Fall back to the
  // plain capture (and its string-based placeholder detection) when styling is
  // unavailable, so behavior is preserved on older tmux or restricted panes.
  let styledLines: string[] | null = null
  let lines: string[]
  const styled = runner(['capture-pane', '-t', target, '-p', '-e'])
  if (styled.status === 0 && !isBinaryMissing(styled.error)) {
    styledLines = (styled.stdout || '').split('\n')
    lines = styledLines.map(stripAnsi)
  } else {
    const result = runner(['capture-pane', '-t', target, '-p'])
    if (result.status !== 0 || isBinaryMissing(result.error)) return { status: 'probe_failed' }
    lines = (result.stdout || '').split('\n')
  }
  const workFacts = options.includeBusy ? classifyPaneForRedrive({ lines, styledLines }, '') : null
  const busy = workFacts?.readable ? { busy: workFacts.busy } : {}
  const lastLine = lines.filter((line) => line.trim()).pop() ?? ''
  if (!options.tuiOnly && SHELL_PROMPT_INPUT_PATTERN.test(lastLine)) {
    const input = lastLine.replace(/^.*?[$%>#❯]\s/, '').trim()
    return { status: 'user_input', inputPreview: previewPaneInput(input), ...busy }
  }
  const cursor = readCursorPosition(target, runner)
  const currentTuiInput = currentTuiInputLineInspection(lines, styledLines, true, cursor)
  if (currentTuiInput) return { ...currentTuiInput, ...busy }
  if (!options.tuiOnly && shellInputPendingAtCursor(lines, cursor, styledLines)) {
    return { status: 'user_input', ...busy }
  }
  if (!options.tuiOnly && cursor.y < 0) {
    const ruleContent = visibleRuleSeparatedPromptContent(lines)
    if (ruleContent) {
      return { status: 'user_input', inputPreview: previewPaneInput(ruleContent), ...busy }
    }
  }
  return { status: 'empty', ...busy }
}

// Genuinely pending evidence only: an unsubmitted wake sitting in the input box, or a
// wake still queued behind the running tool call. A bare transcript scan for old
// "codorq-wake:" lines was removed deliberately — an ANSWERED wake stays rendered in
// the pane history for as long as it takes 80 lines of new output to scroll it off, so
// that scan vetoed every later wake to the pane forever, not just genuinely unanswered
// ones.
export function hasPendingAutomatedWakePromptInPane(
  target: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  const result = runner(['capture-pane', '-t', target, '-p'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return false
  const lines = (result.stdout || '').split('\n')
  const currentInput = currentTuiInputLineContent(lines)
  if (currentInput && AUTOMATED_WAKE_PROMPT_PATTERN.test(currentInput)) return true

  const tail = lines.slice(-80).join('\n')
  const queuedMarker = tail.search(QUEUED_MESSAGES_MARKER_PATTERN)
  if (queuedMarker >= 0 && AUTOMATED_WAKE_PROMPT_PATTERN.test(tail.slice(queuedMarker))) {
    return true
  }
  return queuedAutomatedWakeAboveInput(lines)
}

/**
 * A queued wake detected without relying on the CLI's marker wording at all.
 *
 * The marker is the CLI's own copy and has already been reworded once - 2.1.263 replaced "Messages
 * to be submitted after next tool call" with "Press up to edit queued messages". This fallback keys
 * on text Codorq itself wrote, the `codorq-wake:` prefix, so a third rewording does not silently
 * reintroduce duplicate wakes.
 *
 * The hard part is not finding a wake line; it is not finding one forever. An ANSWERED wake stays
 * in the capture as an echoed prompt row, and treating that as pending would suppress every future
 * wake for the life of the pane. So position decides, exactly as it does for the busy gate: a
 * queued wake is CONTIGUOUS with the input box, separated from it only by blank rows and box
 * decoration. Any real content row in between - a spinner, prose, tool output - means the wake
 * above it has already been consumed and what remains is history.
 */
function queuedAutomatedWakeAboveInput(lines: string[], inputLineIndex = currentTuiInputLineIndex(lines)): boolean {
  if (inputLineIndex === null) return false

  const start = Math.max(0, inputLineIndex - PENDING_INPUT_SCAN_LINES)
  for (let cursor = inputLineIndex - 1; cursor >= start; cursor--) {
    const line = lines[cursor]
    if (!line.trim() || PANE_DECORATION_ONLY_RE.test(line) || QUEUED_MESSAGES_MARKER_PATTERN.test(line)) continue
    return AUTOMATED_WAKE_PROMPT_PATTERN.test(line)
  }
  return false
}

const SHELL_COMMAND_NAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh'])

function paneCurrentCommand(target: string, runner: TmuxRunner): string | null {
  const result = runner(['display-message', '-p', '-t', target, '#{pane_current_command}'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return null
  const command = (result.stdout || '').trim()
  return command || null
}

export function isShellPromptPane(
  target: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  const command = paneCurrentCommand(target, runner)
  if (!command || !SHELL_COMMAND_NAMES.has(command)) return false
  const result = runner(['capture-pane', '-t', target, '-p'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return false
  const lastLine = (result.stdout || '').split('\n').filter((line) => line.trim()).pop() || ''
  return SHELL_PROMPT_INPUT_PATTERN.test(lastLine) || new RegExp(`(?<![0-9])${PROMPT_MARK_CHARS}\\s*$`).test(lastLine.trim())
}

export function hasPendingPaneInput(
  target: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  return inspectPaneInput(target, runner).status === 'user_input'
}

export function parseCursorOutput(raw: string): { x: number | null; y: number } {
  const trimmed = raw.trim()
  if (!trimmed) return { x: null, y: -1 }
  if (trimmed.includes(',')) {
    const parts = trimmed.split(',')
    if (parts.length !== 2) return { x: null, y: -1 }
    const xPart = parts[0].trim()
    const yPart = parts[1].trim()
    if (!xPart || !yPart) return { x: null, y: -1 }
    const parsedX = Number(xPart)
    const parsedY = Number(yPart)
    return {
      x: Number.isInteger(parsedX) && parsedX >= 0 ? parsedX : null,
      y: Number.isInteger(parsedY) && parsedY >= 0 ? parsedY : -1
    }
  }
  const parsed = Number(trimmed)
  return {
    x: null,
    y: Number.isInteger(parsed) && parsed >= 0 ? parsed : -1
  }
}

export function readCursorPosition(
  target: string,
  runner: TmuxRunner = defaultRunner
): { x: number | null; y: number } {
  const result = runner(['display-message', '-p', '-t', target, '#{cursor_x},#{cursor_y}'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return { x: null, y: -1 }
  return parseCursorOutput(result.stdout || '')
}

export function readCursorRow(target: string, runner: TmuxRunner): number {
  return readCursorPosition(target, runner).y
}

// The cursor sits on the input row; typed input can wrap across rows that
// carry no prompt char of their own (interactive line editors redraw with
// real newlines, so capture-pane -J cannot rejoin them). Walk up from the
// cursor to the nearest prompt marker and treat everything after it, down to
// the cursor row, as the current input. Scrollback above the cursor never
// participates, so old command echoes cannot pin the pane as busy.
function shellInputPendingAtCursor(
  lines: string[],
  cursor: { x: number | null; y: number },
  styledLines: string[] | null = null
): boolean {
  const cursorY = cursor.y
  if (cursorY < 0 || cursorY >= lines.length) return false
  // A prompt char at end-of-line is an EMPTY prompt (tmux strips the trailing
  // space); it must stop the walk, or it would run past the current prompt
  // into scrollback and misread old command echoes as input.
  const promptMark = new RegExp(`(?<![0-9])${PROMPT_MARK_CHARS}(\\s+|$)`)
  for (let y = cursorY; y >= 0 && y > cursorY - PENDING_INPUT_SCAN_LINES; y--) {
    const match = promptMark.exec(lines[y])
    if (!match) continue
    const promptEnd = match.index + match[0].length
    const tail = [
      lines[y].slice(promptEnd),
      ...lines.slice(y + 1, cursorY + 1)
    ]
      .map((line) => line.replace(/[│┃]\s*$/, ''))
      .join(' ')
    // A TUI's own status placeholder is not typed input, and this branch sees it whenever the
    // input-box inspection above declines the pane. Antigravity renders `> Accept-edits mode: ...`
    // with a horizontal rule between the input line and the footer; that rule makes
    // currentTuiInputLineInspection return null, so the pane falls through to this cursor
    // heuristic, whose prompt mark matches the placeholder's own `> ` and reads the hint text as
    // pending input. Every wake to an idle Antigravity pane was refused user_input_present for
    // that reason (task b811c304) even after the placeholder was allowlisted, because the
    // allowlist was only consulted on the path this shape never reaches.
    //
    // Deliberately the NARROW predicate, not isTuiPlaceholderHint: the text under the cursor here
    // may be the operator's own, so only shapes nobody types count as absent input.
    if (isRenderedStatusPlaceholder(tail)) return false

    return tail.trim().length > 0
  }
  return false
}

// Best-effort detection that an agent pane is already processing a turn.
// This is intentionally conservative: it only treats common agent status rows
// as busy so an idle prompt remains wakeable.
//
// The leading glyph is deliberately unenumerated rather than a fixed class
// like [•✻*]: Claude Code's spinner cycles through many different Unicode
// symbols as animation frames (a live incident captured "✢ Undulating…",
// which is outside any glyph list this function has ever enumerated), so any
// single non-alphanumeric symbol counts, and the glyph itself is optional —
// a shell/tool status line like "Running 1 shell command…" carries no glyph
// at all but is just as durable a busy signal. Glyph-less matching stays
// bounded to either a one-word spinner immediately followed by an ellipsis,
// or a structured status with a numeric work count; ordinary assistant prose
// such as "Working through the implications..." must not keep a settled pane
// classified as busy merely because it remains in the capture tail.
// The ellipsis is required after a glyph-led word, not optional: a spinner frame always carries
// one, while an agent's own bulleted prose does not. With it optional, a settled Antigravity pane
// summarising itself as "• Standing by in Presence Mode." matched this and was refused every wake
// as target_busy_agent_work_visible (task 685a2948) -- the exact failure the paragraph above says
// must not happen. The four named verbs keep their glyph-led, ellipsis-free form, since "● Working"
// is a status row in every CLI this runtime drives and nothing writes it as prose.
//
// Antigravity labels its progress row with a multi-word gerund ("⣷  Calling MCP tool...", "Reading
// resource", "Checking command"), which the single-word form never matched, so a pane mid tool call
// read as idle and received wake text (task 462f541f). A glyph-led gerund of up to four words counts
// when the ellipsis ends the row, which is where a status label puts it and prose rarely does.
const BUSY_PANE_INDICATOR_RE =
  /(?:^|\n)[ \t]*(?:[^\sA-Za-z0-9][ \t]+(?:(?:Working|Running|Processing|Thinking)(?:[ \t]*(?:…|\.\.\.|\([^)\n]*\)))*[ \t]*(?=\n|$)|[A-Z][a-z]+(?:-[a-z]+)*ing\b(?:…|\.\.\.)|[A-Z][a-z]+ing(?:[ \t]+[A-Za-z0-9-]+){1,4}(?:…|\.\.\.)[ \t]*(?=\n|$))|[A-Z][a-z]+(?:-[a-z]+)*ing(?:…|\.\.\.)|(?:Working|Running|Processing|Thinking)[ \t]+\d+[^\n]*(?:…|\.\.\.))/

// Antigravity's footer reads "esc to cancel" only while a turn is running (or a dialog waits on the
// operator) and falls back to the bare model name once the pane settles. It sits below the
// composer and names no label, so it holds for every progress label, including ones off screen.
const ANTIGRAVITY_ACTIVE_TURN_FOOTER_RE = /^\s*esc to cancel\b/

// Antigravity lists the commands it launched in a ruled region BELOW its composer, one row each,
// "● [20:53:48] node /Users/…/evi... running". The agent's turn can end while it waits for such a
// command (a browser QA matrix), so neither the spinner above the composer nor the "esc to cancel"
// footer is shown, yet the command finishing will start the next turn. A wake typed then landed in
// the composer of a pane running node (task 5dc87107, verbatim capture in its test). Only rows in the
// chrome below the composer count, so a command row left in scrollback cannot keep a pane busy. The
// walk starts at the bottom and steps over rules, the footer and the "↓ 1 more" overflow row; the
// first other line is the composer, which ends the region. It does not depend on finding the input
// line, which the "accept-edits · …" footer of this layout hides from the bare-prompt rule.
const ANTIGRAVITY_RUNNING_COMMAND_ROW_RE = /^\s*[^\sA-Za-z0-9]\s+\[\d{1,2}:\d{2}:\d{2}\]\s+\S.*\brunning\s*$/
const ANTIGRAVITY_COMMAND_OVERFLOW_ROW_RE = /^\s*↓\s+\d+\s+more\b/

function antigravityCommandRunningBelowComposer(lines: string[]): boolean {
  let footerSeen = false
  for (let cursor = lines.length - 1; cursor >= 0; cursor--) {
    const line = lines[cursor]
    if (ANTIGRAVITY_RUNNING_COMMAND_ROW_RE.test(line)) return true
    if (!line.trim() || PANE_DECORATION_ONLY_RE.test(line) || ANTIGRAVITY_COMMAND_OVERFLOW_ROW_RE.test(line)) continue
    if (!footerSeen && (TUI_FOOTER_PATTERN.test(line.trim()) || TUI_STATUS_FOOTER_PATTERN.test(line.trim()))) {
      footerSeen = true
      continue
    }
    return false
  }
  return false
}

/** Index of the pane's current input line, by the same rule the input inspection uses. */
function currentTuiInputLineIndex(lines: string[], options: { includeBareAntigravityFooter?: boolean } = {}): number | null {
  const start = inputLineScanStart(lines)
  for (let index = lines.length - 1; index >= start; index--) {
    const allowBarePrompt = allowBarePromptForLine(lines, index, options) || isInsideHorizontalRuleBox(lines, index)
    if (isTuiInputLineCandidate(lines[index], { allowBarePrompt })) return index
  }
  return null
}

// The whole composer, not just its prompt row. A long prompt wraps onto continuation rows below the
// "❯" row, and comparing only that first row let operator text typed after our prompt pass as our
// prompt alone, which a redrive Enter would then submit (task cc318fd1).
//
// Where a rule or box border closes the composer (Claude), every non-blank row up to it is composer
// content, including a paragraph the operator typed below a blank line. Codex's model/context
// footer likewise bounds its composer, so internal blanks cannot hide an operator paragraph.
// Unknown unbordered layouts still end at the first blank. Misreading a footer as content fails safe: the comparison no longer
// matches and no Enter is sent (finding 59de61b6).
function currentTuiComposerContent(lines: string[], separator = ' '): string | null {
  const first = currentTuiInputLineContent(lines)
  const index = currentTuiInputLineIndex(lines)
  if (first === null || index === null) return first
  const isClosingDecoration = (line: string) => Boolean(line.trim()) && PANE_DECORATION_ONLY_RE.test(line)
  const footer = codexComposerFooterIndex(lines)
  const closing = footer > index ? footer
    : lines.findIndex((line, cursor) => cursor > index && isClosingDecoration(line))
  const rows = [first]
  for (let cursor = index + 1; cursor < (closing >= 0 ? closing : lines.length); cursor++) {
    const line = lines[cursor]
    if (!line.trim()) {
      if (closing >= 0) continue
      break
    }
    rows.push(line.replace(/^\s*[│┃]/, '').replace(/[│┃]\s*$/, '').trim())
  }
  return rows.join(separator)
}

// Box borders and horizontal rules are decoration the CLI draws around the input line; they carry
// no status of their own and must not end the scan above it.
const PANE_DECORATION_ONLY_RE = /^[\s│┃╭╮╰╯─━┄┈|+]*$/

// Rows the CLI renders between its spinner and its input box while a turn is running. They are the
// runtime talking about itself, not output, so they are stepped over rather than treated as the end
// of the live region: with a message queued behind the running tool call, Claude renders the marker
// plus its "↳" continuation, pushing the spinner further from the input line.
//
// Self-notice rows belong to the same class and were missing. Captured from a genuinely mid-turn
// Claude Code 2.1.263 pane, the rows above the input box read:
//
//   ✻ Puzzling… (1m 59s · ↓ 4.3k tokens)
//                                    ✘ Auto-update failed · Run claude doctor
//   ────── (border)
//   ❯ (input)
//
// The notice sits between the spinner and the box, so the upward walk stopped on it, tested it for
// a busy indicator, found none, and reported an actively working pane as idle - which is precisely
// the mid-turn wake this task was filed for. The notice is not output and carries no status, so it
// is stepped over like any other meta row. Matched by its leading warning glyph rather than by its
// wording, because the text varies per notice while the shape does not.
const PANE_SELF_NOTICE_ROW_PATTERN = /^\s*[✘✗⚠❗]\s/
const PANE_META_ROW_RE = new RegExp(
  `${QUEUED_MESSAGES_MARKER_PATTERN.source}|^\\s*↳|${PANE_SELF_NOTICE_ROW_PATTERN.source}`,
  'i'
)

/**
 * Is the live region directly above the input line reporting work?
 *
 * A fixed count of lines cannot answer this. Two misses the queued-message layout, where the
 * spinner sits three content rows up, and three re-admits the stale "Running 1 shell command…" row
 * a finished turn leaves behind - so QA was right that no single number satisfies both (task
 * b8611307). The scan instead walks upward through decoration and meta rows and stops at the first
 * real content line: if that line is a status row, the turn is live; if it is prose or tool output,
 * the pane has settled and everything above it is history.
 */
function busyStatusDirectlyAboveInputDiagnostic(
  lines: string[],
  index: number
): { busy: boolean; reason?: 'codex_interrupt_footer' | 'codex_wrapped_status' | 'adjacent_status_indicator'; relativeRow: number | null } {
  const footer = codexComposerFooterIndex(lines)
  if (footer > index) {
    // Codex can keep running a quiet tool with only its interrupt footer visible.
    const interruptOffset = lines.slice(footer + 1).findIndex(line => /^\s*esc to interrupt\s*$/.test(line))
    if (interruptOffset >= 0) {
      return { busy: true, reason: 'codex_interrupt_footer', relativeRow: (footer + 1 + interruptOffset) - index }
    }
  }
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const line = lines[cursor]
    if (!line.trim() || PANE_DECORATION_ONLY_RE.test(line) || PANE_META_ROW_RE.test(line)) continue
    if (footer > index) {
      // The clock/status row wraps in narrow panes. Join only the adjacent native
      // status block, never across completed output to an old Working row.
      for (let start = cursor; start >= Math.max(0, cursor - 3); start--) {
        if (!lines[start].trim()) break
        const status = lines.slice(start, cursor + 1).map(row => row.trim()).join(' ')
        if (/^[•·]\s+(?:Working|Running|Thinking|Processing)\s+\(\d[^)]*\besc to interrupt\)$/.test(status)) {
          return { busy: true, reason: 'codex_wrapped_status', relativeRow: start - index }
        }
      }
    }
    if (BUSY_PANE_INDICATOR_RE.test(`\n${line}`)) {
      return { busy: true, reason: 'adjacent_status_indicator', relativeRow: cursor - index }
    }
    return { busy: false, relativeRow: null }
  }
  return { busy: false, relativeRow: null }
}

function busyStatusDirectlyAboveInput(lines: string[], index: number): boolean {
  return busyStatusDirectlyAboveInputDiagnostic(lines, index).busy
}

const NATIVE_DIALOG_CHOICE_RE = /^\s*(?:[❯›>]\s*)?([12])\.\s+\S/

/**
 * Whether the pane shows a provider's native decision dialog: the last visible rows hold a numbered
 * "1." / "2." choice list, the shape of a Claude permission prompt, and no input line other than its
 * own selected choice ("❯ 1. Yes" reads as a prompt row). Pasted text there would answer the dialog
 * instead of reaching the agent (QA 66cf976e). An unreadable or blank capture is not a dialog.
 */
export function hasNativeDecisionDialogInPane(target: string, runner: TmuxRunner = defaultRunner): boolean {
  const result = runner(['capture-pane', '-t', target, '-p'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return false
  const lines = (result.stdout || '').split('\n')
  return nativeDecisionDialogInCapture(lines)
}

function nativeDecisionDialogInCapture(lines: string[]): boolean {
  const inputIndex = currentTuiInputLineIndex(lines)
  if (inputIndex !== null && !NATIVE_DIALOG_CHOICE_RE.test(lines[inputIndex])) return false
  const choices = new Set(lines.filter((line) => line.trim()).slice(-12)
    .map((line) => NATIVE_DIALOG_CHOICE_RE.exec(line)?.[1])
    .filter(Boolean))
  return choices.has('1') && choices.has('2')
}

/**
 * Whether one readable capture shows an input line that is not a dialog's selected choice. A failed
 * probe, a blank capture or an unrecognised frame is not receptive. Ordinary wakes stay fail-open on
 * those; callers that must positively prove receptivity use this (QA 91006a12).
 */
export function hasReceptiveComposerInPane(target: string, runner: TmuxRunner = defaultRunner): boolean {
  const result = runner(['capture-pane', '-t', target, '-p'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return false
  const lines = (result.stdout || '').split('\n')
  const inputIndex = currentTuiInputLineIndex(lines)
  return inputIndex !== null && !NATIVE_DIALOG_CHOICE_RE.test(lines[inputIndex])
}

export type AgentPaneWorkObservation = 'busy' | 'idle' | 'unknown'

export type AgentPaneWorkClassifierReason =
  | 'claude_turn_lease'
  | 'capture_failed'
  | 'active_turn_footer'
  | 'running_command_below_composer'
  | 'codex_interrupt_footer'
  | 'codex_wrapped_status'
  | 'adjacent_status_indicator'
  | 'tail_status_indicator'
  | 'composer_idle'
  | 'unrecognized_no_indicator'

export interface AgentPaneWorkDiagnostic {
  observation: AgentPaneWorkObservation
  classifierReason: AgentPaneWorkClassifierReason
  composerRecognized: boolean
  activeFooter: boolean
  relativeRow: number | null
}

/**
 * Read whether a validated provider pane is busy, visibly idle, or cannot be
 * classified, along with sanitized structural diagnostics (no pane text).
 */
export function observeAgentWorkDiagnosticInPane(
  target: string,
  runner: TmuxRunner = defaultRunner,
  options: { family?: string; tmuxPaneId?: string; dataDir?: string } = {}
): AgentPaneWorkDiagnostic {
  const hasClaudeTurn = () => options.family === 'claude'
    && hasActiveClaudeTurnLease(options.tmuxPaneId, options.dataDir)
  if (hasClaudeTurn()) {
    return {
      observation: 'busy',
      classifierReason: 'claude_turn_lease',
      composerRecognized: false,
      activeFooter: false,
      relativeRow: null
    }
  }
  const result = runner(['capture-pane', '-t', target, '-p'])
  // The UserPromptSubmit hook can publish its lease while tmux is producing this snapshot.
  // Re-read after capture so a quiet tool phase cannot slip between the lease check and pane read.
  if (hasClaudeTurn()) {
    return {
      observation: 'busy',
      classifierReason: 'claude_turn_lease',
      composerRecognized: false,
      activeFooter: false,
      relativeRow: null
    }
  }
  if (result.status !== 0 || isBinaryMissing(result.error)) {
    return {
      observation: 'unknown',
      classifierReason: 'capture_failed',
      composerRecognized: false,
      activeFooter: false,
      relativeRow: null
    }
  }
  const lines = (result.stdout || '').split('\n')
  const inputLineIndex = currentTuiInputLineIndex(lines, { includeBareAntigravityFooter: true })
  const composerRecognized = inputLineIndex !== null

  const nonEmptyLines = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.trim().length > 0)
  const lastEntry = nonEmptyLines.at(-1)
  const activeFooter = Boolean(lastEntry && ANTIGRAVITY_ACTIVE_TURN_FOOTER_RE.test(lastEntry.line))
  if (activeFooter && lastEntry) {
    return {
      observation: 'busy',
      classifierReason: 'active_turn_footer',
      composerRecognized,
      activeFooter: true,
      relativeRow: inputLineIndex !== null ? lastEntry.index - inputLineIndex : null
    }
  }
  if (antigravityCommandRunningBelowComposer(lines)) {
    let runningIndex = -1
    for (let i = lines.length - 1; i >= 0; i--) {
      if (ANTIGRAVITY_RUNNING_COMMAND_ROW_RE.test(lines[i])) {
        runningIndex = i
        break
      }
    }
    return {
      observation: 'busy',
      classifierReason: 'running_command_below_composer',
      composerRecognized,
      activeFooter: false,
      relativeRow: inputLineIndex !== null && runningIndex >= 0 ? runningIndex - inputLineIndex : null
    }
  }

  if (inputLineIndex !== null) {
    const adj = busyStatusDirectlyAboveInputDiagnostic(lines, inputLineIndex)
    if (adj.busy && adj.reason) {
      return {
        observation: 'busy',
        classifierReason: adj.reason,
        composerRecognized: true,
        activeFooter: false,
        relativeRow: adj.relativeRow
      }
    }
    return {
      observation: 'idle',
      classifierReason: 'composer_idle',
      composerRecognized: true,
      activeFooter: false,
      relativeRow: null
    }
  }

  const tailStart = Math.max(0, lines.length - 30)
  const tailLines = lines.slice(tailStart)
  if (BUSY_PANE_INDICATOR_RE.test(tailLines.join('\n'))) {
    let matchOffset = -1
    for (let i = tailLines.length - 1; i >= 0; i--) {
      if (BUSY_PANE_INDICATOR_RE.test(`\n${tailLines[i]}`)) {
        matchOffset = i
        break
      }
    }
    return {
      observation: 'busy',
      classifierReason: 'tail_status_indicator',
      composerRecognized: false,
      activeFooter: false,
      relativeRow: matchOffset >= 0 ? (tailStart + matchOffset) - lines.length : null
    }
  }
  return {
    observation: 'unknown',
    classifierReason: 'unrecognized_no_indicator',
    composerRecognized: false,
    activeFooter: false,
    relativeRow: null
  }
}

export function observeAgentWorkInPane(
  target: string,
  runner: TmuxRunner = defaultRunner,
  options: { family?: string; tmuxPaneId?: string; dataDir?: string } = {}
): AgentPaneWorkObservation {
  return observeAgentWorkDiagnosticInPane(target, runner, options).observation
}

export function hasVisibleAgentWorkInPane(
  target: string,
  runner: TmuxRunner = defaultRunner,
  options: { family?: string; tmuxPaneId?: string; dataDir?: string } = {}
): boolean {
  return observeAgentWorkDiagnosticInPane(target, runner, options).observation === 'busy'
}

export function hasActiveClaudeTurnLease(tmuxPaneId?: string, dataDir?: string): boolean {
  if (!tmuxPaneId) return false
  if (!/^%\d+$/.test(tmuxPaneId)) return false
  const root = dataDir || process.env.CODORQ_DATA_DIR || process.env.CODORQ_DIR || join(homedir(), '.codorq')
  try {
    const state = JSON.parse(readFileSync(join(root, 'turn-activity', `pane-${tmuxPaneId}.json`), 'utf8'))
    if (!(state?.schemaVersion === 1 && state?.paneId === tmuxPaneId && state?.state === 'active')) return false
    return !hasClaudeTranscriptTurnEndedSince(state.sessionId, state.startedAt)
  } catch (error) {
    // Missing state is the normal idle case. An unreadable or partial marker is treated as busy:
    // lifecycle hooks write atomically, so corruption must not turn a live Claude turn into a wake.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

const CLAUDE_TRANSCRIPT_TAIL_BYTES = 256 * 1024

// Records Claude appends after a turn ends without starting another (QA d534106c), from the
// session transcripts on the reporting host. Queued prompts, attachments, local commands and
// compaction are prompt or turn activity, so they are deliberately absent.
const CLAUDE_IDLE_BOOKKEEPING_TYPES = new Set([
  'agent-setting',
  'ai-title',
  'artifact-autoreact-ledger',
  'artifact-comment-monitor',
  'atis-latch',
  'bridge-session',
  'cost-state',
  'file-history-snapshot',
  'frame-link',
  'last-prompt',
  'mode',
  'permission-mode'
])
const CLAUDE_IDLE_SYSTEM_SUBTYPES = new Set(['away_summary', 'informational'])

/**
 * Whether the session's own Claude transcript proves that the turn behind a marker already ended
 * (task cd44eb68). The marker is cleared by the Stop hook, which never runs when a turn ends in an
 * API error and can be cut short across a host sleep, so a finished turn could hold its pane busy
 * forever. Claude writes a `system/turn_duration` record when a turn ends, after its Stop hooks, so
 * the turn is over only when that record is newer than the marker and nothing follows it except
 * the idle bookkeeping records below. A missing or unreadable transcript, a record this does not
 * recognise, or any later turn or prompt activity leaves the marker busy. Age alone never retires
 * a marker.
 */
export function hasClaudeTranscriptTurnEndedSince(sessionId: unknown, startedAt: unknown): boolean {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9-]+$/.test(sessionId)) return false
  const since = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN
  if (!Number.isFinite(since)) return false
  const projectsDir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  let fd: number | undefined
  try {
    const transcript = readdirSync(projectsDir)
      .map((project) => join(projectsDir, project, `${sessionId}.jsonl`))
      .find((path) => existsSync(path))
    if (!transcript) return false
    fd = openSync(transcript, 'r')
    const size = fstatSync(fd).size
    const length = Math.min(size, CLAUDE_TRANSCRIPT_TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    const lines = buffer.toString('utf8').split('\n')
    // The first line of a partial tail can start mid-record.
    if (length < size) lines.shift()
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!lines[index].trim()) continue
      let record: { type?: unknown; subtype?: unknown; timestamp?: unknown } | null
      try {
        record = JSON.parse(lines[index])
      } catch {
        // A record still being written, or one this cannot read, may be live turn activity.
        return false
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) return false
      if (typeof record.type === 'string' && CLAUDE_IDLE_BOOKKEEPING_TYPES.has(record.type)) continue
      if (record.type !== 'system' || typeof record.subtype !== 'string') return false
      if (CLAUDE_IDLE_SYSTEM_SUBTYPES.has(record.subtype)) continue
      if (record.subtype !== 'turn_duration') return false
      const at = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
      return Number.isFinite(at) && at > since
    }
    return false
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export type OpenCodeTuiPaneState =
  | { state: 'idle' }
  | { state: 'busy' }
  | { state: 'pending_wake' }
  | { state: 'user_input'; inputPreview: string }
  | { state: 'pending_decision' }
  | { state: 'unknown' }

// The native OpenCode TUI draws none of the markers the generic pane inspection keys on: its input
// box is a bare "┃" border with no prompt glyph, so currentTuiInputLineIndex never finds it and a
// wake would fall through to the 30-line busy scan and an "empty" input verdict. Its own footer is
// unambiguous instead: "esc interrupt" is rendered only while a turn is running, and the footer
// disappears entirely behind a modal (permission prompt, usage-limit dialog), which is exactly the
// state a wake must never type into. Captures: tests/fixtures/opencode-tui/*.txt.
const OPENCODE_FOOTER_RE = /\bctrl\+p commands\s*$/
const OPENCODE_WRAPPED_FOOTER_KEY_RE = /\bctrl\+p\s*$/
const OPENCODE_WRAPPED_FOOTER_LABEL_RE = /\bcommands\s*$/
const OPENCODE_BUSY_FOOTER_RE = /\besc interrupt\b/
const OPENCODE_INPUT_BOTTOM_RE = /^\s*╹▀/
const OPENCODE_INPUT_BORDER_RE = /^\s*┃/
const OPENCODE_MODEL_LINE_RE = /^\S+ · \S/
const OPENCODE_PLACEHOLDER_RE = /^Ask anything\.\.\./
const OPENCODE_DIALOG_CLOSE_RE = /\besc\s*$/

export function detectOpenCodeTuiPaneState(lines: string[]): OpenCodeTuiPaneState {
  return parseOpenCodeTuiComposer(lines).state
}

// The pane state plus the text in the input box, with wrapped rows joined by a single space.
// `typed` is undefined whenever the box itself could not be located.
export function parseOpenCodeTuiComposer(lines: string[]): { state: OpenCodeTuiPaneState; typed?: string } {
  let footerIndex = -1
  let footerText = ''
  for (let index = lines.length - 1; index >= 0; index--) {
    if (OPENCODE_FOOTER_RE.test(lines[index])) {
      footerIndex = index
      footerText = lines[index]
      break
    }
    // OpenCode 1.18.18 session view at narrow widths wraps the command label below
    // its key. The left-hand workspace path may wrap on the same two rows. Require
    // exact column alignment so unrelated "commands" text cannot make a box idle.
    const keyColumn = lines[index].search(OPENCODE_WRAPPED_FOOTER_KEY_RE)
    const labelColumn = lines[index + 1]?.search(OPENCODE_WRAPPED_FOOTER_LABEL_RE) ?? -1
    if (keyColumn >= 0 && keyColumn === labelColumn) {
      footerIndex = index + 1
      footerText = `${lines[index]} ${lines[index + 1]}`
      break
    }
  }
  if (footerIndex === -1) {
    return { state: lines.some((line) => OPENCODE_DIALOG_CLOSE_RE.test(line)) ? { state: 'pending_decision' } : { state: 'unknown' } }
  }
  if (OPENCODE_BUSY_FOOTER_RE.test(footerText)) return { state: { state: 'busy' } }

  let bottom = footerIndex - 1
  while (bottom >= 0 && !OPENCODE_INPUT_BOTTOM_RE.test(lines[bottom])) bottom--
  if (bottom < 0) return { state: { state: 'unknown' } }
  const box: string[] = []
  for (let index = bottom - 1; index >= 0 && OPENCODE_INPUT_BORDER_RE.test(lines[index]); index--) {
    box.unshift(lines[index].replace(OPENCODE_INPUT_BORDER_RE, '').trim())
  }
  // The model indicator is always the last box line and OpenCode separates it from the typed area
  // with an empty border line. A last line that merely looks like "word · rest" without that
  // separator is the operator's own text and stays; misreading it as the indicator would empty the
  // box and turn a half-typed prompt into the one verdict that permits injection.
  if (box.length >= 2 && box[box.length - 2] === '' && OPENCODE_MODEL_LINE_RE.test(box[box.length - 1])) box.pop()
  const content = box.filter((line) => line && !OPENCODE_PLACEHOLDER_RE.test(line))
  if (content.length === 0) return { state: { state: 'idle' }, typed: '' }
  // Rows are joined with one space (OpenCode wraps at word boundaries); whitespace inside a row is
  // only collapsed, never removed, so a changed word boundary still reads as different text.
  const typed = content.map((row) => row.replace(/\s+/g, ' ')).join(' ')
  if (AUTOMATED_WAKE_PROMPT_PATTERN.test(typed)) return { state: { state: 'pending_wake' }, typed }
  return { state: { state: 'user_input', inputPreview: previewPaneInput(typed) }, typed }
}

export function inspectOpenCodeTuiPane(
  target: string,
  runner: TmuxRunner = defaultRunner
): OpenCodeTuiPaneState {
  const result = runner(['capture-pane', '-t', target, '-p'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return { state: 'unknown' }
  return detectOpenCodeTuiPaneState((result.stdout || '').split('\n'))
}


/**
 * Pane facts the Enter-only redrive decision consumes (task 1d517aed).
 *
 * A discriminated union rather than a record with a `readable` flag beside four booleans, because
 * an unreadable pane has no honest value for the other fields and `false` is the dangerous one: it
 * reads as "not busy, no modal, no user input", which is the shape that permits a keystroke. With
 * the union there is no unreadable value carrying fabricated liveness, and the caller cannot forget
 * to check.
 */
export type PaneRedriveFacts =
  | { readable: false }
  | {
      readable: true
      /** Same literals as the decision core's `ComposerContent`; the service maps one to the other. */
      composer: 'exact_prompt' | 'queued' | 'other_content' | 'empty' | 'unreadable'
      busy: boolean
      modal: boolean
      userInput: boolean
    }

/**
 * Whether the composer holds our injected prompt and nothing else.
 *
 * Exact equality after whitespace normalisation is the main case. The substring branch exists
 * because a wake prompt is longer than a narrow pane's input box, so the box renders only a window
 * onto it and equality would fail on every real pane. Requiring the rendered content to be a
 * CONTIGUOUS substring of our own prompt is what keeps that loose branch safe: any character the
 * operator adds breaks containment, so appended typing can never read as our prompt alone.
 *
 * The residual case the substring branch cannot separate is an operator who DELETED part of our
 * prompt -- that is still a substring, and Enter would submit a truncated wake. That is a wasted
 * wake rather than a destroyed message, and it is indistinguishable from a scrolled render without
 * a cursor-column probe, so it is accepted deliberately.
 *
 * A `[Pasted text #N]` marker is deliberately NOT accepted. It proves a paste was collapsed, not
 * WHOSE paste, so a redrive would submit whatever the operator pasted most recently.
 */
function isExactInjectedPrompt(content: string, prompt: string, strict = false): boolean {
  // The context percentage is the one runtime-chosen value that changes between two deliveries of
  // the same directive, so a directive stranded at 51% is still ours when the next tick says 53%.
  const normalise = (value: string): string =>
    value
      .replace(/\s+/g, ' ')
      .replace(/\bcontext at \d+(?:\.\d+)?%/g, 'context at N%')
      .replace(/\b(codorq-(?:compact|clear):\s*)\d+(?:\.\d+)?%/g, '$1N%')
      .trim()
  const seen = normalise(content)
  const expected = normalise(prompt)
  if (!seen || !expected) return false
  if (seen === expected) return true
  // TUI wrapping can split a token (for example a cycle UUID). Only row
  // boundaries may omit whitespace; characters within each row still match exactly.
  if (content.includes('\n')) {
    const rows = content.split('\n').map(normalise).filter(Boolean)
    const escaped = rows.map(row => row.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    if (new RegExp(`^${escaped.join('\\s*')}$`).test(expected)) return true
  }
  return !strict && expected.includes(seen) &&
    (AUTOMATED_WAKE_PROMPT_PATTERN.test(seen) || RUNTIME_DIRECTIVE_PROMPT_PATTERN.test(seen))
}

// This describes syntax, not who typed it; even an exact repeated runtime prompt
// never grants Enter authority. Suffixes and arbitrary human text remain drafts.
export function readRoutineWakeComposer(
  lines: string[],
  prompts: readonly string[]
): { kind: 'single' | 'duplicate'; content: string } | null {
  const content = currentTuiComposerContent(lines, '\n')
  if (!content?.trim().startsWith('codorq-wake:')) return null
  const parts = content.split(/(?=codorq-wake:)/).filter(part => part.trim())
  if (!parts.every(part => prompts.some(prompt => isExactInjectedPrompt(part, prompt, true)))) return null
  return { kind: parts.length === 1 ? 'single' : 'duplicate', content: content.trim() }
}

export function classifyRoutineWakeComposer(lines: string[], prompts: readonly string[]): 'single' | 'duplicate' | null {
  return readRoutineWakeComposer(lines, prompts)?.kind ?? null
}

export function inspectRoutineWakeComposerDetail(
  target: string,
  prompts: readonly string[],
  runner: TmuxRunner = defaultRunner
): { kind: 'single' | 'duplicate'; content: string } | null {
  const capture = runner(['capture-pane', '-t', target, '-p'])
  if (capture.status !== 0 || capture.error) return null
  return readRoutineWakeComposer((capture.stdout || '').split('\n'), prompts)
}

export function inspectAutomatedWakeStateInPane(
  target: string,
  prompts: readonly string[],
  runner: TmuxRunner = defaultRunner
): { routine: { kind: 'single' | 'duplicate'; content: string } | null; hasPendingAutomatedWake: boolean } {
  const capture = runner(['capture-pane', '-t', target, '-p'])
  if (capture.status !== 0 || isBinaryMissing(capture.error)) {
    return { routine: null, hasPendingAutomatedWake: false }
  }
  const lines = (capture.stdout || '').split('\n')
  const routine = readRoutineWakeComposer(lines, prompts)
  const currentInput = currentTuiInputLineContent(lines)
  if (currentInput && AUTOMATED_WAKE_PROMPT_PATTERN.test(currentInput)) {
    return { routine, hasPendingAutomatedWake: true }
  }
  const tail = lines.slice(-80).join('\n')
  const queuedMarker = tail.search(QUEUED_MESSAGES_MARKER_PATTERN)
  const hasPendingAutomatedWake = queuedMarker >= 0 && AUTOMATED_WAKE_PROMPT_PATTERN.test(tail.slice(queuedMarker))
  return { routine, hasPendingAutomatedWake }
}

export function inspectRoutineWakeComposer(target: string, prompts: readonly string[], runner: TmuxRunner = defaultRunner): 'single' | 'duplicate' | null {
  return inspectRoutineWakeComposerDetail(target, prompts, runner)?.kind ?? null
}

/**
 * Whether the composer holds a codorq-clear/codorq-compact directive the runtime typed and nobody
 * submitted. Callers use it to name that state instead of reading runtime text as operator input.
 */
export function hasStrandedRuntimeDirectiveInPane(
  target: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  const result = runner(['capture-pane', '-t', target, '-p'])
  if (result.status !== 0 || isBinaryMissing(result.error)) return false
  const currentInput = currentTuiInputLineContent((result.stdout || '').split('\n'))
  return Boolean(currentInput && RUNTIME_DIRECTIVE_PROMPT_PATTERN.test(currentInput))
}

export function isRuntimeDirectivePrompt(prompt: string): boolean {
  return RUNTIME_DIRECTIVE_PROMPT_PATTERN.test(prompt)
}

/**
 * Classify a single capture into the facts a redrive needs.
 *
 * Pure, and taking the capture rather than a target, so the whole fact set comes from ONE read of
 * the pane. Deriving these from separate `capture-pane` calls -- reusing `hasVisibleAgentWorkInPane`
 * and `hasPendingAutomatedWakePromptInPane` as they stand -- would let a turn start between two
 * reads and produce a fact set describing no moment that ever existed: an idle composer from the
 * first read and a not-yet-busy pane from the second, which is precisely the combination that
 * permits Enter.
 *
 * It also cannot reuse those two functions for a second reason: both return `false` on probe
 * failure, which is the correct fail-OPEN trade for delivering a prompt and the wrong one for
 * submitting it.
 */
export function classifyPaneForRedrive(
  capture: { lines: string[]; styledLines: string[] | null },
  prompt: string,
  options: { strictPrompt?: boolean; claudeComposer?: boolean; claudePaneWidth?: number } = {}
): PaneRedriveFacts {
  const { lines, styledLines } = capture
  if (options.claudeComposer) return classifyClaudeWakeComposer(lines, prompt, options.claudePaneWidth, styledLines)
  const inputLineIndex = currentTuiInputLineIndex(lines)
  const currentInput = currentTuiComposerContent(lines, '\n')

  const tail = lines.slice(-80).join('\n')
  const queuedMarker = tail.search(QUEUED_MESSAGES_MARKER_PATTERN)
  const queued = (queuedMarker >= 0 && AUTOMATED_WAKE_PROMPT_PATTERN.test(tail.slice(queuedMarker))) ||
    queuedAutomatedWakeAboveInput(lines)

  // Order matters: our own prompt sitting in the box is checked before the queued scan, because a
  // pane can show both -- an earlier wake queued above the box and ours still in it -- and the one
  // in the box is the one an Enter would submit.
  let composer: 'exact_prompt' | 'queued' | 'other_content' | 'empty'
  if (currentInput != null && isExactInjectedPrompt(currentInput, prompt, options.strictPrompt)) {
    composer = 'exact_prompt'
  } else if (options.strictPrompt && currentInput?.trim() && !CODEX_SUGGESTION_PLACEHOLDERS.has(currentInput.trim())) {
    composer = 'other_content'
  } else if (queued) {
    composer = 'queued'
  } else if (inputLineIndex === null) {
    // A readable pane with no identifiable input line: a full-screen dialog, a pager, copy mode, or
    // a family whose box shape this classifier declines. Our prompt is not in a composer we can
    // see, so there is nothing to submit.
    composer = 'empty'
  } else {
    const inspection = currentTuiInputLineInspection(lines, styledLines)
    composer = inspection?.status === 'user_input' ? 'other_content' : 'empty'
  }

  // Only content that is NOT ours counts as user input. The inspection reports `user_input` for any
  // bright text in the box including the prompt we put there, so reading it directly would refuse
  // every redrive with `user_input_present` and make this slice dead code.
  const inspection = composer === 'exact_prompt' || composer === 'queued'
    ? null
    : currentTuiInputLineInspection(lines, styledLines)
  const userInput = inspection?.status === 'user_input' || Boolean(options.strictPrompt && composer === 'other_content')

  const busy = (inputLineIndex !== null && codexComposerFooterIndex(lines) > inputLineIndex && queued) || antigravityCommandRunningBelowComposer(lines) || (inputLineIndex !== null
    ? busyStatusDirectlyAboveInput(lines, inputLineIndex)
    : BUSY_PANE_INDICATOR_RE.test(tail))

  // Use the existing numbered-choice dialog detector on this same capture, so
  // modal and composer facts cannot come from different frames. OpenCode's
  // footer-based detector remains scoped to its own recognisable native box.
  const looksLikeOpenCode = lines.some((line) =>
    OPENCODE_INPUT_BORDER_RE.test(line) || OPENCODE_INPUT_BOTTOM_RE.test(line) || OPENCODE_FOOTER_RE.test(line))
  const modal = (looksLikeOpenCode && detectOpenCodeTuiPaneState(lines).state === 'pending_decision') || nativeDecisionDialogInCapture(lines)

  return { readable: true, composer, busy, modal, userInput }
}

const CLAUDE_COMPOSER_OPENING = /^[─━═]{3,}/
const CLAUDE_COMPOSER_RULE = /^[─━═]{3,}\s*$/
const CLAUDE_COMPOSER_FOOTER = /^\s*(?:[⏵⏸]|\? for shortcuts|esc to interrupt|\[(?:Claude|Opus|Sonnet|Haiku|Fable)\b|[█▓▒░]|[\uFFFD█▓▒░]+(?:\s+[\uFFFD█▓▒░]+)*\s+\d+(?:\.\d+)?%(?:\s*\|\s*\d+(?:\.\d+)?[KMG]?\/\d+(?:\.\d+)?[KMG]?(?:\s*\|\s*(?:⏱\uFE0F?\s*)?(?:\d+h\s+)?\d+m\s+\d+s)?)?\s*$|\d+\s+tokens\s*$|tmux\s+focus-events\b)/i

// The composer text width is the pane width less the "❯ " marker and a right margin. The margin is
// not pinned against every Claude Code release, so a few widths are tried; a break far from the
// right edge, such as an operator line break, still matches none of them.
const CLAUDE_COMPOSER_WRAP_MARGINS = [2, 3, 4, 5, 6]

// Claude Code wraps the composer like wrap-ansi with `hard: true, trim: false`, measured on Claude
// Code 2.1.332 at 39, 40, 41, 61, 74 and 101 columns (task d37f46e5). A word wider than a row is
// split to fill the current row, so a 37-character cycle id breaks mid-token in a 40-column pane.
// The separator after an exactly full row opens the next row and takes one column there without
// being drawn. Returned rows are the drawn text, without that space or trailing padding.
function wrapComposerWords(text: string, width: number): string[] {
  const rows: string[] = []
  let row = ''
  let used = 0
  const startRow = () => {
    rows.push(row)
    row = ''
    used = 0
  }
  for (const [index, word] of text.split(' ').entries()) {
    const characters = [...word]
    if (index > 0) {
      if (used >= width) startRow()
      row += ' '
      used++
    }
    if (characters.length > width) {
      const breaksStartingThisRow = 1 + Math.floor((characters.length - (width - used) - 1) / width)
      const breaksStartingNextRow = Math.floor((characters.length - 1) / width)
      if (breaksStartingNextRow < breaksStartingThisRow) startRow()
      for (const [position, character] of characters.entries()) {
        if (used + 1 > width) startRow()
        row += character
        used++
        if (used === width && position < characters.length - 1) startRow()
      }
      continue
    }
    if (used + characters.length > width && used > 0 && characters.length > 0) startRow()
    row += word
    used += characters.length
  }
  rows.push(row)
  return rows.map(wrapped => wrapped.trim())
}

// Rows are the runtime's own prompt only when wrapping it at the composer width reproduces every
// row exactly. A differing, missing or extra row, or a break at any other place, is other content.
function isClaudeComposerWrapOf(prompt: string, rows: string[], paneWidth: number): boolean {
  return CLAUDE_COMPOSER_WRAP_MARGINS.some(margin => {
    const wrapped = wrapComposerWords(prompt, paneWidth - margin)
    return wrapped.length === rows.length && wrapped.every((row, index) => row === rows[index])
  })
}

function readClaudeComposerRows(lines: string[]): { opening: number; closing: number; content: string; continuations: string[] } | null {
  let closing = lines.length - 1
  while (closing >= 0 && !CLAUDE_COMPOSER_RULE.test(lines[closing])) {
    if (lines[closing].trim() && !CLAUDE_COMPOSER_FOOTER.test(lines[closing])) return null
    closing--
  }
  let opening = closing - 1
  while (opening >= 0 && !CLAUDE_COMPOSER_OPENING.test(lines[opening])) opening--
  // Current Claude Code renders the prompt as ❯ + U+00A0, and -J keeps the row's
  // right padding to the pane width.
  const first = opening >= 0 && /^❯(?:[  ](.*)|$)/.exec(lines[opening + 1])
  if (!first) return null
  const continuations = lines.slice(opening + 2, closing)
  if (continuations.some(line => line.trim() && !line.startsWith('  '))) return null
  // capture-pane -J joins terminal soft wraps, but in the alternate screen Claude hard-wraps the
  // composer itself, so its rows stay separate. Other row boundaries can be operator-entered line
  // breaks. Trailing spaces are layout padding; accepted limit: typed trailing-only spaces are
  // indistinguishable from it.
  return { opening, closing, content: (first[1] ?? '').replace(/ +$/, ''), continuations }
}

// A fresh paste can still be painting: its composer rows, ignoring how they wrap, spell only the
// start of the directive. Rows that spell all of it without an exact frame are not still painting.
// Neither proves ownership; only an exact frame can do that.
function isClaudeComposerStillPainting(prompt: string, lines: string[], allowEmpty = false): boolean {
  const rows = readClaudeComposerRows(lines)
  if (!rows) return false
  const drawn = [rows.content, ...rows.continuations].join('').replace(/\s+/g, '')
  const whole = prompt.replace(/\s+/g, '')
  return (allowEmpty || drawn.length > 0) && drawn.length < whole.length && whole.startsWith(drawn)
}

// A generic prompt scan can see nothing when Claude scrolls the editable region.
// Only the complete final rule pair and its leading prompt can prove emptiness or
// full ownership. A collapsed paste, overflow indication or unexpected row is content.
//
// Screen rows cannot tell a renderer wrap from a newline typed in the editor. Several rows are the
// runtime's prompt only for `paneWidth`: the width read from the pane during the same fresh paste,
// into a composer verified empty just before it, and matching the frame's rule. A delayed
// submit-only redrive passes none, so wrapped rows stay other content and take the alert path.
function classifyClaudeWakeComposer(
  lines: string[],
  prompt: string,
  paneWidth?: number,
  styledLines?: string[] | null
): PaneRedriveFacts {
  const rows = readClaudeComposerRows(lines)
  if (!rows) return { readable: false }
  const { opening, closing, content, continuations } = rows
  // An all-dim (SGR 2) single-row composer placeholder such as `Try "…"` renders on an empty
  // Claude Code composer; any non-dim character keeps it occupied (operator input).
  const dimPlaceholder = continuations.length === 0 && content.length > 0 &&
    Boolean(styledLines && isTuiInputLineDim(styledLines[opening + 1] ?? ''))
  const exact = continuations.length === 0
    ? !dimPlaceholder && content === prompt
    : paneWidth !== undefined && [...lines[opening].trim()].length === paneWidth &&
      isClaudeComposerWrapOf(prompt, [content, ...continuations.map(line => line.slice(2).replace(/ +$/, ''))], paneWidth)
  const otherContent = !exact && (continuations.length > 0 || (content.length > 0 && !dimPlaceholder))
  // Current Claude Code appends the interrupt hint to the mode row ("⏵⏵ … · esc to interrupt"),
  // and a notice row can separate the spinner from the composer. Scan above the
  // opening rule so its session label cannot obscure a spinner or queued wake.
  const busy = busyStatusDirectlyAboveInput(lines, opening) || lines.slice(closing + 1).some(line => /\besc to interrupt\b/i.test(line))
  const queued = queuedAutomatedWakeAboveInput(lines, opening)
  return {
    readable: true,
    composer: exact ? 'exact_prompt' : otherContent ? 'other_content' : queued ? 'queued' : 'empty',
    busy,
    modal: nativeDecisionDialogInCapture(lines),
    userInput: otherContent
  }
}

/**
 * Read a pane once and classify it for a redrive decision.
 *
 * Prefers the styling-aware capture for the same reason `inspectPaneInput` does: dim ghost
 * suggestions are told from bright typed text by SGR attributes, not by their wording. Unlike that
 * function, a total probe failure is reported as unreadable instead of as an empty pane.
 */
export function probePaneForRedrive(
  target: string,
  prompt: string,
  runner: TmuxRunner = defaultRunner,
  options: { strictPrompt?: boolean; claudeComposer?: boolean } = {}
): PaneRedriveFacts {
  // A plain tmux capture can erase the only evidence of a whitespace edit.
  const preserveSpaces = options.claudeComposer ? ['-J'] : []
  const styled = runner(['capture-pane', '-t', target, '-p', ...preserveSpaces, '-e'])
  if (styled.status === 0 && !isBinaryMissing(styled.error)) {
    const styledLines = (styled.stdout || '').split('\n')
    return classifyPaneForRedrive({ styledLines, lines: styledLines.map(stripAnsi) }, prompt, options)
  }
  const plain = runner(['capture-pane', '-t', target, '-p', ...preserveSpaces])
  if (plain.status !== 0 || isBinaryMissing(plain.error)) return { readable: false }
  return classifyPaneForRedrive({ lines: (plain.stdout || '').split('\n'), styledLines: null }, prompt, options)
}

export function buildSetBufferArgs(bufferName: string, input: string): string[] {
  return ['set-buffer', '-b', bufferName, '--', input]
}

export function buildPasteBufferArgs(target: string, bufferName: string): string[] {
  return ['paste-buffer', '-p', '-b', bufferName, '-t', target]
}

export function buildDeleteBufferArgs(bufferName: string): string[] {
  return ['delete-buffer', '-b', bufferName]
}

function buildInputBufferName(): string {
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `codorq-input-${process.pid}-${nonce}`
}

function pasteTextToTarget(
  target: string,
  input: string,
  runner: TmuxRunner,
  beforePaste?: () => void
): void {
  const bufferName = buildInputBufferName()
  runOrThrow(runner, buildSetBufferArgs(bufferName, input))
  try {
    beforePaste?.()
    runOrThrow(runner, buildPasteBufferArgs(target, bufferName))
  } finally {
    const result = runner(buildDeleteBufferArgs(bufferName))
    if (isBinaryMissing(result.error)) throw new TmuxNotInstalled()
  }
}

export function capturePaneText(
  target: string,
  runner: TmuxRunner
): string {
  return runOrThrow(runner, ['capture-pane', '-t', target, '-p', '-J']).stdout
}

interface VerificationCapture {
  text: string
  lines: string[]
  styledLines: string[] | null
}

// Styling-aware capture for post-injection verification: the styled lines let
// the pending check tell a dim ghost suggestion from bright unsubmitted input.
// Falls back to the plain capture when -e is unavailable.
function captureForVerification(target: string, runner: TmuxRunner): VerificationCapture {
  const styled = runner(['capture-pane', '-t', target, '-p', '-J', '-e'])
  if (styled.status === 0 && !isBinaryMissing(styled.error)) {
    const styledLines = (styled.stdout || '').split('\n')
    const lines = styledLines.map(stripAnsi)
    return { text: lines.join('\n'), lines, styledLines }
  }
  const text = capturePaneText(target, runner)
  return { text, lines: text.split('\n'), styledLines: null }
}

function verificationCaptureFromText(text: string): VerificationCapture {
  return { text, lines: text.split('\n'), styledLines: null }
}

function previewInput(input: string): string {
  return input.length <= 120 ? input : `${input.slice(0, 117)}...`
}

function isPromptStillPending(capture: string, input: string): boolean {
  const needle = pendingInputNeedle(input)
  if (!needle) return false
  const lines = capture.split('\n')
  const promptLine = lines.filter((line) => line.trim()).pop() ?? ''
  if (SHELL_PROMPT_INPUT_PATTERN.test(promptLine) && promptLine.includes(needle)) return true
  const currentTuiInput = currentTuiInputLineContent(lines)
  return currentTuiInput != null && currentTuiInput.includes(needle)
}

function pendingInputNeedle(input: string): string {
  if (!input) return ''
  return input.split('\n')[0].slice(0, 40).trim()
}

// Claude/Fable collapses a bracketed multi-line paste into this marker in the
// input line, so the injected text itself is never visible in a capture.
const PASTED_TEXT_PLACEHOLDER_PATTERN = /\[Pasted text(?:\s*#\d+)?(?:\s*\+\d+\s+lines)?\]/i

// The needle check alone false-negatives on live Claude/Fable panes: a
// multi-line paste collapses into a "[Pasted text #N +M lines]" marker and a
// long single-line prompt scrolls so only its tail is visible. After an
// injection the input line was verified empty, so ANY bright non-placeholder
// content left in it means the prompt is still pending unsubmitted.
function isInjectedPromptStillPending(capture: VerificationCapture, input: string): boolean {
  if (isPromptStillPending(capture.text, input)) return true
  const currentContent = currentTuiInputLineContent(capture.lines)
  if (currentContent != null && PASTED_TEXT_PLACEHOLDER_PATTERN.test(currentContent)) return true
  const inspection = currentTuiInputLineInspection(capture.lines, capture.styledLines)
  return inspection?.status === 'user_input'
}

// A successful tmux `paste-buffer` only means tmux accepted the buffer; it does not
// prove that the target TUI inserted the text. Require positive insertion evidence
// before sending Enter so a dropped paste cannot become a blank submission. A busy
// turn is also valid evidence: some providers consume the paste and redraw the turn
// before the verification capture arrives.
function isInjectedPromptInsertionVerified(capture: VerificationCapture, input: string): boolean {
  if (isPromptStillPending(capture.text, input)) return true
  const current = currentTuiInputLineContent(capture.lines)
  if (current != null && PASTED_TEXT_PLACEHOLDER_PATTERN.test(current)) return true
  if (BUSY_PANE_INDICATOR_RE.test(capture.text)) return true
  // A provider may consume a very short wake before the capture observer sees the
  // input line. A recognizable TUI/shell prompt is still positive pane evidence;
  // an empty or newline-only capture is not.
  const lastLine = capture.lines.filter((line) => line.trim()).pop() ?? ''
  if (current != null || SHELL_PROMPT_INPUT_PATTERN.test(lastLine) || new RegExp(`(?<![0-9])${PROMPT_MARK_CHARS}\\s*$`).test(lastLine.trim())) return true
  return false
}

// Submission must have a positive pane acknowledgement, not merely the absence of
// the injected needle. A non-empty provider redraw or a changed capture from the
// inserted state proves that the submit was observed; blank/newline-only captures do
// not, and are therefore retried only through the bounded submit phase.
function isInjectedPromptSubmissionAcknowledged(
  capture: VerificationCapture,
  insertionCapture: VerificationCapture,
  input: string
): boolean {
  if (isInjectedPromptStillPending(capture, input)) return false
  if (!capture.text.trim()) return false
  if (BUSY_PANE_INDICATOR_RE.test(capture.text)) return true
  return capture.text !== insertionCapture.text && (
    currentTuiInputLineContent(capture.lines) != null ||
    SHELL_PROMPT_INPUT_PATTERN.test(capture.lines.filter((line) => line.trim()).pop() ?? '') ||
    new RegExp(`(?<![0-9])${PROMPT_MARK_CHARS}\\s*$`).test((capture.lines.filter((line) => line.trim()).pop() ?? '').trim())
  )
}

function canLiteralRetypeInput(input: string): boolean {
  return input.length > 0 && input.length <= 200 && !/[\r\n]/.test(input)
}

function currentTuiInputFromCapture(capture: string): string | null {
  return currentTuiInputLineContent(capture.split('\n'))
}

function currentShellInputLineContent(lines: string[]): string | null {
  const promptLine = lines.filter((line) => line.trim()).pop() ?? ''
  const match = /[$%>#❯]\s(.+)$/.exec(promptLine)
  return match ? match[1].trim() : null
}

function currentInjectedInputFromCapture(capture: string, input: string): string | null {
  const needle = pendingInputNeedle(input)
  if (!needle) return null
  const lines = capture.split('\n')
  const currentTuiInput = currentTuiInputLineContent(lines)
  if (currentTuiInput != null && currentTuiInput.includes(needle)) return currentTuiInput
  const shellInput = currentShellInputLineContent(lines)
  if (shellInput != null && shellInput.includes(needle)) return shellInput
  return null
}

function retryByLiteralRetype(
  target: string,
  input: string,
  captureBeforeClear: string,
  runner: TmuxRunner,
  settleMs: number,
  wait: (ms: number) => void = sleepMs,
  requireOwnedComposer = false
): string | null {
  const owned = (capture: string, empty = false): boolean => {
    if (!requireOwnedComposer) return true
    const observed = verificationCaptureFromText(capture)
    // An absent input line is classified empty for redrive, but cannot authorize typing.
    if (empty && (currentTuiInputLineIndex(observed.lines) === null || currentTuiComposerContent(observed.lines)?.trim() !== '')) return false
    const facts = classifyPaneForRedrive(observed, input)
    return facts.readable && facts.composer === (empty ? 'empty' : 'exact_prompt') && !facts.busy && !facts.modal && !facts.userInput
  }
  if (!canLiteralRetypeInput(input)) return null
  if (currentInjectedInputFromCapture(captureBeforeClear, input) == null || !owned(captureBeforeClear)) return null

  runOrThrow(runner, buildClearInputKeyArgs(target))
  wait(settleMs)
  const captureAfterClear = capturePaneText(target, runner)
  if (currentInjectedInputFromCapture(captureAfterClear, input) != null) return captureAfterClear
  const clearedTuiInput = currentTuiInputFromCapture(captureAfterClear)
  if (clearedTuiInput != null && clearedTuiInput.length > 0) return captureAfterClear

  if (!owned(captureAfterClear, true)) return captureAfterClear
  runOrThrow(runner, buildSendKeysArgs(target, input, false))
  if (requireOwnedComposer) {
    const captureAfterLiteral = capturePaneText(target, runner)
    if (!owned(captureAfterLiteral)) return captureAfterLiteral
  }
  runOrThrow(runner, buildEnterKeyArgs(target))
  wait(settleMs)
  const captureAfterLiteralEnter = capturePaneText(target, runner)
  if (!isPromptStillPending(captureAfterLiteralEnter, input) || !owned(captureAfterLiteralEnter)) return captureAfterLiteralEnter

  runOrThrow(runner, buildEnterRetryKeyArgs(target))
  wait(settleMs)
  return capturePaneText(target, runner)
}

// tmux copy-mode intercepts every key sent to the pane: a pasted prompt still reaches the running
// program's input box, but C-m/Enter are consumed by copy-mode instead of submitting it, so the
// wake sits typed-but-unsubmitted until a human presses a key (task 239e0d0d, reproduced live on a
// Codex pane). Every submit retry, the delayed retry and the literal retype are swallowed the same
// way, so delivery must leave copy-mode before it types anything.
export function isPaneInCopyMode(
  target: string,
  runner: TmuxRunner = defaultRunner
): boolean {
  const result = runner(buildPaneInModeArgs(target))
  if (result.status !== 0 || isBinaryMissing(result.error)) return false
  return (result.stdout || '').trim() === '1'
}

const COPY_MODE_CANCEL_SETTLE_MS = 120

function classifyPendingPromptFailure(capture: string): TmuxDeliveryFailureDiagnostic['reason'] {
  if (/\b(loading|thinking|running|processing|waiting)\b|press esc to interrupt|esc to cancel|ctrl\+o to expand|[⠁-⣿]\s+loading/i.test(capture)) {
    return 'target_busy_prompt_still_pending'
  }
  return 'prompt_still_pending_after_enter_retry'
}

const DELIVERY_VERIFY_SETTLE_MS = 400
// Claude/Fable debounces input bursts: a C-m arriving right after the
// bracketed paste is merged into the paste (inserted as a newline) instead of
// submitting. Let the paste settle before sending the submit key.
const DELIVERY_PASTE_SETTLE_MS = 200
const DELIVERY_DELAYED_ENTER_RETRY_MS = 1_200
const FABLE_DELIVERY_PASTE_SETTLE_MS = 800
const FABLE_DELIVERY_VERIFY_SETTLE_MS = 800
const FABLE_DELIVERY_DELAYED_ENTER_RETRY_MS = 1_800
const DELIVERY_SUBMIT_RETRY_KEYS = ['Enter', 'C-m', 'Enter'] as const
// Extra reads of one fresh Claude checkpoint paste after the two fixed ones, each one verify
// settle apart. Pane %12 (task 67b83e65) needed longer than both fixed reads to finish painting.
export const CLAUDE_CHECKPOINT_LATE_RENDER_READS = 4

// Synchronous settle so capture-pane sees the pane AFTER the target program
// processed the Enter; capturing immediately races the pty and misreports
// delivery both ways.
function sleepMs(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export interface TmuxDeliveryOptions {
  // Called synchronously before an actual paste/key attempt, including an uncertain failed write.
  lifecycleWriteRefusal?: () => TmuxDeliveryFailureDiagnostic['reason'] | null
  onTerminalWrite?: () => void
  settleMs?: number
  pasteSettleMs?: number
  delayedRetryMs?: number
  model?: string
  family?: string
  // Only a durable linear-adapter marker opts out of native composer verification.
  openCodeTerminalMode?: 'linear' | 'native-tui'
  sleeper?: (ms: number) => void
  // Enter-only recovery of an existing runtime directive. Re-probe its exact
  // composer ownership before every key; never paste or retype in this mode.
  submitOnly?: boolean
  // An ordinary wake must not submit into a turn that started while its text was being pasted:
  // re-read busy from the insertion capture and leave the text unsubmitted instead of sending Enter.
  refuseSubmitWhileBusy?: boolean
  // Runtime-only Claude check-ins use the strict composer for both paste and Enter.
  claudeRoutineWake?: {
    allowPaste?: (verifiedEmpty: boolean) => boolean
    onPaste?: () => void
  }
  // Directed Claude channel-read wakes use the same strict composer verification for paste and single Enter.
  claudeStrictComposer?: boolean
  // The scheduler's Claude compact checkpoint instruction uses the same strict
  // composer, with its own durable cycle handling.
  claudeCheckpointInstruction?: boolean
  expectedCheckpointPaneId?: string
  // Injectable read-only process evidence for deterministic native delivery tests.
  processLister?: PaneProcessLister
  // Internal Enter-only retry fence, captured before the original paste.
  expectedNativeIdentity?: string
}

// A pane id / root PID can survive a CLI restart under the same shell. Retain the
// actual native descendant PIDs too; an unreadable process tree never permits a retry.
export function readCodexDeliveryIdentity(
  target: string,
  runner: TmuxRunner = defaultRunner,
  processLister: PaneProcessLister = defaultPaneProcessLister
): string | null {
  return readNativeDeliveryIdentity(target, 'codex', runner, processLister)
}

export function readNativeDeliveryIdentity(
  target: string,
  family: 'codex' | 'antigravity',
  runner: TmuxRunner = defaultRunner,
  processLister: PaneProcessLister = defaultPaneProcessLister
): string | null {
  try {
    const result = runner(['display-message', '-p', '-t', target, '#{pane_id}|#{pane_pid}'])
    const match = result.status === 0 && !result.error ? /^(%\d+)\|(\d+)$/.exec(result.stdout.trim()) : null
    if (!match || Number(match[2]) <= 0) return null
    const rows = processLister(Number(match[2]))
    const owned = new Set([Number(match[2])])
    for (let changed = true; changed;) {
      changed = false
      for (const row of rows) if (owned.has(row.ppid) && !owned.has(row.pid)) {
        owned.add(row.pid)
        changed = true
      }
    }
    // Codex: only the CLI executable itself (`codex`, or `node …/codex[.js]`) is identity. Helpers
    // whose paths merely contain "codex" (codex-code-mode-host, MCP clients installed under
    // ~/.codex or "Codex …app") start and exit during a session and are not a restart.
    const command = family === 'codex'
      ? /^(?:\S*\/)?(?:node\s+(?:\S*\/)?)?codex(?:\.js)?(?=\s|$)/
      : /(?:^|[\s/])(?:agy|antigravity|gemini)(?:$|[\s/])/i
    const cliPids = rows.filter(row => owned.has(row.pid) && command.test(row.command))
      .map(row => row.pid).sort((a, b) => a - b)
    return cliPids.length ? `${match[0]}|${cliPids.join(',')}` : null
  } catch { return null }
}

/** Distinguishes a failed identity read from a proven change; both refuse. */
function nativeIdentityRefusal(expected: string | null, current: string | null): Pick<TmuxDeliveryFailureDiagnostic, 'reason' | 'nativeIdentity'> {
  return { reason: current === null ? 'target_identity_unavailable' : 'target_identity_changed', nativeIdentity: { expected, current } }
}

function isFableDeliveryTarget(opts: TmuxDeliveryOptions): boolean {
  return [opts.model, opts.family].some(value => value?.toLowerCase().includes('fable'))
}

// Antigravity's interactive composer accepts tmux's named Enter key, while its
// live panes have demonstrated that C-m can leave a wake visibly pasted but
// unsubmitted. Use the named key for both the first attempt and the one delayed retry.
function isAntigravityDeliveryTarget(opts: TmuxDeliveryOptions): boolean {
  return [opts.model, opts.family].some(value => /(?:^|[^a-z])(agy|antigravity|gemini)(?:$|[^a-z])/i.test(value || ''))
}

// Codex clears its composer the moment it accepts keys, whether or not it started a turn, and
// its status line redraws on a timer. Both signals the generic acknowledgement relies on -- the
// needle gone from the input line, plus "the capture changed" -- are therefore satisfied by a pane
// that simply swallowed the wake (P0 77082f79, reproduced live on codorq:1.3: input consumed, task
// left ready and unclaimed, delivery recorded as sent). For this family require positive evidence
// that a turn actually started: a busy indicator, or the prompt echoed into the transcript above
// the input line.
// The native OpenCode TUI draws its composer as a bordered box with no prompt glyph, so the generic
// input-line evidence never finds the pasted prompt there and every wake was refused before Enter.
function isOpenCodeDeliveryTarget(opts: TmuxDeliveryOptions): boolean {
  return /^opencode$/i.test(opts.family || '') && opts.openCodeTerminalMode !== 'linear'
}

function isCodexDeliveryTarget(opts: TmuxDeliveryOptions): boolean {
  return [opts.model, opts.family].some((value) => /(?:^|[^a-z])codex(?:$|[^a-z])/i.test(value || ''))
}

function submittedTurnEchoCount(capture: VerificationCapture, input: string): number {
  const needle = pendingInputNeedle(input)
  if (!needle) return 0
  const inputLineIndex = currentTuiInputLineIndex(capture.lines)
  const transcript = inputLineIndex == null ? capture.lines : capture.lines.slice(0, inputLineIndex)
  return transcript.filter((line) => line.includes(needle)).length
}

function nativeSubmittedTurnAcknowledgementKind(
  capture: VerificationCapture,
  input: string,
  insertionCapture: VerificationCapture,
  claudeComposer = false
): 'busy_row' | 'echo' | null {
  // Position matters as much here as it does in hasVisibleAgentWorkInPane, and for the same
  // reason (task b8611307): a FINISHED turn leaves its status rows on screen, so a flat scan of
  // the capture would let the PREVIOUS turn's "Running 1 shell command…" certify a wake this pane
  // never submitted. A wake is delivered to an idle pane, which is exactly where such leftovers
  // sit, so only a status row immediately above the composer counts as a turn that just started.
  if (submittedTurnEchoCount(capture, input) > submittedTurnEchoCount(insertionCapture, input)) return 'echo'
  // A Claude session label separates the prompt from the status row. Compare both
  // captures above the verified opening so a pre-existing spinner cannot certify delivery.
  const boundary = (lines: string[]) => claudeComposer
    ? readClaudeComposerRows(lines)?.opening ?? null
    : currentTuiInputLineIndex(lines)
  const inputLineIndex = boundary(capture.lines)
  const insertionIndex = boundary(insertionCapture.lines)
  if (claudeComposer && (inputLineIndex === null || insertionIndex === null)) return null
  const busy = inputLineIndex !== null
    ? busyStatusDirectlyAboveInput(capture.lines, inputLineIndex)
    : BUSY_PANE_INDICATOR_RE.test(capture.text)
  const wasBusy = insertionIndex !== null && busyStatusDirectlyAboveInput(insertionCapture.lines, insertionIndex)
  if (busy && !wasBusy) return 'busy_row'
  return null
}

function isNativeSubmittedTurnAcknowledged(capture: VerificationCapture, input: string, insertionCapture: VerificationCapture): boolean {
  return nativeSubmittedTurnAcknowledgementKind(capture, input, insertionCapture) !== null
}

function deliveryVerified(
  target: string,
  input: string,
  attempts: TmuxDeliveryAttempt[]
): TmuxDeliveryVerification {
  return {
    status: 'delivered',
    target,
    inputPreview: previewInput(input),
    attempts
  }
}

export function sendTextToTargetWithEnterVerification(
  target: string,
  input: string,
  runner: TmuxRunner = defaultRunner,
  opts: TmuxDeliveryOptions = {}
): TmuxDeliveryVerification {
  const fableTarget = isFableDeliveryTarget(opts)
  const antigravityTarget = isAntigravityDeliveryTarget(opts)
  const codexTarget = isCodexDeliveryTarget(opts)
  const openCodeTarget = isOpenCodeDeliveryTarget(opts)
  const nativeTarget = codexTarget || antigravityTarget
  const claudeComposer = opts.claudeRoutineWake !== undefined ||
    opts.claudeCheckpointInstruction === true ||
    opts.claudeStrictComposer === true
  let claudePaneWidth: number | undefined
  // OpenCode appends a paste to whatever the box holds, so the box must be empty before the paste
  // and hold exactly our prompt after it.
  const ownsOpenCodeComposer = (capture: VerificationCapture): boolean => {
    const parsed = parseOpenCodeTuiComposer(capture.lines)
    return (parsed.state.state === 'pending_wake' || parsed.state.state === 'user_input') &&
      parsed.typed !== undefined && collapseWhitespace(parsed.typed) === collapseWhitespace(input)
  }
  // A consumed composer is not a submitted turn on these native clients, so use stricter
  // evidence for every acknowledgement site below, including the retry and delayed-retry loops.
  // OpenCode shows a running turn in its own footer; an emptied box that redrew also counts.
  const acknowledgedForFamily = (
    capture: VerificationCapture,
    insertionCapture: VerificationCapture
  ): boolean => {
    // OpenCode: only the running-turn footer proves a submitted turn. Transcript text cannot tell a
    // submitted turn from a quoted, extended or older copy of the prompt, and an emptied box may have
    // been cleared by the operator; both are left to the bounded look below.
    if (openCodeTarget) return parseOpenCodeTuiComposer(capture.lines).state.state === 'busy'
    if (claudeComposer) {
      const facts = classifyClaudeWakeComposer(capture.lines, input, claudePaneWidth, capture.styledLines)
      return facts.readable && (facts.composer === 'empty' || facts.composer === 'queued') && !facts.modal &&
        isNativeSubmittedTurnAcknowledged(capture, input, insertionCapture)
    }
    return nativeTarget
      ? !isInjectedPromptStillPending(capture, input) && isNativeSubmittedTurnAcknowledged(capture, input, insertionCapture)
      : isInjectedPromptSubmissionAcknowledged(capture, insertionCapture, input)
  }
  const settleMs = opts.settleMs ?? (fableTarget ? FABLE_DELIVERY_VERIFY_SETTLE_MS : DELIVERY_VERIFY_SETTLE_MS)
  const pasteSettleMs = opts.pasteSettleMs ?? (fableTarget ? FABLE_DELIVERY_PASTE_SETTLE_MS : DELIVERY_PASTE_SETTLE_MS)
  const delayedRetryMs = opts.delayedRetryMs ?? (settleMs > 0
    ? (fableTarget ? FABLE_DELIVERY_DELAYED_ENTER_RETRY_MS : DELIVERY_DELAYED_ENTER_RETRY_MS)
    : 0)
  const wait = opts.sleeper ?? sleepMs
  const attempts: TmuxDeliveryAttempt[] = []
  const expectedPaneId = opts.expectedCheckpointPaneId
  if (opts.lifecycleWriteRefusal || opts.onTerminalWrite || opts.claudeRoutineWake?.onPaste || expectedPaneId) {
    const originalRunner = runner
    runner = args => {
      if (args[0] === 'paste-buffer' || args[0] === 'send-keys') {
        if (expectedPaneId) {
          const pane = originalRunner(['display-message', '-p', '-t', target, '#{pane_id}'])
          if (pane.status !== 0 || pane.error || pane.stdout?.trim() !== expectedPaneId) {
            throw new TmuxDeliveryFailed({
              status: 'delivery_failed', target, reason: 'target_identity_changed',
              inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: '', attempts
            })
          }
          const targetIndex = args.indexOf('-t') + 1
          args = args.map((arg, index) => index === targetIndex ? expectedPaneId : arg)
        }
        const refusal = opts.lifecycleWriteRefusal?.()
        if (refusal) throw new TmuxDeliveryFailed({ status: 'delivery_failed', target, reason: refusal,
          inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: '', attempts })
        if (args[0] === 'paste-buffer') opts.claudeRoutineWake?.onPaste?.()
        opts.onTerminalWrite?.()
      }
      return originalRunner(args)
    }
  }
  const nativeIdentity = nativeTarget ? readNativeDeliveryIdentity(target, codexTarget ? 'codex' : 'antigravity', runner, opts.processLister) : null
  // A clipped composer cannot prove whole-prompt ownership. Refuse oversized
  // Codex wake pastes before writing anything rather than widening capture into old
  // transcript or accepting a matching suffix. Reserve footer/status space and
  // at most six composer rows; half-width UTF-8 accounting leaves wrap slack.
  // An unavailable geometry probe retains the existing exact-capture checks.
  if (codexTarget && !opts.submitOnly && /^codorq-(?:wake|clear|compact):/i.test(input.trim())) {
    const geometry = runner(['display-message', '-p', '-t', target, '#{pane_width}:#{pane_height}'])
    if (geometry.status === 0 && !geometry.error && codexPromptFitsComposer(input, geometry.stdout || '') === false) {
      throw new TmuxDeliveryFailed({
        status: 'delivery_failed', target, reason: 'prompt_exceeds_composer_budget',
        inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: '', attempts
      })
    }
  }
  if (isPaneInCopyMode(target, runner)) {
    let stillInCopyMode = true
    if (!claudeComposer) {
      runner(buildCancelPaneModeArgs(target))
      wait(Math.min(settleMs, COPY_MODE_CANCEL_SETTLE_MS))
      stillInCopyMode = isPaneInCopyMode(target, runner)
      attempts.push({ action: 'copy_mode_cancel', key: 'cancel', pendingAfter: stillInCopyMode })
    }
    if (stillInCopyMode) {
      // Refuse BEFORE pasting: text typed into a pane that cannot submit it is stranded in the
      // program's input box, where it later reads as operator input and vetoes the next wake too.
      throw new TmuxDeliveryFailed({
        status: 'delivery_failed',
        target,
        reason: 'target_in_copy_mode',
        inputPreview: previewInput(input),
        captureAfterFirstEnter: '',
        captureAfterRetry: '',
        attempts
      })
    }
  }
  if ((antigravityTarget || codexTarget) && opts.refuseSubmitWhileBusy) {
    const prePasteIdentity = codexTarget && nativeIdentity ? readNativeDeliveryIdentity(target, 'codex', runner, opts.processLister) : nativeIdentity
    if (codexTarget && nativeIdentity && prePasteIdentity !== nativeIdentity) {
      throw new TmuxDeliveryFailed({ status: 'delivery_failed', target, ...nativeIdentityRefusal(nativeIdentity, prePasteIdentity), inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: '', attempts })
    }
    // On Codex this is the last read before paste: receptivity, busy, modal and
    // content must describe one frame, without another probe reopening the race.
    const before = codexTarget ? captureForVerification(target, runner) : null
    const facts = before ? classifyPaneForRedrive(before, input, { strictPrompt: true }) : probePaneForRedrive(target, input, runner, { strictPrompt: true })
    if (!facts.readable || facts.busy || facts.modal || facts.userInput || (!codexTarget && hasNativeDecisionDialogInPane(target, runner)) || (opts.submitOnly && facts.composer !== 'exact_prompt') || (codexTarget && (!before || currentTuiInputLineIndex(before.lines) === null || (!opts.submitOnly && facts.composer !== 'empty')))) {
      throw new TmuxDeliveryFailed({ status: 'delivery_failed', target, reason: facts.readable && facts.busy ? 'target_busy_before_insert' : 'prompt_ownership_changed', inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: '', attempts })
    }
  }
  if (openCodeTarget && !opts.submitOnly) {
    const before = parseOpenCodeTuiComposer(captureForVerification(target, runner).lines)
    if (before.state.state !== 'idle') {
      throw new TmuxDeliveryFailed({
        status: 'delivery_failed',
        target,
        reason: before.state.state === 'busy' ? 'target_busy_before_insert'
          : before.state.state === 'user_input' || before.state.state === 'pending_wake' ? 'prompt_ownership_changed'
          : 'prompt_insertion_unverified',
        inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: '', attempts
      })
    }
  }
  const refuseClaudeDelivery = (reason: TmuxDeliveryFailureDiagnostic['reason']): never => {
    throw new TmuxDeliveryFailed({
      status: 'delivery_failed', target, reason, inputPreview: previewInput(input),
      captureAfterFirstEnter: '', captureAfterRetry: '', attempts
    })
  }
  const claudeModeRefusal = () => {
    const mode = runner(buildPaneInModeArgs(target))
    if (mode.status !== 0 || mode.error) return 'target_claude_composer_unverified'
    const inMode = mode.stdout?.trim()
    if (inMode === '0') return null
    return inMode === '1' ? 'target_in_copy_mode' : 'target_claude_composer_unverified'
  }
  const verifyClaudeEmpty = (checkRetry: boolean) => {
    const facts = probePaneForRedrive(target, input, runner, { claudeComposer: true })
    const verifiedEmpty = facts.readable && facts.composer === 'empty' && !facts.busy && !facts.modal
    if (!verifiedEmpty) {
      opts.claudeRoutineWake?.allowPaste?.(false)
      refuseClaudeDelivery(!facts.readable || facts.modal ? 'target_claude_composer_unverified'
        : facts.busy ? 'target_busy_before_insert'
          : 'target_claude_composer_occupied')
    }
    if (checkRetry && opts.claudeRoutineWake?.allowPaste?.(true) === false) {
      refuseClaudeDelivery('claude_wake_insertion_pending')
    }
  }
  if (!opts.submitOnly) {
    if (claudeComposer) {
      verifyClaudeEmpty(true)
      const width = runner(['display-message', '-p', '-t', target, '#{pane_width}'])
      const columns = width.status === 0 && !width.error ? (width.stdout || '').trim() : ''
      if (/^[1-9]\d*$/.test(columns)) claudePaneWidth = Number(columns)
    }
    pasteTextToTarget(target, input, runner, claudeComposer ? () => {
      const modeRefusal = claudeModeRefusal()
      if (modeRefusal) {
        opts.claudeRoutineWake?.allowPaste?.(false)
        refuseClaudeDelivery(modeRefusal)
      }
      // Buffer preparation can race with typing. Recheck here and count only
      // the earlier observation for the spaced-empty retry gate.
      verifyClaudeEmpty(false)
    } : undefined)
    if (settleMs > 0) wait(pasteSettleMs)
  }
  let captureAfterInsertion = captureForVerification(target, runner)
  const ownsComposer = (capture: VerificationCapture, allowBusy = false): boolean => {
    if (openCodeTarget) return ownsOpenCodeComposer(capture)
    const facts = classifyPaneForRedrive(capture, input, { strictPrompt: nativeTarget, claudeComposer, claudePaneWidth })
    return facts.readable && facts.composer === 'exact_prompt' && (allowBusy || !facts.busy) && !facts.modal && !facts.userInput
  }
  // On Codex a visible empty composer (or unrelated busy turn) does not prove
  // our paste arrived. Require the intact prompt before the first Enter; a busy
  // composer may still accept the initial lifecycle directive as a queued turn.
  const insertionIsVerified = (capture: VerificationCapture): boolean => opts.submitOnly
    ? ownsComposer(capture)
    : claudeComposer || codexTarget || openCodeTarget || (antigravityTarget && opts.refuseSubmitWhileBusy)
      ? ownsComposer(capture, true)
      : isInjectedPromptInsertionVerified(capture, input)
  const requiresOwnedRetry = opts.submitOnly || nativeTarget || openCodeTarget
  const ownershipChanged = (capture: VerificationCapture): boolean => {
    if (openCodeTarget) {
      const parsed = parseOpenCodeTuiComposer(capture.lines)
      return (parsed.state.state === 'user_input' || parsed.state.state === 'pending_wake') && !ownsOpenCodeComposer(capture)
    }
    const facts = classifyPaneForRedrive(capture, input, { strictPrompt: nativeTarget })
    return facts.readable && facts.userInput
  }
  // Late-render recovery of a fresh Claude checkpoint paste: every read of this paste before the
  // exact frame must show the directive still painting. An edit, a running turn or a prompt seen
  // on any earlier read ends it, even when a later frame is exact again.
  const lateRenderRecovery = !opts.submitOnly && !!opts.claudeCheckpointInstruction && claudePaneWidth !== undefined
  let directiveDrawn = false
  // Called once per capture, in capture order: an empty composer is still painting only until a
  // read of this paste has drawn part of the directive.
  const observeLateRender = (capture: VerificationCapture): NonNullable<TmuxDeliveryAttempt['observation']> => {
    const facts = classifyPaneForRedrive(capture, input, { claudeComposer, claudePaneWidth })
    if (!facts.readable) return 'unreadable'
    if (facts.modal) return 'modal'
    if (facts.busy) return 'busy'
    if (insertionIsVerified(capture)) return 'exact'
    if (isClaudeComposerStillPainting(input, capture.lines)) {
      directiveDrawn = true
      return 'rendering'
    }
    return !directiveDrawn && isClaudeComposerStillPainting(input, capture.lines, true) ? 'rendering' : 'changed'
  }
  const stillPainting = (observation: TmuxDeliveryAttempt['observation']) => observation === 'rendering' || observation === 'unreadable'
  let insertionVerified = insertionIsVerified(captureAfterInsertion)
  let paintingSoFar = lateRenderRecovery && !insertionVerified && stillPainting(observeLateRender(captureAfterInsertion))
  if (!opts.submitOnly) attempts.push({ action: 'paste', key: 'paste', pendingAfter: !insertionVerified })
  if (!insertionVerified && !opts.submitOnly) {
    // Give a slow TUI one bounded re-read, but never send Enter while insertion is
    // unproven. This avoids turning a lost paste into a newline-only submission.
    wait(settleMs)
    captureAfterInsertion = captureForVerification(target, runner)
    insertionVerified = insertionIsVerified(captureAfterInsertion) && (!lateRenderRecovery || paintingSoFar)
    attempts.push({ action: 'paste_verify', key: 'paste', pendingAfter: !insertionVerified })
    paintingSoFar = paintingSoFar && !insertionVerified && stillPainting(observeLateRender(captureAfterInsertion))
  }
  if (!insertionVerified && paintingSoFar) {
    // Keep reading the same paste while it is still painting; never paste again. Only the strict
    // exact frame verifies, and the usual busy, ownership and mode checks still precede the one Enter.
    for (let read = 0; read < CLAUDE_CHECKPOINT_LATE_RENDER_READS; read++) {
      wait(settleMs)
      const observe = (): NonNullable<TmuxDeliveryAttempt['observation']> => {
        if (expectedPaneId) {
          const pane = runner(['display-message', '-p', '-t', target, '#{pane_id}'])
          if (pane.status !== 0 || pane.error || pane.stdout?.trim() !== expectedPaneId) return 'pane_changed'
        }
        const width = runner(['display-message', '-p', '-t', target, '#{pane_width}'])
        if (width.status !== 0 || width.error || (width.stdout || '').trim() !== String(claudePaneWidth)) return 'width_changed'
        captureAfterInsertion = captureForVerification(target, runner)
        return observeLateRender(captureAfterInsertion)
      }
      const observation = observe()
      insertionVerified = observation === 'exact'
      attempts.push({ action: 'paste_reobserve', key: 'paste', pendingAfter: !insertionVerified, observation })
      if (!stillPainting(observation)) break
    }
  }
  if (!insertionVerified) {
    throw new TmuxDeliveryFailed({
      status: 'delivery_failed',
      target,
      reason: 'prompt_insertion_unverified',
      inputPreview: previewInput(input),
      captureAfterFirstEnter: captureAfterInsertion.text,
      captureAfterRetry: captureAfterInsertion.text,
      attempts
    })
  }
  const factsAfterInsertion = classifyPaneForRedrive(captureAfterInsertion, input, { claudeComposer, claudePaneWidth })
  if ((opts.refuseSubmitWhileBusy || opts.claudeCheckpointInstruction) && factsAfterInsertion.readable && factsAfterInsertion.busy) {
    throw new TmuxDeliveryFailed({
      status: 'delivery_failed',
      target,
      reason: 'target_busy_before_submit',
      inputPreview: previewInput(input),
      captureAfterFirstEnter: captureAfterInsertion.text,
      captureAfterRetry: captureAfterInsertion.text,
      attempts
    })
  }
  if (opts.claudeCheckpointInstruction) {
    captureAfterInsertion = captureForVerification(target, runner)
    if (!ownsComposer(captureAfterInsertion)) {
      const facts = classifyClaudeWakeComposer(captureAfterInsertion.lines, input, claudePaneWidth, captureAfterInsertion.styledLines)
      refuseClaudeDelivery(facts.readable && facts.busy ? 'target_busy_before_submit' : 'prompt_ownership_changed')
    }
  }
  const initialSubmitKey = antigravityTarget ? 'Enter' : 'C-m'
  if (nativeTarget && (opts.expectedNativeIdentity || (codexTarget && opts.refuseSubmitWhileBusy))) {
    const expectedIdentity = opts.expectedNativeIdentity ?? nativeIdentity
    const preEnterIdentity = expectedIdentity ? readNativeDeliveryIdentity(target, codexTarget ? 'codex' : 'antigravity', runner, opts.processLister) : null
    if (expectedIdentity && preEnterIdentity !== expectedIdentity) {
      throw new TmuxDeliveryFailed({ status: 'delivery_failed', target, ...nativeIdentityRefusal(expectedIdentity, preEnterIdentity),
        inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: captureAfterInsertion.text, attempts })
    }
    const finalCapture = captureForVerification(target, runner)
    if (acknowledgedForFamily(finalCapture, captureAfterInsertion)) return deliveryVerified(target, input, attempts)
    if (!ownsComposer(finalCapture)) {
      const facts = classifyPaneForRedrive(finalCapture, input, { strictPrompt: true })
      throw new TmuxDeliveryFailed({ status: 'delivery_failed', target, reason: facts.readable && facts.busy ? 'target_busy_before_submit' : 'prompt_ownership_changed',
        inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: finalCapture.text, attempts })
    }
  }
  if (claudeComposer) {
    // Copy mode can start after the paste or while a pending wake waits.
    // Require a successful mode read just before the only Enter.
    const modeRefusal = claudeModeRefusal()
    if (modeRefusal) refuseClaudeDelivery(modeRefusal)
  }
  runOrThrow(runner, initialSubmitKey === 'Enter' ? buildEnterRetryKeyArgs(target) : buildEnterKeyArgs(target))

  wait(settleMs)
  const captureAfterFirstEnter = captureForVerification(target, runner)
  let promptPending = isInjectedPromptStillPending(captureAfterFirstEnter, input)
  const claudeInitialAckKind = claudeComposer
    ? (() => {
        const facts = classifyClaudeWakeComposer(captureAfterFirstEnter.lines, input, claudePaneWidth, captureAfterFirstEnter.styledLines)
        return facts.readable && (facts.composer === 'empty' || facts.composer === 'queued') && !facts.modal
          ? nativeSubmittedTurnAcknowledgementKind(captureAfterFirstEnter, input, captureAfterInsertion, true)
          : null
      })()
    : null
  const claudeRequireDelayedVerifyOnBusy =
    (opts.claudeRoutineWake !== undefined || opts.claudeStrictComposer === true) && !opts.claudeCheckpointInstruction
  // For Claude routine/strict wakes, only an echo-count increase proves immediate submission on
  // captureAfterFirstEnter. A busy_row alone can come from a transient post-Enter redraw while
  // the prompt stays unsubmitted, so when delayedRetryMs > 0, defer confirmation to delayed_verify.
  let submissionAcknowledged = claudeComposer
    ? claudeInitialAckKind === 'echo' || (claudeInitialAckKind === 'busy_row' && (!claudeRequireDelayedVerifyOnBusy || delayedRetryMs <= 0))
    : acknowledgedForFamily(captureAfterFirstEnter, captureAfterInsertion)
  attempts.push({
    action: 'initial_enter',
    key: initialSubmitKey,
    pendingAfter: promptPending || !submissionAcknowledged,
    ...(claudeInitialAckKind ? { acknowledgementBranch: claudeInitialAckKind } : {})
  })
  if (submissionAcknowledged) return deliveryVerified(target, input, attempts)

  let captureAfterRetry = captureAfterFirstEnter
  if (claudeComposer) {
    // Claude delivery sends one Enter. Subsequent observations are read-only.
    if (delayedRetryMs > 0) {
      wait(delayedRetryMs)
      captureAfterRetry = captureForVerification(target, runner)
      const retryFacts = classifyClaudeWakeComposer(captureAfterRetry.lines, input, claudePaneWidth, captureAfterRetry.styledLines)
      const retryCleared = retryFacts.readable && (retryFacts.composer === 'empty' || retryFacts.composer === 'queued') && !retryFacts.modal
      const retryAckKind = retryCleared
        ? nativeSubmittedTurnAcknowledgementKind(captureAfterRetry, input, captureAfterInsertion, true)
        : null
      // Accept if delayed_verify confirms echo/busy_row, OR if initial_enter saw busy_row and
      // the settled composer remained empty/queued (fast turn that finished before delayed_verify).
      const acknowledged = retryCleared && (retryAckKind !== null || claudeInitialAckKind === 'busy_row')
      const branch = retryAckKind ?? (acknowledged ? claudeInitialAckKind : null)
      attempts.push({
        action: 'delayed_verify',
        pendingAfter: !acknowledged,
        ...(branch ? { acknowledgementBranch: branch } : {})
      })
      if (acknowledged) return deliveryVerified(target, input, attempts)
    }
    const facts = classifyClaudeWakeComposer(captureAfterRetry.lines, input, claudePaneWidth, captureAfterRetry.styledLines)
    const reason = facts.readable && facts.composer === 'exact_prompt' ? 'prompt_still_pending_after_enter_retry'
      : facts.readable && facts.composer === 'empty' ? 'prompt_consumed_without_submitted_turn' : 'prompt_ownership_changed'
    throw new TmuxDeliveryFailed({
      status: 'delivery_failed', target, reason,
      inputPreview: previewInput(input), captureAfterFirstEnter: '', captureAfterRetry: '', attempts
    })
  }
  if (nativeTarget) {
    const ownedAfterInitialEnter = ownsComposer(captureAfterFirstEnter, true)
    // A native client can process the initial Enter after a turn finishes / the composer
    // redraws. Observe that boundary before sending one further key. A consumed
    // composer may acknowledge late, but can never authorize a blank resubmit.
    if (delayedRetryMs > 0) {
      wait(delayedRetryMs)
      captureAfterRetry = captureForVerification(target, runner)
      const lateAcknowledgement = acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)
      attempts.push({ action: 'delayed_verify', pendingAfter: !lateAcknowledgement })
      if (lateAcknowledgement) return deliveryVerified(target, input, attempts)
      if (ownedAfterInitialEnter && ownsComposer(captureAfterRetry) && !isPaneInCopyMode(target, runner)) {
        const currentIdentity = readNativeDeliveryIdentity(target, codexTarget ? 'codex' : 'antigravity', runner, opts.processLister)
        if (!nativeIdentity || currentIdentity !== nativeIdentity) {
          throw new TmuxDeliveryFailed({ status: 'delivery_failed', target,
            ...(nativeIdentity ? nativeIdentityRefusal(nativeIdentity, currentIdentity) : { reason: 'target_identity_unavailable' as const, nativeIdentity: { expected: null, current: currentIdentity } }),
            inputPreview: previewInput(input), captureAfterFirstEnter: captureAfterFirstEnter.text,
            captureAfterRetry: captureAfterRetry.text, attempts })
        }
        // Process inspection itself takes time: renew the intact idle composer
        // immediately before the only retry, with no asynchronous work in between.
        captureAfterRetry = captureForVerification(target, runner)
        if (acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)) return deliveryVerified(target, input, attempts)
        if (ownsComposer(captureAfterRetry)) {
          runOrThrow(runner, buildEnterRetryKeyArgs(target))
          wait(settleMs)
          captureAfterRetry = captureForVerification(target, runner)
          const acknowledged = acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)
          attempts.push({ action: 'delayed_enter_retry', key: 'Enter', pendingAfter: !acknowledged })
          if (acknowledged) return deliveryVerified(target, input, attempts)
        }
      }
    }
    throw new TmuxDeliveryFailed({ status: 'delivery_failed', target,
      reason: ownershipChanged(captureAfterRetry) ? 'prompt_ownership_changed'
        : !isInjectedPromptStillPending(captureAfterRetry, input) ? 'prompt_consumed_without_submitted_turn'
        : classifyPendingPromptFailure(captureAfterRetry.text), inputPreview: previewInput(input),
      captureAfterFirstEnter: captureAfterFirstEnter.text, captureAfterRetry: captureAfterRetry.text,
      captureAfterInsertion: captureAfterInsertion.text, attempts })
  }
  for (const key of DELIVERY_SUBMIT_RETRY_KEYS) {
    if (requiresOwnedRetry && !ownsComposer(captureAfterRetry)) break
    const args = key === 'Enter' ? buildEnterRetryKeyArgs(target) : buildEnterKeyArgs(target)
    runOrThrow(runner, args)
    wait(settleMs)
    captureAfterRetry = captureForVerification(target, runner)
    promptPending = isInjectedPromptStillPending(captureAfterRetry, input)
    submissionAcknowledged = acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)
    attempts.push({ action: 'enter_retry', key, pendingAfter: promptPending || !submissionAcknowledged })
    if (submissionAcknowledged) return deliveryVerified(target, input, attempts)
  }

  if (delayedRetryMs > 0 && (!requiresOwnedRetry || ownsComposer(captureAfterRetry))) {
    wait(delayedRetryMs)
    captureAfterRetry = captureForVerification(target, runner)
    if (acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)) return deliveryVerified(target, input, attempts)
    if (requiresOwnedRetry && !ownsComposer(captureAfterRetry)) {
      throw new TmuxDeliveryFailed({ status: 'delivery_failed', target,
        reason: ownershipChanged(captureAfterRetry) ? 'prompt_ownership_changed' : 'prompt_still_pending_after_enter_retry', inputPreview: previewInput(input),
        captureAfterFirstEnter: captureAfterFirstEnter.text, captureAfterRetry: captureAfterRetry.text, attempts })
    }
    runOrThrow(runner, buildEnterRetryKeyArgs(target))
    wait(settleMs)
    captureAfterRetry = captureForVerification(target, runner)
    promptPending = isInjectedPromptStillPending(captureAfterRetry, input)
    submissionAcknowledged = acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)
    attempts.push({ action: 'delayed_enter_retry', key: 'Enter', pendingAfter: promptPending || !submissionAcknowledged })
    if (submissionAcknowledged) return deliveryVerified(target, input, attempts)
  }

  const captureAfterLiteralRetype = opts.submitOnly || openCodeTarget || (antigravityTarget && opts.refuseSubmitWhileBusy) || (codexTarget && !ownsComposer(captureAfterRetry)) ? null
    : retryByLiteralRetype(target, input, captureAfterRetry.text, runner, settleMs, wait, codexTarget)
  if (captureAfterLiteralRetype != null) {
    captureAfterRetry = verificationCaptureFromText(captureAfterLiteralRetype)
    promptPending = isInjectedPromptStillPending(captureAfterRetry, input)
    submissionAcknowledged = acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)
    attempts.push({ action: 'literal_retype', key: 'literal', pendingAfter: promptPending || !submissionAcknowledged })
    if (submissionAcknowledged) return deliveryVerified(target, input, attempts)
  }

  // An OpenCode box that emptied without a turn gets one bounded look for a late turn; it is never
  // submitted again, because there is nothing of ours left in it to submit.
  if (openCodeTarget && parseOpenCodeTuiComposer(captureAfterRetry.lines).state.state === 'idle') {
    if (delayedRetryMs > 0) {
      wait(delayedRetryMs)
      captureAfterRetry = captureForVerification(target, runner)
      const lateAcknowledgement = acknowledgedForFamily(captureAfterRetry, captureAfterInsertion)
      attempts.push({ action: 'delayed_verify', pendingAfter: !lateAcknowledgement })
      if (lateAcknowledgement) return deliveryVerified(target, input, attempts)
    }
    throw new TmuxDeliveryFailed({ status: 'delivery_failed', target, reason: 'prompt_consumed_without_submitted_turn',
      inputPreview: previewInput(input), captureAfterFirstEnter: captureAfterFirstEnter.text,
      captureAfterRetry: captureAfterRetry.text, attempts })
  }

  throw new TmuxDeliveryFailed({
    status: 'delivery_failed',
    target,
    reason: isPaneInCopyMode(target, runner)
      ? 'target_in_copy_mode'
      : requiresOwnedRetry && ownershipChanged(captureAfterRetry)
        ? 'prompt_ownership_changed'
      : codexTarget && !promptPending
        ? 'prompt_consumed_without_submitted_turn'
        : classifyPendingPromptFailure(captureAfterRetry.text),
    inputPreview: previewInput(input),
    captureAfterFirstEnter: captureAfterFirstEnter.text,
    captureAfterRetry: captureAfterRetry.text,
    attempts
  })
}

// Runtime delivery renews durable binding/session/work authority across the delayed
// observation. The synchronous helper alone cannot refresh PostgreSQL-backed state.
export async function sendTextToTargetWithEnterVerificationAsync(
  target: string,
  input: string,
  runner: TmuxRunner = defaultRunner,
  opts: TmuxDeliveryOptions & { verifyRetryState?: () => Promise<boolean>; verifyRecipientState?: () => Promise<boolean> } = {}
): Promise<TmuxDeliveryVerification> {
  const codexTarget = isCodexDeliveryTarget(opts)
  if (!isAntigravityDeliveryTarget(opts) && !(codexTarget && (opts.verifyRetryState || opts.verifyRecipientState))) return sendTextToTargetWithEnterVerification(target, input, runner, opts)
  const family = codexTarget ? 'codex' : 'antigravity'
  const identity = readNativeDeliveryIdentity(target, family, runner, opts.processLister)
  let first: TmuxDeliveryFailureDiagnostic
  try {
    return sendTextToTargetWithEnterVerification(target, input, runner, { ...opts, delayedRetryMs: 0 })
  } catch (error) {
    if (!(error instanceof TmuxDeliveryFailed) || !error.diagnostic.captureAfterInsertion ||
      !error.diagnostic.attempts?.some(attempt => attempt.action === 'initial_enter') || opts.submitOnly) throw error
    first = error.diagnostic
  }
  const attempts = [...(first.attempts || [])]
  const insertion = verificationCaptureFromText(first.captureAfterInsertion!)
  const firstFacts = classifyPaneForRedrive(verificationCaptureFromText(first.captureAfterFirstEnter), input, { strictPrompt: true })
  let continuouslyOwned = firstFacts.readable && firstFacts.composer === 'exact_prompt' && !firstFacts.userInput && !firstFacts.modal
  const observeOwnership = (capture: VerificationCapture) => {
    const facts = classifyPaneForRedrive(capture, input, { strictPrompt: true })
    continuouslyOwned &&= facts.readable && facts.composer === 'exact_prompt' && !facts.userInput && !facts.modal
  }
  const acknowledged = (capture: VerificationCapture) => !isInjectedPromptStillPending(capture, input) &&
    isNativeSubmittedTurnAcknowledged(capture, input, insertion)
  const delay = opts.delayedRetryMs ?? DELIVERY_DELAYED_ENTER_RETRY_MS
  if (delay <= 0) throw new TmuxDeliveryFailed(first)
  // Without a stable native process identity there is no authority for another Enter.
  // Keep the original observed failure instead of misreporting a changed identity:
  // no identity was ever established, and no retry key has been sent.
  if (!identity) throw new TmuxDeliveryFailed(first)
  if (opts.sleeper) opts.sleeper(delay)
  else await new Promise<void>(resolve => setTimeout(resolve, delay))
  let capture = captureForVerification(target, runner)
  observeOwnership(capture)
  const fail = (reason: TmuxDeliveryFailureDiagnostic['reason']): never => {
    throw new TmuxDeliveryFailed({ ...first, reason, captureAfterRetry: capture.text, attempts })
  }
  let recipientVerified = false
  try { recipientVerified = Boolean(await (opts.verifyRecipientState ?? opts.verifyRetryState)?.()) } catch { /* unavailable authority refuses */ }
  if (!recipientVerified || !identity || readNativeDeliveryIdentity(target, family, runner, opts.processLister) !== identity) fail('target_identity_changed')
  capture = captureForVerification(target, runner)
  observeOwnership(capture)
  attempts.push({ action: 'delayed_verify', pendingAfter: !acknowledged(capture) })
  if (acknowledged(capture)) return deliveryVerified(target, input, attempts)
  // Once consumption or editing was observed, identical text appearing later is
  // not proof of continuous ownership of the original paste.
  if (!continuouslyOwned) fail('prompt_ownership_changed')
  const owns = () => {
    const facts = classifyPaneForRedrive(capture, input, { strictPrompt: true })
    return facts.readable && facts.composer === 'exact_prompt' && !facts.busy && !facts.modal && !facts.userInput
  }
  if (!owns()) fail(isInjectedPromptStillPending(capture, input) ? classifyPendingPromptFailure(capture.text) : 'prompt_ownership_changed')
  let retryAuthorized = false
  try { retryAuthorized = Boolean(await opts.verifyRetryState?.()) } catch { /* unavailable authority refuses */ }
  if (!retryAuthorized || !identity || readNativeDeliveryIdentity(target, family, runner, opts.processLister) !== identity) fail('target_identity_changed')
  // No await after the renewed authority: reread the entire idle composer before
  // a single Enter-only attempt, with no clearing or second paste.
  capture = captureForVerification(target, runner)
  observeOwnership(capture)
  if (acknowledged(capture)) return deliveryVerified(target, input, attempts)
  if (!continuouslyOwned || !owns() || isPaneInCopyMode(target, runner)) fail('prompt_ownership_changed')
  try {
    const retry = sendTextToTargetWithEnterVerification(target, input, runner, { ...opts, submitOnly: true, refuseSubmitWhileBusy: true,
      delayedRetryMs: 0, expectedNativeIdentity: identity ?? undefined })
    attempts.push(...retry.attempts.map(attempt => attempt.action === 'initial_enter' ? { ...attempt, action: 'delayed_enter_retry' as const } : attempt))
    return deliveryVerified(target, input, attempts)
  } catch (error) {
    if (!(error instanceof TmuxDeliveryFailed)) throw error
    attempts.push(...(error.diagnostic.attempts || []).map(attempt => attempt.action === 'initial_enter' ? { ...attempt, action: 'delayed_enter_retry' as const } : attempt))
    throw new TmuxDeliveryFailed({ ...error.diagnostic, captureAfterInsertion: first.captureAfterInsertion,
      captureAfterFirstEnter: first.captureAfterFirstEnter, attempts })
  }
}

export function buildPaneTarget(
  sessionName: string,
  windowIndex: number,
  paneIndex: number
): string {
  return `${sessionName}:${windowIndex}.${paneIndex}`
}

export function selectPaneTarget(
  target: string,
  runner: TmuxRunner = defaultRunner
): void {
  runOrThrow(runner, ['select-pane', '-t', target])
}

export function focusPaneTarget(
  target: string,
  runner: TmuxRunner = defaultRunner
): { paneSelected: boolean; clientSwitched: boolean } {
  runOrThrow(runner, ['select-pane', '-t', target])
  const switchResult = runner(['switch-client', '-t', target])
  return {
    paneSelected: true,
    clientSwitched: switchResult.status === 0
  }
}

export function sendKeysToTarget(
  target: string,
  input: string,
  opts: { enter?: boolean } = {},
  runner: TmuxRunner = defaultRunner
): void {
  if (opts.enter) {
    sendTextToTargetWithEnterVerification(target, input, runner)
    return
  }
  pasteTextToTarget(target, input, runner)
}

export function respawnPaneTarget(
  target: string,
  command: string,
  runner: TmuxRunner = defaultRunner
): void {
  runOrThrow(runner, ['respawn-pane', '-k', '-t', target, command])
}

export function sendKeysToPane(
  sessionName: string,
  paneIndex: number,
  input: string,
  opts: { enter?: boolean } = {},
  runner: TmuxRunner = defaultRunner
): void {
  const ids = listPaneIds(sessionName, runner)
  const id = ids[paneIndex]
  if (id) {
    if (opts.enter) {
      sendTextToTargetWithEnterVerification(id, input, runner)
    } else {
      pasteTextToTarget(id, input, runner)
    }
  }
}

export function setPaneTitleById(
  target: string,
  title: string,
  runner: TmuxRunner = defaultRunner
): void {
  runOrThrow(runner, ['select-pane', '-t', target, '-T', title])
}

export function setPaneTitle(
  sessionName: string,
  paneIndex: number,
  title: string,
  runner: TmuxRunner = defaultRunner
): void {
  const ids = listPaneIds(sessionName, runner)
  const id = ids[paneIndex]
  if (id) {
    runOrThrow(runner, ['select-pane', '-t', id, '-T', title])
  }
}

export function respawnPane(
  sessionName: string,
  paneIndex: number,
  command: string,
  runner: TmuxRunner = defaultRunner
): void {
  const ids = listPaneIds(sessionName, runner)
  const id = ids[paneIndex]
  if (id) {
    runOrThrow(runner, ['respawn-pane', '-k', '-t', id, command])
  }
}

export interface SpawnAgentInPaneInput {
  sessionName: string
  paneIndex: number
  displayName: string
  role: string
  model?: string
  command: string
  cwd?: string
  prompt?: string
}

export function paneTitleFor(displayName: string, role: string): string {
  return formatPaneTitle({ displayName, role })
}

const PANE_ROLE_LETTERS: Record<string, string> = {
  lead: 'L',
  dev: 'D',
  maintenance_dev: 'D',
  docs_dev: 'D',
  backend_dev: 'D',
  frontend_dev: 'D',
  reviewer: 'R',
  qa: 'Q'
}

export function formatPaneTitle(input: {
  paneId?: string
  displayName: string
  role?: string
  roles?: string[]
  model?: string
  effortLevel?: string
  state?: string
  taskTitle?: string
  maxLen?: number
}): string {
  const maxLen = input.maxLen ?? 60
  const parts = [
    input.displayName.trim() || 'agent',
    normalizePaneRoleHint(input.role, input.roles),
    normalizePaneModel(input.model, input.effortLevel),
    normalizePaneWorkHint(input.state, input.taskTitle)
  ].filter(Boolean)
  const title = parts.join(' ')
  return title.length <= maxLen ? title : `${title.slice(0, Math.max(1, maxLen - 1))}…`
}

function normalizePaneRoleHint(role: string | undefined, roles: string[] | undefined): string {
  if (role) return normalizePaneRole(role)
  if (roles && roles.length > 1) {
    const letters = new Set<string>()
    for (const value of roles) {
      const letter = PANE_ROLE_LETTERS[value]
      if (letter) letters.add(letter)
    }
    return ['L', 'D', 'R', 'Q'].filter((letter) => letters.has(letter)).join('')
  }
  return normalizePaneRole(roles?.[0])
}

function normalizePaneRole(value: string | undefined): string {
  if (!value) return ''
  if (value === 'frontend_dev') return 'frontend'
  if (value === 'backend_dev') return 'backend'
  if (value === 'maintenance_dev') return 'maint'
  if (value === 'docs_dev') return 'docs'
  return value
}

function normalizePaneModel(value: string | undefined, effortLevel?: string): string {
  if (!value) return ''
  const model = value.trim()
  if (!model) return ''
  const known: Record<string, string> = {
    'claude-opus-4-8': 'o48',
    'claude-opus-4-7': 'o47',
    'claude-opus-4-6': 'o46',
    'claude-sonnet-4-6': 's46',
    'claude-sonnet-4-5': 's45',
    'claude-haiku-4-5': 'h45',
    'claude-haiku-4-6': 'h46',
    'opus-4.8': 'o48',
    'opus-4.7': 'o47',
    'opus-4.6': 'o46',
    'sonnet-4.6': 's46',
    'sonnet-4.5': 's45',
    'haiku-4.5': 'h45',
    'haiku-4.6': 'h46',
    'gpt-5.3-codex-spark': 'spark',
    'gpt-5.3-codex': 'codex',
    'gpt-5.5': 'gpt-5.5',
    'gpt-5.4': 'gpt-5.4',
    'gpt-5': 'gpt5',
    'gemini-3-pro': 'g3p',
    'gemini-3-flash': 'g3f'
  }
  const modelHint = known[model] || model
  const effortHint = normalizePaneEffort(effortLevel)
  if (effortHint && modelHint.toLowerCase().endsWith(`-${effortHint}`)) return modelHint
  return effortHint ? `${modelHint}-${effortHint}` : modelHint
}

function normalizePaneEffort(value: string | undefined): string {
  const effort = value?.trim().toLowerCase()
  if (!effort || effort === 'medium' || effort === 'auto' || effort === 'unknown') return ''
  if (effort === 'ultracode') return 'ultra'
  return effort
}

function normalizePaneWorkHint(state: string | undefined, taskTitle: string | undefined): string {
  const normalizedTitle = taskTitle?.trim()
  if (normalizedTitle) return `· ${normalizedTitle}`
  const normalizedState = state?.trim() || 'idle'
  return `· ${normalizedState}`
}

export interface PanePromptDeliveryFailure {
  paneIndex: number
  target: string
  diagnostic: TmuxDeliveryFailureDiagnostic
}

export function spawnAgentInPane(
  input: SpawnAgentInPaneInput,
  runner: TmuxRunner = defaultRunner
): TmuxDeliveryFailureDiagnostic | null {
  const ids = listPaneIds(input.sessionName, runner)
  const target = ids[input.paneIndex]
  if (!target) return null

  const title = formatPaneTitle({
    displayName: input.displayName,
    role: input.role,
    model: input.model
  })
  runOrThrow(runner, ['select-pane', '-t', target, '-T', title])
  const launchCmd = input.cwd
    ? `cd ${shellQuote(input.cwd)} && ${input.command}`
    : input.command
  pasteTextToTarget(target, launchCmd, runner)
  runOrThrow(runner, buildEnterKeyArgs(target))

  if (input.prompt) {
    try {
      sendTextToTargetWithEnterVerification(target, input.prompt, runner, { model: input.model })
    } catch (error) {
      if (error instanceof TmuxDeliveryFailed) return error.diagnostic
      throw error
    }
  }
  return null
}

export interface AgentWindow {
  createdSession: boolean
  windowIndex: number
  paneIndex: number
  paneId: string
}

/**
 * tmux may have created the window (the command timed out, or it succeeded but its coordinates were
 * unreadable), so the caller cannot claim that no window exists. Nothing was typed into it.
 */
export class AgentWindowAllocationUnknown extends Error {
  readonly code = 'AGENT_WINDOW_ALLOCATION_UNKNOWN'
  constructor(message: string, readonly sessionName: string) {
    super(message)
    this.name = 'AgentWindowAllocationUnknown'
  }
}

/**
 * Allocates one fresh tmux window for an agent in the workspace session (creating the session when
 * it does not exist yet) and returns its coordinates. Nothing is typed into it; existing windows and
 * panes are never reused, split or typed into. A refusal from tmux throws as usual (no window was
 * created); an outcome that may have created one throws AgentWindowAllocationUnknown.
 */
export function allocateAgentWindow(
  input: { sessionName: string; cwd: string },
  runner: TmuxRunner = defaultRunner
): AgentWindow {
  ensureTmuxInstalled(runner)
  const createdSession = !tmuxSessionExists(input.sessionName, runner)
  const format = ['-P', '-F', '#{window_index}|#{pane_index}|#{pane_id}']
  let created: TmuxRunResult
  try {
    created = createdSession
      ? runOrThrow(runner, ['new-session', '-d', '-s', input.sessionName, '-c', input.cwd, ...format])
      : runOrThrow(runner, ['new-window', '-d', '-t', `${input.sessionName}:`, '-c', input.cwd, ...format])
  } catch (error) {
    if (error instanceof TmuxCommandTimedOut) {
      throw new AgentWindowAllocationUnknown(`tmux did not answer while creating the agent window: ${error.message}`, input.sessionName)
    }
    throw error
  }
  const coordinates = /^(\d+)\|(\d+)\|(%\d+)\n?$/.exec(created.stdout)
  const [, windowText, paneText, paneId] = coordinates || []
  const windowIndex = Number(windowText)
  const paneIndex = Number(paneText)
  if (!coordinates || coordinates[0] !== created.stdout || !Number.isSafeInteger(windowIndex) || !Number.isSafeInteger(paneIndex)) {
    throw new AgentWindowAllocationUnknown(`tmux created the agent window but did not report its coordinates: ${created.stdout.trim() || '(empty output)'}`, input.sessionName)
  }
  return { createdSession, windowIndex, paneIndex, paneId }
}

/** Display options for a session the add-agent flow just created, and the new pane's title. */
export function prepareAgentWindow(
  window: AgentWindow,
  input: { sessionName: string; displayName: string; role: string; model?: string },
  runner: TmuxRunner = defaultRunner
): void {
  if (window.createdSession) applySessionDisplayOptions(input.sessionName, runner)
  runOrThrow(runner, ['select-pane', '-t', window.paneId, '-T', formatPaneTitle({ displayName: input.displayName, role: input.role, model: input.model })])
}

/**
 * Types the launch command into the allocated pane. A failure before Enter means the command was
 * not submitted; a failure on Enter itself leaves the submission unknown.
 */
export function submitAgentCommand(
  paneId: string,
  command: string,
  runner: TmuxRunner = defaultRunner
): { submitted: true } | { submitted: false | 'unknown'; error: unknown } {
  try {
    pasteTextToTarget(paneId, command, runner)
  } catch (error) {
    return { submitted: false, error }
  }
  try {
    runOrThrow(runner, buildEnterKeyArgs(paneId))
  } catch (error) {
    return { submitted: 'unknown', error }
  }
  return { submitted: true }
}

/** Closes a pane by its id (a window with one pane closes with it). */
export function killPaneById(paneId: string, runner: TmuxRunner = defaultRunner): void {
  runOrThrow(runner, ['kill-pane', '-t', paneId])
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function applySessionDisplayOptions(
  sessionName: string,
  runner: TmuxRunner = defaultRunner
): void {
  runOrThrow(runner, ['set-option', '-t', sessionName, 'pane-border-status', 'top'])
  runOrThrow(runner, ['set-option', '-t', sessionName, 'pane-border-style', 'fg=colour39'])
  runOrThrow(runner, ['set-option', '-t', sessionName, 'pane-active-border-style', 'fg=colour214,bold'])
  runOrThrow(runner, [
    'set-option',
    '-t',
    sessionName,
    'pane-border-format',
    CODORQ_PANE_BORDER_FORMAT
  ])
  runOrThrow(runner, ['set-window-option', '-t', sessionName, 'allow-rename', 'off'])
  setWindowOptionIfSupported(sessionName, 'allow-set-title', 'off', runner)
  runOrThrow(runner, ['set-window-option', '-t', sessionName, 'automatic-rename', 'off'])
}

export function applyLayout(
  sessionName: string,
  plan: LayoutPlan,
  runner: TmuxRunner = defaultRunner
): void {
  for (const split of plan.splits) {
    issueSplit(sessionName, split, runner)
  }

  const ids = listPaneIds(sessionName, runner)
  for (const pane of plan.panes) {
    const target = ids[pane.index]
    if (!target) continue

    runOrThrow(runner, [
      'resize-pane',
      '-t',
      target,
      '-x',
      `${pane.geometry.w}%`,
      '-y',
      `${pane.geometry.h}%`
    ])
  }
}

function issueSplit(
  sessionName: string,
  split: LayoutSplit,
  runner: TmuxRunner
): void {
  const ids = listPaneIds(sessionName, runner)
  const target = ids[split.from]
  if (!target) return

  const flag = split.direction === 'vertical' ? '-v' : '-h'
  // '-l N%' instead of '-p N': tmux 3.4 rejects the deprecated -p percentage
  // flag ('size missing'); -l with a % suffix works on tmux >= 3.1.
  runOrThrow(runner, ['split-window', flag, '-t', target, '-l', `${split.percent}%`])
}

export interface CreateTmuxSessionInput {
  workspaceId: string
  roster: AgentRoster
  command?: string // fallback
  commandsByAgentId?: Readonly<Record<string, string>>
  promptsByAgentId?: Readonly<Record<string, string>>
  cwdByAgentId?: Readonly<Record<string, string>>
}

export interface CreateTmuxSessionResult {
  sessionName: string
  plan: LayoutPlan
  created: boolean
  spawnedPaneIndices: number[]
  reusedPaneIndices: number[]
  promptDeliveryFailures: PanePromptDeliveryFailure[]
}

export function createTmuxSessionForWorkspace(
  input: CreateTmuxSessionInput,
  runner: TmuxRunner = defaultRunner
): CreateTmuxSessionResult {
  ensureTmuxInstalled(runner)

  const sessionName = buildWorkspaceSessionName(input.workspaceId)
  const plan = computeLayout(input.roster)
  const existed = tmuxSessionExists(sessionName, runner)

  const promptDeliveryFailures: PanePromptDeliveryFailure[] = []

  if (!existed) {
    runOrThrow(runner, ['new-session', '-d', '-s', sessionName])
    applySessionDisplayOptions(sessionName, runner)
    applyLayout(sessionName, plan, runner)
    const spawned: number[] = []
    for (const pane of plan.panes) {
      const failure = spawnPane(sessionName, pane, input, runner)
      if (failure) promptDeliveryFailures.push(failure)
      spawned.push(pane.index)
    }
    return {
      sessionName,
      plan,
      created: true,
      spawnedPaneIndices: spawned,
      reusedPaneIndices: [],
      promptDeliveryFailures
    }
  }

  applySessionDisplayOptions(sessionName, runner)
  const existingByPosition = listPaneTitles(sessionName, runner)
  const spawned: number[] = []
  const reused: number[] = []
  for (const pane of plan.panes) {
    const entry = entryForPane(input.roster, pane)
    if (!entry) continue
    const title = formatPaneTitle({
      displayName: entry.displayName,
      role: entry.role,
      model: entry.model
    })
    if (existingByPosition[pane.index] === title) {
      reused.push(pane.index)
      continue
    }

    const split = plan.splits[pane.index - 1]
    if (split) {
      issueSplit(sessionName, split, runner)
    } else {
      runOrThrow(runner, ['split-window', '-h', '-t', sessionName])
    }

    const failure = spawnPane(sessionName, pane, input, runner)
    if (failure) promptDeliveryFailures.push(failure)
    spawned.push(pane.index)
  }

  const currentIds = listPaneIds(sessionName, runner)
  for (const pane of plan.panes) {
    const target = currentIds[pane.index]
    if (!target) continue

    runOrThrow(runner, [
      'resize-pane',
      '-t',
      target,
      '-x',
      `${pane.geometry.w}%`,
      '-y',
      `${pane.geometry.h}%`
    ])
  }

  return {
    sessionName,
    plan,
    created: false,
    spawnedPaneIndices: spawned,
    reusedPaneIndices: reused,
    promptDeliveryFailures
  }
}

function entryForPane(roster: AgentRoster, pane: LayoutPane) {
  return roster.find(r => r.agentId === pane.agentId)
}

function spawnPane(
  sessionName: string,
  pane: LayoutPane,
  input: CreateTmuxSessionInput,
  runner: TmuxRunner
): PanePromptDeliveryFailure | null {
  const entry = entryForPane(input.roster, pane)
  if (!entry) return null

  let command = input.commandsByAgentId?.[entry.agentId]
  if (!command) {
    if (input.command) {
      command = input.command
    } else {
      // Build command from roster entry if no explicit command provided
      command = buildAgentLaunchCommand({
        family: entry.family,
        model: entry.model,
        effort: entry.effort,
        profile: entry.profile,
        workspaceId: input.workspaceId,
        agentId: entry.agentId,
        cwd: input.cwdByAgentId?.[entry.agentId]
      })
    }
  }

  const prompt = input.promptsByAgentId?.[entry.agentId]

  const diagnostic = spawnAgentInPane(
    {
      sessionName,
      paneIndex: pane.index,
      displayName: entry.displayName,
      role: entry.role,
      model: entry.model,
      command,
      prompt
    },
    runner
  )
  if (!diagnostic) return null
  return { paneIndex: pane.index, target: diagnostic.target, diagnostic }
}
