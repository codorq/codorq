#!/usr/bin/env node
// Agent terminal-title sync helper.
//
// Reads the current agent's workspace_my_work via the local Codorq CLI, derives
// the agent state, composes a title `<workspace> · <displayName> · [<state>] <taskShortId> <taskTitle>`,
// and writes it to the terminal. When $TMUX is set, the pane title is written
// via `tmux select-pane -t $TMUX_PANE -T <title>` and the outer WezTerm tab is
// targeted by its pane id (resolved from $WEZTERM_PANE, the tmux client's tty,
// or the current tty);
// otherwise it falls back to `wezterm cli set-tab-title`, scoped to
// `$WEZTERM_PANE` when WezTerm exposes it. Silent no-op when env vars are
// missing, when the target binary is unavailable, or when the workspace lookup
// fails. A verified tmux client can receive a neutral workspace label from a
// registered project mapping even while agent identity is unresolved.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  deriveAgentState,
  deriveDisplayName,
  formatPaneTitle,
  formatTabTitle,
  formatWorkspaceTabTitle
} from './lib/agent-tab-title-format.mjs'
import { readChannelStateCandidates } from './lib/channel-state-candidates.mjs'
import { pruneDeadChannelStateClaims, reconcileBindingDiagnostics } from './lib/channel-state-prune.mjs'
import { resolveCurrentTmuxPane } from './lib/current-tmux-pane.mjs'
import { resolveCurrentWeztermPaneTarget } from './lib/current-wezterm-pane.mjs'
import { resolveWeztermPaneOwner } from './lib/wezterm-pane-owner.mjs'
import { PANE_IDENTITY_REASONS, resolvePaneIdentity } from './lib/pane-identity.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = join(__dirname, '..')
const distEntry = process.env.CODORQ_AGENT_TAB_TITLE_DIST || join(rootDir, 'dist', 'index.js')
const wezBin = process.env.CODORQ_AGENT_TAB_TITLE_WEZTERM || 'wezterm'
const tmuxBin = process.env.CODORQ_AGENT_TAB_TITLE_TMUX || 'tmux'
const psBin = process.env.CODORQ_AGENT_TAB_TITLE_PS || 'ps'

const args = process.argv.slice(2)
const debug = args.includes('--debug') || process.env.CODORQ_AGENT_TAB_TITLE_DEBUG === '1'
const tmuxPane = resolveCurrentTmuxPane({ tmuxBin, psBin, spawnSync })
const tmuxActive = Boolean(tmuxPane)
const weztermOptions = { weztermBin: wezBin, tmuxBin, tmuxPane, spawnSync }
const tmuxHost = tmuxActive ? resolveCurrentWeztermPaneTarget(weztermOptions) : null
const weztermPane = tmuxActive ? tmuxHost?.paneId : readString(process.env.WEZTERM_PANE)
const staleTmuxHint = !tmuxActive && Boolean(readString(process.env.TMUX) || readString(process.env.TMUX_PANE))
// A current WezTerm pane is independent transport evidence. Ignore inherited
// tmux hints from the process that spawned it instead of preventing the
// pane-scoped identity/title path from running.
if (staleTmuxHint && !weztermPane) bail('tmux pane unresolved; refusing to retitle the active pane')

const tmuxWorkspace = tmuxHost && existsSync(distEntry) ? resolveTmuxWorkspace(tmuxHost.tmuxSessionId) : undefined
if (tmuxWorkspace) {
  // The client can switch sessions while we resolve projects via the backend.
  const currentHost = resolveCurrentWeztermPaneTarget(weztermOptions)
  if (currentHost?.paneId === tmuxHost.paneId && currentHost.tmuxSessionId === tmuxHost.tmuxSessionId) {
    applyWeztermTabTitle(formatWorkspaceTabTitle({ workspace: tmuxWorkspace }), { silentOnMissing: true })
  }
}

const familyArg = readArg(args, '--family') || null
const familyHint = (familyArg || process.env.CODORQ_AGENT_FAMILY || '').trim() || null
let workspaceId = readArg(args, '--workspace') || process.env.CODORQ_WORKSPACE_ID
const agentIdArg = readArg(args, '--agent-id')
let agentId = agentIdArg || process.env.CODORQ_AGENT_ID
if (!agentIdArg && familyArg && agentId && !agentIdMatchesFamily(agentId, familyArg)) {
  agentId = null
}
// An explicit env/arg agent id is trusted for identity but NOT for pane ownership: it is
// verified globally against the current pane immediately before any tmux title write.
const explicitAgentId = agentId
let inferredIdentity = null
let inferenceReason = null
if (!workspaceId || !agentId) {
  const resolution = inferIdentityFromChannelState({
    familyHint: familyArg || process.env.CODORQ_AGENT_FAMILY || process.env.MEMORY_START_AGENT,
    workspaceIdHint: workspaceId,
    watchPid: parsePositiveInt(process.env.CODORQ_AGENT_WATCH_PID) || process.ppid,
    requireWatchPidMatch: tmuxActive,
    paneHint: tmuxPane,
    stateDir: process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state'),
    pruneDeadClaims: tmuxActive
  })
  inferredIdentity = resolution?.identity || null
  inferenceReason = resolution?.reason || null
  workspaceId = workspaceId || inferredIdentity?.workspaceId
  agentId = agentId || inferredIdentity?.agentId
}
if (tmuxActive && !agentId) {
  const recovered = resolveAgentFromPaneEvidence({
    workspaceId,
    family: familyArg || process.env.CODORQ_AGENT_FAMILY || inferredIdentity?.family || process.env.MEMORY_START_AGENT,
    tmuxPane,
    tmuxSessionName: process.env.CODORQ_TMUX_SESSION_NAME || process.env.TMUX_SESSION_NAME,
    tmuxWindowIndex: parseOptionalInt(process.env.CODORQ_TMUX_WINDOW_INDEX || process.env.TMUX_WINDOW_INDEX),
    tmuxPaneIndex: parseOptionalInt(process.env.CODORQ_TMUX_PANE_INDEX || process.env.TMUX_PANE_INDEX)
  })
  if (recovered?.ok === true && recovered.agentId) {
    agentId = recovered.agentId
    workspaceId = workspaceId || recovered.workspaceId
    inferredIdentity = {
      ...(inferredIdentity || {}),
      agentId: recovered.agentId,
      workspaceId: recovered.workspaceId || workspaceId,
      family: recovered.family || inferredIdentity?.family || null
    }
    inferenceReason = null
  } else if (recovered?.reason) {
    inferenceReason = recovered.reason
  }
}
if (!workspaceId || !agentId) {
  // Unresolved identity cannot authorize an agent title.
  bail(`missing CODORQ_WORKSPACE_ID or CODORQ_AGENT_ID${inferenceReason ? `: ${inferenceReason}` : ''}`)
}

if (!existsSync(distEntry)) bail('dist entry missing; run npm run build')

let myWork = loadWorkspaceMyWork(workspaceId, agentId)
if (myWork?.ok !== true && shouldRetryWithPaneEvidence(myWork?.errorCode)) {
  const recovered = resolveAgentFromPaneEvidence({
    workspaceId,
    family: familyArg || process.env.CODORQ_AGENT_FAMILY || inferredIdentity?.family || process.env.MEMORY_START_AGENT,
    tmuxPane,
    tmuxSessionName: process.env.CODORQ_TMUX_SESSION_NAME || process.env.TMUX_SESSION_NAME,
    tmuxWindowIndex: parseOptionalInt(process.env.CODORQ_TMUX_WINDOW_INDEX || process.env.TMUX_WINDOW_INDEX),
    tmuxPaneIndex: parseOptionalInt(process.env.CODORQ_TMUX_PANE_INDEX || process.env.TMUX_PANE_INDEX)
  })
  if (recovered?.ok === true && recovered.agentId) {
    agentId = recovered.agentId
    if (!workspaceId && recovered.workspaceId) workspaceId = recovered.workspaceId
    inferredIdentity = {
      ...(inferredIdentity || {}),
      agentId: recovered.agentId,
      workspaceId: recovered.workspaceId || workspaceId,
      family: recovered.family || inferredIdentity?.family || null
    }
    inferenceReason = null
    myWork = loadWorkspaceMyWork(workspaceId, agentId)
  } else if (recovered?.reason) {
    inferenceReason = recovered.reason
  }
}

if (myWork?.ok !== true) {
  if (workspaceId && agentId) {
    const bootstrapResult = runDistJson(['workspace-bootstrap', '--workspace', workspaceId, '--agent-id', agentId, '--lite'], 'workspace-bootstrap')
    if (bootstrapResult?.ok === true && bootstrapResult.bootstrap?.me) {
      const me = bootstrapResult.bootstrap.me
      myWork = {
        ok: true,
        displayName: me.displayName,
        family: me.family,
        model: me.model || me.metadata?.model,
        effortLevel: me.metadata?.effortLevel || me.metadata?.effort,
        roles: me.roles,
        myInProgress: [],
        assignedToMe: [],
        channelAttention: []
      }
    }
  }
}

if (myWork?.ok !== true) bail(`workspace-my-work not ok: ${myWork?.errorCode || inferenceReason || 'unknown'}`)

// When the pane declares a family (--family / CODORQ_AGENT_FAMILY) but the resolved
// agent id belongs to a different family, the pane title and the agent's real identity
// disagree (e.g. an antigravity `agy` pane resolving a stale claude/codex channel-state
// record would otherwise be stamped `cl-`/`cx-...`). Refuse to project the cross-family
// label: preserve the current physical owner title. A matching or absent family hint leaves resolution unchanged.
if (familyHint && agentId && !agentIdMatchesFamily(agentId, familyHint)) {
  bail(`pane ${tmuxPane || '(none)'} resolved agent ${agentId} does not match declared family ${familyHint}; refusing to project a cross-family label`)
}

const family = (
  familyArg ||
  process.env.CODORQ_AGENT_FAMILY ||
  inferredIdentity?.family ||
  readString(myWork.family) ||
  agentId.split('-')[0] ||
  ''
).trim() || null
const model = readString(myWork.model) || (process.env.CODORQ_AGENT_MODEL || '').trim() || null
const effortLevel =
  readString(myWork.effortLevel) ||
  readString(myWork.effort) ||
  (process.env.CODORQ_AGENT_EFFORT_LEVEL || process.env.CODORQ_AGENT_EFFORT || '').trim() ||
  null
const backendRoles = parseStringArray(myWork.roles)
const roles = backendRoles.length > 0 ? backendRoles : parseCsv(process.env.CODORQ_AGENT_ROLES || '')

const displayName = deriveDisplayName({
  envHint: myWork.displayName || process.env.CODORQ_AGENT_DISPLAY_NAME,
  agentId,
  family,
  model,
  roles
})

const workspace = (process.env.CODORQ_WORKSPACE_ID === workspaceId
  ? process.env.CODORQ_WORKSPACE_DISPLAY_NAME : null) || workspaceId

const stateInfo = deriveAgentState(myWork, { agentId, roles })
const title = formatTabTitle({
  workspace,
  displayName,
  state: stateInfo.state,
  taskShortId: stateInfo.taskShortId,
  taskTitle: stateInfo.taskTitle
})

if (debug) console.error(`[agent-tab-title] composed: ${title}`)

if (tmuxActive) {
  const paneTitle = formatPaneTitle({
    paneId: tmuxPane,
    displayName,
    roles,
    model,
    effortLevel,
    state: stateInfo.state,
    taskTitle: stateInfo.taskTitle
  })
  if (debug) console.error(`[agent-tab-title] pane: ${paneTitle}`)
  // Recheck the actual stable pane globally immediately before writing its agent title.
  // Workspace/family hints and inherited env values cannot hide a foreign current owner.
  const owner = resolveAgentFromPaneEvidence({ tmuxPane })
  if (owner?.ok !== true || owner.agentId !== agentId || owner.workspaceId !== workspaceId) {
    bail(`pane ${tmuxPane} ownership unresolved or foreign; agent title unchanged`)
  }
  applyTmuxPaneTitle(paneTitle, tmuxPane)

  // A verified agent remains a fallback for sessions with no mapped projects.
  // A conflicting project mapping must never pick a different label per pane.
  if (tmuxWorkspace === undefined) {
    const workspaceTabTitle = formatWorkspaceTabTitle({ workspace })
    if (debug) console.error(`[agent-tab-title] workspace tab: ${workspaceTabTitle}`)
    applyWeztermTabTitle(workspaceTabTitle, { silentOnMissing: true })
  }
} else {
  const owner = resolveWeztermPaneOwner({
    paneId: weztermPane,
    stateDir: process.env.CODORQ_CHANNEL_STATE_DIR || join(homedir(), '.codorq', 'channel-state'),
    weztermBin: wezBin, psBin, spawnSync, isProcessAlive
  })
  if (!owner || owner.agentId !== agentId || owner.workspaceId !== workspaceId) {
    bail(`WezTerm pane ${weztermPane || '(none)'} ownership unresolved or foreign; title unchanged`)
  }
  applyWeztermTabTitle(title, { silentOnMissing: false })
}

process.exit(0)

function applyTmuxPaneTitle(value, paneTarget) {
  if (!paneTarget) {
    // Without an explicit pane target, `select-pane -T` retitles the attached
    // client's ACTIVE pane, which may belong to the lead or another agent.
    bail('tmux pane unresolved; refusing to retitle the active pane')
  }
  const args = ['select-pane', '-t', paneTarget, '-T', value]
  const result = spawnSync(tmuxBin, args, { encoding: 'utf-8' })
  if (result.error && result.error.code === 'ENOENT') {
    bail('tmux binary not on PATH despite $TMUX set')
  }
  if ((result?.status ?? 1) !== 0) {
    bail(`tmux select-pane exited ${result?.status}`)
  }
}

function applyWeztermTabTitle(value, { silentOnMissing } = { silentOnMissing: false }) {
  // Write BOTH title fields. Focus/attach discovery reads tab_title first but
  // falls back to window_title; leaving window_title empty made this script
  // the writer of a field no reader ever saw populated (task 80964dfd).
  //
  // The pane id stays the one `weztermPane` resolved: under tmux that is the WezTerm pane actually
  // hosting this tmux pane, which is what scopes the write to the owning tab instead of whichever
  // tab is active.
  const weztermPaneId = tmuxActive ? weztermPane : weztermPane || readString(process.env.WEZTERM_PANE)
  if (tmuxActive && !weztermPaneId) {
    if (debug) console.error('[agent-tab-title] skip wezterm: owning client pane unresolved')
    return
  }
  for (const subcommand of ['set-tab-title', 'set-window-title']) {
    const args = ['cli', subcommand]
    if (weztermPaneId) args.push('--pane-id', weztermPaneId)
    args.push(value)
    const result = spawnSync(wezBin, args, { encoding: 'utf-8' })
    if (result.error && result.error.code === 'ENOENT') {
      if (silentOnMissing) {
        if (debug) console.error('[agent-tab-title] skip wezterm: binary not on PATH (tmux mode)')
        return
      }
      bail('wezterm binary not on PATH')
    }
    if ((result?.status ?? 1) !== 0) {
      if (silentOnMissing) {
        if (debug) console.error(`[agent-tab-title] skip wezterm: ${subcommand} exited ${result?.status} (tmux mode)`)
        continue
      }
      bail(`wezterm cli ${subcommand} exited ${result?.status}`)
    }
  }
}

function resolveTmuxWorkspace(sessionId) {
  const result = spawnSync(tmuxBin, ['list-panes', '-s', '-t', sessionId, '-F', '#{pane_id}\t#{pane_current_path}'], {
    encoding: 'utf-8', timeout: 2000
  })
  if (result?.status !== 0 || !result.stdout.trim()) return undefined

  // Cwds identify registered projects for the session label only. Require agreement
  // across the session so a background pane or inherited env cannot choose the label.
  const panes = result.stdout.trimEnd().split('\n').map(line => line.split('\t'))
  if (!panes.some(([pane]) => pane === tmuxPane) ||
      panes.some(parts => parts.length !== 2 || !/^%\d+$/.test(parts[0]) || !parts[1].startsWith('/'))) return null

  let workspace
  let hasUnmappedProject = false
  for (const project of new Set(panes.map(([, path]) => path))) {
    const lookup = runDistJson(['workspace-resolve', '--project', project], 'workspace-resolve', { optional: true })
    const id = lookup?.ok === true ? readString(lookup.workspace?.id) : ''
    if (lookup?.ambiguousWorkspaceIds?.length || (workspace && id && workspace !== id)) return null
    if (id) workspace = id
    else hasUnmappedProject = true
  }
  return workspace && hasUnmappedProject ? null : workspace
}

function runDistJson(args, label, { optional = false } = {}) {
  const result = spawnSync(process.execPath, [distEntry, ...args], {
    cwd: rootDir, env: process.env, encoding: 'utf-8',
    ...(optional ? { timeout: 2000 } : {})
  })
  if ((result?.status ?? 1) !== 0) {
    if (optional) return null
    bail(`${label} exited ${result?.status}`)
  }
  try {
    return JSON.parse((result.stdout || '').trim())
  } catch (err) {
    if (optional) return null
    bail(`${label} returned non-JSON: ${err.message}`)
  }
}

function loadWorkspaceMyWork(workspace, agent) {
  const argv = ['workspace-my-work', '--workspace', workspace, '--agent-id', agent]
  // Authorize observation only for the process-resolved pane's exact global owner.
  // An internal/foreign queue read must not observe or mutate another native client.
  if (tmuxActive && tmuxPane && agentIdMatchesFamily(agent, 'codex')) {
    const owner = resolveAgentFromPaneEvidence({ tmuxPane })
    if (owner?.ok === true && owner.agentId === agent && owner.workspaceId === workspace && owner.family === 'codex') {
      argv.push('--observe-model-pane', tmuxPane)
    }
  }
  return runDistJson(argv, 'workspace-my-work')
}

function resolveAgentFromPaneEvidence({ workspaceId, family, tmuxPane, tmuxSessionName, tmuxWindowIndex, tmuxPaneIndex }) {
  if (!tmuxPane && (!tmuxSessionName || typeof tmuxPaneIndex !== 'number')) return null
  const argv = ['pane-agent-resolve']
  if (workspaceId) argv.push('--workspace', workspaceId)
  if (family) argv.push('--family', family)
  if (tmuxPane) argv.push('--tmux-pane', tmuxPane)
  if (tmuxSessionName) argv.push('--tmux-session', tmuxSessionName)
  if (typeof tmuxWindowIndex === 'number') argv.push('--tmux-window-index', String(tmuxWindowIndex))
  if (typeof tmuxPaneIndex === 'number') argv.push('--tmux-pane-index', String(tmuxPaneIndex))
  return runDistJson(argv, 'pane-agent-resolve')
}

function shouldRetryWithPaneEvidence(errorCode) {
  return errorCode === 'agent_not_active' ||
    errorCode === 'agent_not_live' ||
    errorCode === 'agent_not_found' ||
    errorCode === 'identity_conflict'
}

function readArg(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

function readString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function parseCsv(value) {
  if (typeof value !== 'string') return []
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseStringArray(value) {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => readString(item))
    .filter(Boolean)
}

function inferIdentityFromChannelState({ familyHint, workspaceIdHint, watchPid, requireWatchPidMatch, paneHint, stateDir, pruneDeadClaims }) {
  if (!stateDir || !existsSync(stateDir)) return { identity: null, reason: 'missing_channel_state' }

  const resolve = () => {
    const candidates = readChannelStateCandidates({ stateDir, familyHint, workspaceIdHint })
    return resolvePaneIdentity(candidates, { tmuxPane: paneHint, watchPid, requireWatchPidMatch })
  }

  const first = resolve()
  if (first.identity || !pruneDeadClaims || !shouldRetryAfterDeadClaimPrune(first.reason)) return first

  const pruned = pruneDeadChannelStateClaims(stateDir, isProcessAlive)
  if (pruned <= 0) return first
  reconcileBindingDiagnostics(stateDir, { at: new Date().toISOString() })
  return resolve()
}

function shouldRetryAfterDeadClaimPrune(reason) {
  return reason === PANE_IDENTITY_REASONS.AMBIGUOUS_SAME_PANE ||
    reason === PANE_IDENTITY_REASONS.DUPLICATE_ACROSS_PANES ||
    reason === PANE_IDENTITY_REASONS.NO_CURRENT_STATE
}

function parsePositiveInt(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  return Math.floor(parsed)
}

function parseOptionalInt(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) return null
  return parsed
}

function agentIdMatchesFamily(agentId, family) {
  const normalizedFamily = String(family || '').trim().toLowerCase()
  const normalizedAgentId = String(agentId || '').trim().toLowerCase()
  if (!normalizedFamily || !normalizedAgentId) return true
  if (normalizedFamily === 'antigravity') {
    return normalizedAgentId.startsWith('antigravity-') || normalizedAgentId.startsWith('gemini-') || normalizedAgentId.startsWith('ag-')
  }
  if (normalizedFamily === 'codex') {
    return normalizedAgentId.startsWith('codex-') || normalizedAgentId.startsWith('cx-')
  }
  if (normalizedFamily === 'claude') {
    return normalizedAgentId.startsWith('claude-') || normalizedAgentId.startsWith('cl-')
  }
  if (normalizedFamily === 'opencode') {
    return normalizedAgentId.startsWith('opencode-') || normalizedAgentId.startsWith('oc-')
  }
  return normalizedAgentId.startsWith(`${normalizedFamily}-`)
}

// Liveness probe for channel-state watchPids: signal 0 checks existence without
// delivering a signal. ESRCH means the process is gone (dead claim); EPERM means it
// exists under another uid, so treat it as alive and never prune a live sibling.
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err && err.code === 'EPERM'
  }
}

function bail(reason) {
  if (debug) console.error(`[agent-tab-title] skip: ${reason}`)
  process.exit(0)
}
