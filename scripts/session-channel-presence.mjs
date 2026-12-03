#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  decidePresenceMode,
  PRESENCE_DECISION_SHORT_CIRCUIT
} from './lib/session-presence-decision.mjs'
import { pruneStalePaneClaims, reconcileBindingDiagnostics } from './lib/channel-state-prune.mjs'
import { probeProviderProcess } from './lib/provider-process.mjs'
import { resolveCurrentTmuxPane } from './lib/current-tmux-pane.mjs'
import { resolveCodexProfile } from './lib/codex-model.mjs'
import { resolveAntigravityProfile } from './lib/antigravity-model.mjs'
import { writeCaptureLog } from './lib/capture-hook.mjs'
import { readStdinBounded } from './lib/read-stdin-bounded.mjs'
import { writePostTurnDecision } from './lib/post-turn-decision-receipt.mjs'
import {
  armSessionEndWatchdog,
  childTimeoutMs,
  remainingBudgetMs,
  resolveSessionEndDeadline,
  runBounded,
  SESSION_END_MIN_SLICE_MS
} from './lib/session-end-budget.mjs'
import {
  isOwnHeartbeatDaemonPid as isOwnHeartbeatDaemonPidOf,
  isOwnPresenceChildPid as isOwnPresenceChildPidOf
} from './lib/process-ownership.mjs'
import { daemonLivenessStaleMs, isLiveRecordedDaemonPid } from './lib/daemon-liveness.mjs'
import { runBoundedAgentRegister } from './lib/bounded-agent-register.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const rootDir = join(__dirname, '..')
const distEntry = join(rootDir, 'dist', 'index.js')
const heartbeatScript = join(__dirname, 'channel-presence-heartbeat.mjs')
const inboxPollerScript = join(__dirname, 'channel-inbox-poller.mjs')
const titleScript = join(__dirname, 'agent-tab-title.mjs')
const tmuxBin = process.env.CODORQ_SESSION_PRESENCE_TMUX || 'tmux'
const psBin = process.env.CODORQ_SESSION_PRESENCE_PS || 'ps'
const PROVIDER_PROCESS_NEXT_STEP = 'Start the agent CLI itself as the pane\'s process (one interactive client per tmux pane, not behind a wrapper script or in print mode) with `ps` available, then start a new session in a fresh pane; see "Supported launch shapes" in GETTING_STARTED.'
const ownershipDeps = {
  psBin,
  spawnSync,
  isProcessAlive,
  sleep: sleepSync,
  // Resolved lazily: the state key (and therefore the liveness paths) is only known once the
  // session id has been read from the hook payload.
  isLiveRecordedDaemonPid: (pid) => isLiveRecordedDaemonPid(pid, daemonLivenessPaths(), {
    staleMs: daemonLivenessStaleMs(resolvedHeartbeatIntervalMs)
  })
}
let resolvedHeartbeatIntervalMs


const args = process.argv.slice(2)
const agent = readFlag(args, '--agent') || process.env.MEMORY_START_AGENT || 'codex'
const mode = readFlag(args, '--mode') || 'start'
const sourceFlag = readNonEmpty(readFlag(args, '--source'))
const watchPidFlag = parsePid(readFlag(args, '--watch-pid'))
const lifecycleCaptureTimeoutMsRaw = Number(process.env.CODORQ_PRECOMPACT_TIMEOUT_MS || '4000')
const lifecycleCaptureTimeoutMs = Number.isFinite(lifecycleCaptureTimeoutMsRaw) && lifecycleCaptureTimeoutMsRaw > 0
  ? Math.floor(lifecycleCaptureTimeoutMsRaw)
  : 4000
const topic = process.env.CODORQ_CHANNEL_TOPIC || 'agents/presence'
const socket = process.env.CODORQ_CHANNEL_SOCKET || ''
const stateDir = process.env.CODORQ_CHANNEL_STATE_DIR
  || join(homedir(), '.codorq', 'channel-state')

if (!existsSync(distEntry)) process.exit(0)
if (!existsSync(heartbeatScript)) process.exit(0)
if (mode !== 'start' && mode !== 'closing' && mode !== 'end') process.exit(0)

// Closing/end modes share the SessionEnd hook's one absolute deadline. Closing makes the agent
// non-dispatchable before capture starts; end performs the remaining local/channel cleanup.
const deadlineEpochMs = resolveSessionEndDeadline()
if (mode === 'closing' || mode === 'end') {
  armSessionEndWatchdog(deadlineEpochMs, () => {
    writeCaptureLog({ ok: false, trigger: 'session_end', agent, reason: 'session_end_budget_exhausted' })
  })
}

// Waiting 3s for a payload that may never arrive is most of the end budget on its own, so both
// SessionEnd phases wait only for what they can afford.
const configuredStdinTimeoutMs = Number(process.env.CODORQ_PRESENCE_STDIN_TIMEOUT_MS || '3000')
const stdinTimeoutMs = mode === 'closing' || mode === 'end'
  ? Math.max(SESSION_END_MIN_SLICE_MS, Math.min(configuredStdinTimeoutMs, Math.floor(remainingBudgetMs(deadlineEpochMs) / 4)))
  : configuredStdinTimeoutMs
const stdinText = await readStdinBounded(process.stdin, stdinTimeoutMs)
const payload = parseMaybeJson(stdinText)
let sessionId = pickValue(payload, [
  'sessionId',
  'session_id',
  'conversationId',
  'conversation_id'
]) || process.env.CODORQ_SESSION_ID
// End-mode must still clean up when the hook could not supply a session id
// (empty stdin payload, unset CODORQ_SESSION_ID); it falls back to pane-based
// state resolution below. Start-mode keeps requiring a session key.
if (!sessionId && mode === 'start') process.exit(0)

mkdirSync(stateDir, { recursive: true })
const key = sessionId ? sanitize(`${agent}-${sessionId}`) : null
let statePath = key ? join(stateDir, `${key}.json`) : null

// Ownership evidence written by this session's own daemons, keyed off the state file so a
// re-registration under the same session reads the record the previous daemon is still refreshing.
function daemonLivenessPathFor(role) {
  return statePath ? statePath.replace(/\.json$/, `.${role}.live.json`) : null
}

function daemonLivenessPaths() {
  return [daemonLivenessPathFor('heartbeat'), daemonLivenessPathFor('inbox-poller')].filter(Boolean)
}
const payloadWorkspaceId = pickValue(payload, ['workspaceId', 'workspace_id'])
const projectPath = pickValue(payload, ['projectPath', 'project_path', 'cwd', 'workspace'])
const currentTmuxPane = resolveCurrentTmuxPane({ tmuxBin, psBin, spawnSync }) || null
const currentWeztermPane = currentTmuxPane ? null : readNonEmpty(process.env.WEZTERM_PANE)
const effectiveProjectPath = typeof projectPath === 'string' && projectPath.trim()
  ? projectPath.trim()
  : process.cwd()
// A fixed label set when the workspace-resolve child fails outright (non-zero exit or spawn
// error), as opposed to answering that the path belongs to no workspace. A failed child says
// nothing about the workspace, so it must not be allowed to erase an identity this session already
// carried, and the label never carries child output.
let workspaceResolveFailure = null
const pathResolution = resolveWorkspaceFromProjectPath(effectiveProjectPath)
const pathWorkspaceId = pathResolution.workspaceId
// Equal claims on the project path: the payload workspace is a hint here, not a selection, so it
// must not pick one of them. OpenCode passes its workspace explicitly and keeps that precedence.
let workspaceId = agent === 'opencode'
  ? (payloadWorkspaceId || pathWorkspaceId)
  : pathResolution.ambiguousWorkspaceIds ? null : (pathWorkspaceId || payloadWorkspaceId)
let workspaceResolutionSource = pathWorkspaceId ? 'cwd' : (payloadWorkspaceId ? 'payload' : null)
if (!workspaceId && pathResolution.ambiguousWorkspaceIds) {
  console.error(`[session-channel-presence] workspace_path_ambiguous: ${effectiveProjectPath} belongs equally to workspaces ${pathResolution.ambiguousWorkspaceIds.join(', ')}; not registering. Start the agent with an explicit workspace.`)
}

if (mode === 'start') {
  const payloadSource = pickValue(payload, ['source', 'sessionSource', 'session_source'])
  const payloadWatchPid = parsePid(String(pickValue(payload, ['pid', 'processId', 'process_id']) || ''))
  const declaredWatchPid = watchPidFlag || payloadWatchPid
  const sessionSource = sourceFlag === 'post-response' ? 'post-response' : (payloadSource || sourceFlag ||
    (agent === 'antigravity' && workspaceId && !existsSync(statePath) &&
      isAntigravityConversationRotation(stateDir, workspaceId, sessionId, currentTmuxPane, declaredWatchPid) ? 'clear' : undefined))
  const hostPlatform = process.env.CODORQ_SESSION_PRESENCE_PS && process.env.CODORQ_TEST_PLATFORM
    ? process.env.CODORQ_TEST_PLATFORM : process.platform
  const unwrapLinuxClaudeHookShell = hostPlatform === 'linux' && agent === 'claude' &&
    sessionSource !== 'post-response' && Boolean(watchPidFlag) && !payloadWatchPid
  const processProvenance = declaredWatchPid ? probeProviderProcess(declaredWatchPid,
    {
      family: agent,
      ...(!['clear', 'post-response'].includes(sessionSource) ? { nativeSessionId: sessionId } : {}),
      ...(unwrapLinuxClaudeHookShell ? { unwrapShellWrapper: true, maxWrapperHops: 1 } : {})
    },
    { spawnSync, psBin }) : null
  if (processProvenance && processProvenance.status !== 'verified') {
    console.error(`[session-channel-presence] provider_process_unverified: refusing registration from stale or unknown process evidence (${processProvenance.reason || processProvenance.status}). ${PROVIDER_PROCESS_NEXT_STEP}`)
    process.exit(1)
  }
  let hookNativeSessionId = processProvenance?.nativeSessionId || sessionId
  let cachedStart = null
  let cachedWorkspaceId = null
  let cwdContradictsCachedWorkspace = false
  if (existsSync(statePath)) {
    try {
      cachedStart = JSON.parse(readFileSync(statePath, 'utf-8'))
    } catch {
      cachedStart = null
    }
    if (!declaredWatchPid && parsePid(String(cachedStart?.watchPid || ''))) {
      const cachedProcess = probeProviderProcess(cachedStart.watchPid,
        { family: agent, nativeSessionId: cachedStart.providerProcessSessionId || sessionId }, { spawnSync, psBin })
      if (cachedProcess.status !== 'verified' || !cachedProcess.nativeSessionId) {
        console.error(`[session-channel-presence] provider_process_unverified: cached watch PID cannot establish native continuity (${cachedProcess.reason || (cachedProcess.nativeSessionId ? cachedProcess.status : 'no_native_session_id')}). ${PROVIDER_PROCESS_NEXT_STEP}`)
        process.exit(1)
      }
      hookNativeSessionId = cachedProcess.nativeSessionId
    }
    cachedWorkspaceId = typeof cachedStart?.workspaceId === 'string' && cachedStart.workspaceId.trim()
      ? cachedStart.workspaceId.trim()
      : null
    // Task f48fb087: when the resolver child failed, keep the workspace this session already
    // recorded so the identity branch below still runs. Without it the hook rewrote the pane's
    // record with agentId null and the scheduler dropped the agent (no_current_channel_state).
    if (!workspaceId && cachedWorkspaceId && workspaceResolveFailure) {
      workspaceId = cachedWorkspaceId
      workspaceResolutionSource = 'cached-state'
      console.error(`[session-channel-presence] workspace_unresolved: ${workspaceResolveFailure}; keeping cached workspace ${cachedWorkspaceId}`)
    }
    cwdContradictsCachedWorkspace = Boolean(workspaceId && cachedWorkspaceId && workspaceId !== cachedWorkspaceId)
    if (sessionSource === 'post-response' && cwdContradictsCachedWorkspace) {
      const paneLabel = currentTmuxPane || currentWeztermPane || '<unbound-pane>'
      writePostTurnDecision(stateDir, {
        resolution: 'not_observed',
        retryResolution: 'not_observed',
        warmSource: 'none',
        registration: 'refused_no_owner',
        creation: 'unknown',
        sessionMatch: 'unknown',
        processEvidence: processProvenance?.status === 'verified' ? 'verified' : 'unknown',
        sessionId,
        pane: currentTmuxPane
      })
      console.error(`[session-channel-presence] post_response_workspace_mismatch: refusing CWD retarget from ${cachedWorkspaceId} to ${workspaceId} for pane ${paneLabel}`)
      process.exit(1)
    }
    if (!cwdContradictsCachedWorkspace) {
      const decision = decidePresenceMode({
        source: sessionSource,
        cachedState: cachedStart,
        currentTmuxPane,
        // A live agent row is not enough: after a runtime restart the heartbeat
        // daemon is gone while the row still looks healthy, and short-circuiting
        // here was what left agents heartbeat-less until their TTL lapsed
        // (task b4b34f36). A dead or hijacked-by-a-recycled-pid daemon forces a
        // full re-register, which reaps it and spawns a fresh one.
        heartbeatDaemonAlive: (() => {
          const recordedPid = parsePid(String(cachedStart?.heartbeatPid || ''))
          // Only measured when a daemon was actually recorded: states that never
          // spawned one (channel-register failed, non-terminal) keep the previous
          // short-circuit behavior instead of re-registering on every response.
          return recordedPid ? isOwnHeartbeatDaemonPid(recordedPid) : undefined
        })(),
        checkLiveness: (state) => {
          const probe = spawnSync(
            process.execPath,
            [
              distEntry,
              'workspace-my-work',
              '--workspace', state.workspaceId,
              '--agent-id', state.agentId,
              ...(agent === 'codex' && currentTmuxPane && currentTmuxPane === state.tmuxPane
                ? ['--observe-model-pane', currentTmuxPane] : [])
            ],
            { cwd: rootDir, env: process.env, encoding: 'utf-8' }
          )
          if ((probe?.status ?? 1) !== 0) return false
          const parsed = parseMaybeJson((probe.stdout || '').trim())
          return parsed?.ok === true
        }
      })
      let shortCircuitOwnerVerified = sessionSource !== 'post-response'
      if (decision === PRESENCE_DECISION_SHORT_CIRCUIT && sessionSource === 'post-response') {
        const resolvedOwner = resolveWarmStartFromPaneEvidence({
          family: agent,
          workspaceId: cachedStart.workspaceId,
          currentTmuxPane,
          ignoreExplicitWarm: true
        })
        shortCircuitOwnerVerified = Boolean(resolvedOwner?.agentId && resolvedOwner.agentId === cachedStart.agentId)
      }
      if (decision === PRESENCE_DECISION_SHORT_CIRCUIT && shortCircuitOwnerVerified) {
        // The liveness probe observes Codex's current model without re-registration.
        // Refresh the existing owned title too, including after an in-session switch.
        if (agent === 'codex') syncAgentTitle({
          agent, agentId: cachedStart.agentId, workspaceId: cachedStart.workspaceId,
          tmuxPane: currentTmuxPane
        })
        process.exit(0)
      }
    }
  }

  // If we have a workspaceId, perform a full agent-register to anchor the session
  let registeredAgentId = null
  let backendSessionId = null
  let registeredDisplayName = null
  let agentIdResolutionSource = null
  let resolvedDisplayName = null
  let resolvedWarmStartFrom = null
  let cachedWarmStartFrom = null
  let paneResolvedAgentId = null
  let registeredRoles = null
  if (workspaceId) {
    const decisionReceipt = {
      resolution: 'not_observed', retryResolution: 'not_observed', warmSource: 'unknown', registration: 'not_attempted',
      creation: 'unknown', sessionMatch: 'unknown', processEvidence: processProvenance?.status === 'verified' ? 'verified' : 'unknown',
      sessionId, pane: currentTmuxPane
    }
    const saveDecision = () => {
      // Suppress on workspace resolver failure: f48fb087 requires failing closed with prior bytes and mtimes intact
      if (sessionSource === 'post-response' && !workspaceResolveFailure) writePostTurnDecision(stateDir, decisionReceipt)
    }
    resolvedDisplayName = resolveDisplayName(agent, workspaceId)
    const resolvedModel = resolveModel(payload, agent, sessionId)
    cachedWarmStartFrom = resolveCachedWarmStartFrom({
      cachedState: cachedStart,
      workspaceId,
      currentTmuxPane,
      currentWeztermPane,
      cwdContradictsCachedWorkspace
    })
    let paneResolvedAgent = resolveWarmStartFromPaneEvidence({
      family: agent,
      workspaceId,
      currentTmuxPane,
      ignoreExplicitWarm: sessionSource === 'post-response',
      observe: (status) => { decisionReceipt.resolution = status }
    })
    let paneResolvedAgentId = paneResolvedAgent ? paneResolvedAgent.agentId : null
    if (sessionSource === 'post-response') {
      decisionReceipt.warmSource = paneResolvedAgentId ? 'pane' : 'none'
      decisionReceipt.warmTarget = paneResolvedAgentId
    } else {
      // Prefer the live pane->agent binding over this session's cached channel-state:
      // after a pane cycles warm-reclaims (agentId 503->507->509 on one pane), the cached
      // file still pins the OLD id, so cached-first resurrects the ghost on every resume.
      // The DB-backed pane binding is authoritative for who currently owns the pane.
      resolvedWarmStartFrom = resolveExplicitWarmStartFrom() ||
        readNonEmpty(process.env.CODORQ_AGENT_ID) ||
        paneResolvedAgentId ||
        cachedWarmStartFrom ||
        resolveWarmStartFromTerminalState(stateDir, agent, workspaceId, sessionId, {
          tmuxPane: currentTmuxPane,
          weztermPane: currentWeztermPane
        })
      decisionReceipt.warmSource = resolveExplicitWarmStartFrom() ? 'explicit' :
        readNonEmpty(process.env.CODORQ_AGENT_ID) ? 'agent_hint' : paneResolvedAgentId ? 'pane' :
        cachedWarmStartFrom ? 'cache' : resolvedWarmStartFrom ? 'terminal_state' : 'none'
      decisionReceipt.warmTarget = resolvedWarmStartFrom
    }
    try {
      const resolvedRoles = resolveRegistrationRoles({
        workspaceId,
        agentId: paneResolvedAgentId || cachedWarmStartFrom || null
      })
      registeredRoles = resolvedRoles
      const registerArgs = [
        distEntry,
        'agent-register',
        '--workspace',
        workspaceId,
        '--family',
        agent,
        '--roles',
        resolvedRoles,
        '--session',
        sessionId
      ]
      if (readNonEmpty(process.env.CODORQ_AGENT_ROLES) || readNonEmpty(process.env.CODORQ_AGENT_ROLE)) {
        registerArgs.push('--replace-roles')
      }
      if (resolvedModel.model) {
        registerArgs.push('--model', resolvedModel.model)
      } else {
        console.error(`[session-channel-presence] no model resolved for ${agent}; continuing without --model`)
      }
      if (resolvedDisplayName) {
        registerArgs.push('--display-name', resolvedDisplayName)
      }
      if (resolvedWarmStartFrom) {
        registerArgs.push('--warm-start-from', resolvedWarmStartFrom)
      }
      // A /clear rotates the session id without changing process or pane, so registration must be
      // told that this is the same occupant rather than a new one competing for a live pane.
      if (sessionSource === 'clear') {
        registerArgs.push('--session-source', 'clear')
      }
      // A resume follows the old process's SessionEnd, which already released the identity; the
      // source lets registration recognise its own clean exit and restore it (task ee65963c).
      if (sessionSource === 'resume') {
        registerArgs.push('--session-source', 'resume')
      }
      const registerMetadata = readNonEmpty(process.env.CODORQ_AGENT_REGISTER_METADATA)
      let parsedMetadata
      try { parsedMetadata = registerMetadata ? JSON.parse(registerMetadata) : {} } catch { /* Preserve CLI validation of malformed metadata. */ }
      if ((resolvedModel.effortLevel || resolvedModel.model) && parsedMetadata && typeof parsedMetadata === 'object' && !Array.isArray(parsedMetadata)) {
        registerArgs.push('--metadata', JSON.stringify({
          ...parsedMetadata,
          ...(resolvedModel.effortLevel ? { effortLevel: resolvedModel.effortLevel } : {}),
          ...(resolvedModel.model ? { modelSource: resolvedModel.source } : {})
        }))
      } else if (registerMetadata) {
        registerArgs.push('--metadata', registerMetadata)
      }
      const tmuxSessionName = resolveTmuxSessionName(currentTmuxPane)
      const tmuxWindowIndex = resolveTmuxWindowIndex(currentTmuxPane)
      if (currentTmuxPane) {
        registerArgs.push('--primary-pane-id', currentTmuxPane)
      }
      if (tmuxSessionName) {
        registerArgs.push('--tmux-session', tmuxSessionName)
      }
      if (tmuxWindowIndex !== null) {
        registerArgs.push('--tmux-window-index', String(tmuxWindowIndex))
      }
      if (sessionSource === 'post-response') {
        const foreignToCached = Boolean(cachedStart?.agentId && paneResolvedAgentId && paneResolvedAgentId !== cachedStart.agentId)
        if (paneResolvedAgentId && !foreignToCached) {
          // Skip registration for turn-complete notify ONLY when live same-pane ownership
          // is confirmed; turn-end never creates, reclaims, or retargets an identity.
          registeredAgentId = paneResolvedAgentId
          decisionReceipt.registration = 'skipped_owner_returned'
          agentIdResolutionSource = 'pane-agent-resolve'
          if (paneResolvedAgent?.sessionId) {
            sessionId = paneResolvedAgent.sessionId
            const newKey = sanitize(`${agent}-${sessionId}`)
            statePath = join(stateDir, `${newKey}.json`)
          }
        } else {
          decisionReceipt.registration = 'refused_no_owner'
          const paneLabel = currentTmuxPane || currentWeztermPane || '<unbound-pane>'
          const reason = foreignToCached ? 'owner_mismatch' : decisionReceipt.resolution
          console.error(`[session-channel-presence] post_response_no_owner: refusing turn-end registration for pane ${paneLabel} in workspace ${workspaceId} (resolution=${reason}); preserving existing state`)
          saveDecision()
          process.exit(1)
        }
      } else {
        decisionReceipt.registration = 'attempted_unknown'
        const registerTimeoutMs = Number(process.env.CODORQ_HOOK_REGISTER_TIMEOUT_MS) || 15_000
        const registerLockPath = join(tmpdir(), 'codorq-register-locks', `${key || sanitize(`${agent}-${sessionId}`)}.register.lock`)
        const registerResult = await runBoundedAgentRegister({
          execPath: process.execPath,
          args: registerArgs,
          cwd: rootDir,
          env: process.env,
          lockPath: registerLockPath,
          sessionId,
          timeoutMs: registerTimeoutMs
        })
        if (registerResult.skippedInFlight) {
          decisionReceipt.registration = 'skipped_in_flight'
          console.error(`[session-channel-presence] agent-register already running for session ${sessionId} (pid=${registerResult.inFlightPid}); skipping duplicate spawn`)
        } else if ((registerResult?.status ?? 1) === 0) {
          decisionReceipt.registration = 'attempted_exit_zero'
          const parsed = parseMaybeJson((registerResult.stdout || '').trim())
          const candidate = parsed?.agent?.id
          if (typeof candidate === 'string' && candidate.trim()) {
            registeredAgentId = candidate.trim()
            decisionReceipt.returnedAgent = registeredAgentId
            backendSessionId = readNonEmpty(parsed?.agent?.sessionId) || sessionId
            agentIdResolutionSource = 'agent-register'
          }
          const displayNameCandidate = parsed?.agent?.displayName || parsed?.displayName
          if (typeof displayNameCandidate === 'string' && displayNameCandidate.trim()) {
            registeredDisplayName = displayNameCandidate.trim()
          }
        } else {
          decisionReceipt.registration = 'attempted_failure'
          console.error(
            `[session-channel-presence] agent-register exited ${registerResult?.status ?? 'unknown'}: ` +
              String(registerResult?.stderr || '').trim()
          )
          // Two different failures look identical at this line, and the pre-attempt lookup tells
          // them apart. If nothing was resolvable BEFORE the attempt but something is now, the
          // pane's own in-session agent_register succeeded microseconds ago and this redundant CLI
          // attempt collided with the binding it had just created — a live identity exists and
          // painting the pane `unbound` is wrong (task b4988584). If an identity was already
          // resolvable before the attempt and registration still failed, the failure is real, and
          // failing closed is what preserves the prior state instead of overwriting it with a
          // half-bound identity (task f739c797).
          const recheck = paneResolvedAgentId
            ? undefined
            : resolveWarmStartFromPaneEvidence({ family: agent, workspaceId, currentTmuxPane,
              observe: (status) => { decisionReceipt.retryResolution = status } })
          if (recheck?.agentId) {
            paneResolvedAgent = recheck
            paneResolvedAgentId = recheck.agentId
          } else {
            const errorMsg = String(registerResult?.stderr || registerResult?.stdout || '').trim() || `agent-register exited with status ${registerResult?.status}`
            const diagAgent = resolvedWarmStartFrom || '<new-identity>'
            const paneLabel = currentTmuxPane || currentWeztermPane || '<unbound-pane>'
            console.error(`[session-channel-presence] ERROR: Refusing to bind pane ${paneLabel} (agent: ${diagAgent}) to workspace ${workspaceId}: ${errorMsg}`)
            saveDecision()
            process.exit(registerResult?.status ?? 1)
          }
        }
      }
    } catch (err) {
      console.error(`[session-channel-presence] registration resolution threw: ${err?.message || err}`)
    }
    saveDecision()
    if (!registeredAgentId && paneResolvedAgentId) {
      registeredAgentId = paneResolvedAgentId
      backendSessionId = paneResolvedAgent?.sessionId || sessionId
      agentIdResolutionSource = 'pane-agent-resolve'
    } else if (!registeredAgentId && cachedWarmStartFrom) {
      registeredAgentId = cachedWarmStartFrom
      backendSessionId = cachedStart?.backendSessionId || sessionId
      agentIdResolutionSource = 'cached-state'
    }

  } else if (sessionSource === 'post-response') {
    const paneLabel = currentTmuxPane || currentWeztermPane || '<unbound-pane>'
    if (workspaceResolveFailure) {
      console.error(`[session-channel-presence] workspace_unresolved: ${workspaceResolveFailure}; no presence claim written for pane ${paneLabel}`)
      process.exit(1)
    }
    console.error(`[session-channel-presence] post_response_no_owner: refusing turn-end presence without resolved workspace for pane ${paneLabel}; preserving existing state`)
    process.exit(1)
  }

  // Task f48fb087: a cached identity is historical evidence, not fresh ownership proof. If the
  // workspace resolver failed, missing-id or thrown registration can leave only that fallback.
  // Stop before channel/daemon renewal, state writes, retirement or pruning unless registration
  // or live pane resolution actually established an identity. Keep prior bytes and mtimes intact.
  if (workspaceResolveFailure && (!registeredAgentId || agentIdResolutionSource === 'cached-state')) {
    console.error(`[session-channel-presence] workspace_unresolved: ${workspaceResolveFailure}; no presence claim written for pane ${currentTmuxPane || currentWeztermPane || '<unbound-pane>'}`)
    process.exit(1)
  }

  const result = spawnSync(
    process.execPath,
    withOptionalSocket([
      distEntry,
      'channel-register',
      '--agent',
      agent,
      '--topic',
      topic,
      '--session',
      sessionId
    ], socket),
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8'
    }
  )
  const channelRegistered = (result.status ?? 1) === 0
  const parsed = channelRegistered ? parseMaybeJson((result.stdout || '').trim()) : null
  const registrationId = parsed?.registration?.registrationId || `offline-${key}`
  const resolvedSocket = typeof parsed?.socket === 'string' && parsed.socket
    ? parsed.socket
    : socket
  const heartbeatIntervalMs = Number(parsed?.registration?.heartbeatIntervalMs)

  let watchPid = processProvenance?.resolvedPid || parsePid(
    String(
      watchPidFlag
      || pickValue(payload, ['pid', 'processId', 'process_id'])
      || ''
    )
  )

  if (!watchPid && statePath && existsSync(statePath)) {
    try {
      const existingState = JSON.parse(readFileSync(statePath, 'utf-8'))
      if (existingState.watchPid) {
        watchPid = existingState.watchPid
      }
    } catch {
      // ignore
    }
  }

  let heartbeatPid = null
  let inboxPollerPid = null
  const heartbeatIntervalRaw = Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs >= 100
    ? heartbeatIntervalMs
    : Number(process.env.CODORQ_CHANNEL_HEARTBEAT_INTERVAL_MS || '30000')
  const heartbeatInterval = Number.isFinite(heartbeatIntervalRaw) && heartbeatIntervalRaw >= 100
    ? Math.floor(heartbeatIntervalRaw)
    : 30_000
  // The freshness window for liveness evidence is derived from the beat this session actually
  // configured, so a fast test interval does not get a 90s window's worth of benefit of the doubt.
  resolvedHeartbeatIntervalMs = heartbeatInterval

  // One state file, one daemon pair. Every registration used to spawn a new
  // daemon while the previous one kept running under the superseded registration
  // and agent id -- stacking duplicates (several per pane) and,
  // after an identity rotation, leaving the pane's only daemon refreshing an id
  // the roster never shows while the current identity got no heartbeats at all
  // (agent 560 on pane %426, task b4b34f36). Reap the recorded pair first; the
  // command check keeps a recycled pid belonging to an innocent process safe.
  for (const priorPid of [parsePid(String(cachedStart?.heartbeatPid || '')), parsePid(String(cachedStart?.inboxPollerPid || ''))]) {
    if (priorPid && isOwnPresenceChildPid(priorPid)) {
      try {
        process.kill(priorPid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
  }

  // No watch-pid, no daemon: a daemon that watches nothing can never reap itself
  // (finding 1b544e26). Every interactive pane gets a real watch-pid from its Stop
  // hook ($PPID) on the next response, so nothing durable is lost by waiting.
  if (channelRegistered && watchPid) {
    const child = spawn(
      process.execPath,
      withOptionalSocket([
        heartbeatScript,
        '--registration-id',
        registrationId,
        '--session-id',
        backendSessionId || sessionId,
        ...(registeredAgentId ? ['--agent-id', registeredAgentId] : []),
        '--expected-session', backendSessionId || sessionId,
        '--native-session-id', hookNativeSessionId,
        '--agent-family',
        agent,
        '--topic',
        topic,
        '--interval-ms',
        String(heartbeatInterval),
        '--watch-pid',
        String(watchPid),
        '--liveness-path',
        String(daemonLivenessPathFor('heartbeat'))
      ], resolvedSocket),
      {
        cwd: rootDir,
        env: process.env,
        detached: true,
        stdio: 'ignore'
      }
    )
    child.unref()
    heartbeatPid = child.pid || null
  }

  const inboxEnabled = process.env.CODORQ_CHANNEL_INBOX_ENABLED !== '0'
  if (channelRegistered && inboxEnabled && existsSync(inboxPollerScript) && (sessionSource !== 'post-response' || watchPid)) {
    const inboxIntervalRaw = Number(process.env.CODORQ_CHANNEL_INBOX_POLL_INTERVAL_MS || '15000')
    const inboxInterval = Number.isFinite(inboxIntervalRaw) && inboxIntervalRaw >= 500
      ? Math.floor(inboxIntervalRaw)
      : 15_000
    const inboxDir = process.env.CODORQ_CHANNEL_INBOX_DIR
      || join(homedir(), '.codorq', 'channel-inbox')
    const historyDir = process.env.CODORQ_CHANNEL_HISTORY_DIR
      || join(homedir(), '.codorq', 'channel-events')
    const inboxTopics = process.env.CODORQ_CHANNEL_INBOX_TOPICS || ''
    // Agent-scoped so a lead-addressed or agent-addressed post cannot be read by a sibling
    // pane of the same family; without the agent id in the file name the inbox is family-shared.
    const inboxKey = registeredAgentId
      ? `${sanitize(agent)}-${sanitize(registeredAgentId)}`
      : sanitize(agent)

    const pollerArgs = [
      inboxPollerScript,
      '--agent',
      agent,
      '--watch-pid',
      String(watchPid || 0),
      '--interval-ms',
      String(inboxInterval),
      '--history-dir',
      historyDir,
      '--out-path',
      join(inboxDir, `${inboxKey}.jsonl`),
      '--cursor-path',
      join(stateDir, `${inboxKey}.inbox-cursor.json`),
      '--liveness-path',
      String(daemonLivenessPathFor('inbox-poller'))
    ]
    if (registeredAgentId) {
      pollerArgs.push('--agent-id', registeredAgentId)
    }
    if (registeredRoles) {
      pollerArgs.push('--roles', registeredRoles)
    }
    if (inboxTopics.trim()) {
      pollerArgs.push('--topics', inboxTopics.trim())
    } else if (workspaceId) {
      pollerArgs.push('--workspace', workspaceId)
    }

    const poller = spawn(process.execPath, pollerArgs, {
      cwd: rootDir,
      env: process.env,
      detached: true,
      stdio: 'ignore'
    })
    poller.unref()
    inboxPollerPid = poller.pid || null
  }

  writeFileSync(
    statePath,
    JSON.stringify({
      registrationId,
      topic,
      socket: resolvedSocket,
      agent,
      agentId: registeredAgentId,
      agentIdResolutionSource,
      backendSessionId: backendSessionId || sessionId,
      sessionId,
      tmuxPane: currentTmuxPane,
      weztermPane: currentWeztermPane,
      watchPid,
      providerProcessSessionId: hookNativeSessionId,
      heartbeatPid,
      heartbeatInterval,
      inboxPollerPid,
      channelRegistered,
      channelRegisterError: channelRegistered ? null : String(result.stderr || '').trim() || `channel-register exited ${result.status ?? 'unknown'}`,
      workspaceId: workspaceId || null,
      workspaceResolutionSource,
      projectPath: effectiveProjectPath || null
    }, null, 2)
  )
  // One pane, one identity. Before pruning stale same-pane files, actively RETIRE the
  // prior occupant they represent: kill its leaked heartbeat/poller and unregister the
  // rotated-away agent id. Deleting the file alone leaves that heartbeat beating (its
  // watch-pid is the same live agent process, so its dead-man switch never fires) which
  // keeps the ghost identity fresh and blocks the current agent (duplicate_identity /
  // no_current_occupant_confirmation). Retiring at rebind time is what stops the ghost.
  retireRotatedPaneOccupants(stateDir, statePath, currentTmuxPane, currentWeztermPane, registeredAgentId, workspaceId)
  // A physical tmux pane hosts at most one live agent, and one logical agent owns at
  // most one live pane. After (re)binding this pane to the current session, drop any
  // OTHER channel-state file that still claims the same pane (a stale prior occupant
  // from a restart/rotation) AND any file carrying this same agentId on a different
  // pane (this agent's own stale claim on a pane it has left), so identity inference
  // never projects a previous occupant's id onto this pane or treats this identity as
  // duplicated across panes.
  pruneStalePaneClaims(stateDir, statePath, currentTmuxPane, registeredAgentId, isProcessAlive, currentWeztermPane)
  // Durable unbound/duplicate diagnostic from the presence reconciliation path so the
  // reason survives terminal scrollback (a passive title is not enough).
  reconcileBindingDiagnostics(stateDir, { at: new Date().toISOString() })
  if (registeredAgentId) {
    syncAgentTitle({
      agent,
      agentId: registeredAgentId,
      workspaceId,
      displayName: registeredDisplayName || resolvedDisplayName,
      tmuxPane: currentTmuxPane,
      tmuxSessionName: resolveTmuxSessionName(currentTmuxPane),
      tmuxWindowIndex: resolveTmuxWindowIndex(currentTmuxPane)
    })
  }
  // An unresolved registration cannot authorize overwriting a physical pane owner.
  process.exit(0)
}

if (!statePath || !existsSync(statePath)) {
  // An explicit old-session end must never fall through to a successor's current pane state.
  if (sessionId) process.exit(0)
  // Session id missing or its state file gone: retire the state whose cached pane
  // matches the pane this hook runs in. Exact pane + family match keeps this from
  // touching unrelated live agents.
  statePath = resolveEndStateByPane(stateDir, agent, {
    tmuxPane: currentTmuxPane,
    weztermPane: currentWeztermPane
  })
  if (!statePath) process.exit(0)
}
let cached
try {
  cached = JSON.parse(readFileSync(statePath, 'utf-8'))
} catch {
  rmSync(statePath, { force: true })
  process.exit(0)
}
const registrationId = typeof cached?.registrationId === 'string'
  ? cached.registrationId
  : null
if (!registrationId) {
  rmSync(statePath, { force: true })
  process.exit(0)
}

const cachedSessionId = cached?.sessionId
const cachedWorkspaceId = typeof cached?.workspaceId === 'string' && cached.workspaceId.trim()
  ? cached.workspaceId.trim()
  : null
const cachedAgent = typeof cached?.agent === 'string' && cached.agent.trim()
  ? cached.agent.trim()
  : agent
// Prefer unregistering by the cached backend agent id: the DB session id can
// diverge from the hook's session id (MCP re-register, expiry reclaim), in which
// case --session matches zero rows or, worse, a successor identity.
const cachedAgentId = typeof cached?.agentId === 'string' && cached.agentId.trim()
  ? cached.agentId.trim()
  : null

// SessionEnd is split deliberately: this first bounded call expires the agent and releases its
// terminal binding before lifecycle capture can consume seconds of the hook budget. The state file
// stays in place so capture can still resolve the departing identity, and end mode below uses the
// durable marker to avoid unregistering it twice.
if (mode === 'closing') {
  const result = unregisterCachedAgent({ cachedAgentId, cachedSessionId, expectedSessionId: cached?.backendSessionId || cachedSessionId, deadlineEpochMs, capMs: 2000 })
  const succeeded = cleanupStepSucceeded(result)
  try {
    writeFileSync(statePath, JSON.stringify({
      ...cached,
      sessionEndClosing: {
        agentUnregistered: succeeded,
        attemptedAt: new Date().toISOString(),
        reason: succeeded ? 'exit' : cleanupFailureReason(result)
      }
    }, null, 2))
  } catch (error) {
    writeCaptureLog({
      ok: false,
      trigger: 'session_end',
      agent: cachedAgent,
      agentId: cachedAgentId || registrationId,
      workspaceId: cachedWorkspaceId,
      sessionId: cachedSessionId,
      reason: 'session_end_closing_marker_failed',
      error: String(error instanceof Error ? error.message : error)
    })
    process.exit(0)
  }
  if (!succeeded) {
    writeCaptureLog({
      ok: false,
      trigger: 'session_end',
      agent: cachedAgent,
      agentId: cachedAgentId || registrationId,
      workspaceId: cachedWorkspaceId,
      sessionId: cachedSessionId,
      reason: 'session_end_closing_unregister_failed',
      error: cleanupFailureReason(result)
    })
  }
  process.exit(0)
}

// Capture is skipped outright when the budget is gone: it is the most expensive step on the end
// path and the least urgent, since the checkpoint it writes is a convenience while an unreleased
// registration is state other agents can see.
const captureBudgetMs = childTimeoutMs(deadlineEpochMs)
if (cachedWorkspaceId && process.env.CODORQ_SKIP_SESSION_END_CAPTURE !== '1' && captureBudgetMs > 0) {
  const captureResult = spawnSync(
    process.execPath,
    [
      distEntry,
      'lifecycle-capture',
      '--trigger', 'session_end',
      '--workspace', cachedWorkspaceId,
      '--family', cachedAgent,
      '--auto-digest',
      ...(registrationId ? ['--agent-id', registrationId] : []),
      ...(cachedSessionId ? ['--session', cachedSessionId] : [])
    ],
    {
      cwd: rootDir,
      env: process.env,
      encoding: 'utf-8',
      timeout: Math.min(lifecycleCaptureTimeoutMs, captureBudgetMs),
      killSignal: 'SIGKILL'
    }
  )
  const parsed = parseMaybeJson(captureResult.stdout || '')
  writeCaptureLog({
    ok: !captureResult.error && (captureResult.status ?? 0) === 0 && parsed?.ok === true,
    trigger: 'session_end',
    agent: cachedAgent,
    agentId: registrationId,
    workspaceId: cachedWorkspaceId,
    sessionId: cachedSessionId,
    exitCode: captureResult.status ?? null,
    stderr: captureResult.stderr || '',
    candidateId: parsed?.candidateId || null,
    reason: captureResult.error ? 'capture_exception' : undefined,
    error: captureResult.error ? String(captureResult.error.message || captureResult.error) : undefined
  })
}

const heartbeatPid = parsePid(String(cached?.heartbeatPid || ''))
if (heartbeatPid) {
  try {
    process.kill(heartbeatPid, 'SIGTERM')
  } catch {
    // no-op
  }
}

const inboxPollerPid = parsePid(String(cached?.inboxPollerPid || ''))
if (inboxPollerPid) {
  try {
    process.kill(inboxPollerPid, 'SIGTERM')
  } catch {
    // no-op
  }
}

// Cleanup runs while the terminal is closing, so every child is bounded by what is left of the
// shared deadline. These children were unbounded, and a slow or unreachable runtime here is what took
// the hook past its budget and produced `Hook cancelled` (task 8231cc5b). A skipped or timed-out
// unregister is not lost work: the agent and channel registrations both expire on TTL, and the
// reconciler picks them up. Losing that is strictly better than holding the operator's terminal.
const deferred = []

if (cached?.sessionEndClosing?.agentUnregistered !== true) {
  const result = unregisterCachedAgent({ cachedAgentId, cachedSessionId, expectedSessionId: cached?.backendSessionId || cachedSessionId, deadlineEpochMs })
  if (!cleanupStepSucceeded(result)) {
    deferred.push({
      step: 'agent-unregister',
      by: cachedAgentId ? 'id' : 'session',
      id: cachedAgentId || cachedSessionId,
      reason: cleanupFailureReason(result)
    })
  }
}

const channelResult = runBounded(
  process.execPath,
  withOptionalSocket([
    distEntry,
    'channel-unregister',
    '--id',
    registrationId
  ], (typeof cached?.socket === 'string' && cached.socket) ? cached.socket : socket),
  { cwd: rootDir, env: process.env },
  deadlineEpochMs
)
if (!cleanupStepSucceeded(channelResult)) {
  deferred.push({ step: 'channel-unregister', id: registrationId, reason: cleanupFailureReason(channelResult) })
}

// Deferred cleanup is logged rather than swallowed: an operator debugging a stale roster entry
// needs to see that the hook ran out of budget, not guess it.
if (deferred.length > 0) {
  writeCaptureLog({
    ok: false,
    trigger: 'session_end',
    agent: cachedAgent,
    agentId: registrationId,
    workspaceId: cachedWorkspaceId,
    sessionId: cachedSessionId,
    reason: 'cleanup_deferred_to_ttl',
    error: JSON.stringify(deferred)
  })
}

if (deferred.length === 0) rmSync(statePath, { force: true })
else {
  writeFileSync(statePath, JSON.stringify({ ...cached, sessionEndClosing: { ...cached?.sessionEndClosing, cleanupDeferred: deferred, attemptedAt: new Date().toISOString() } }, null, 2))
}
process.exit(0)

function unregisterCachedAgent({ cachedAgentId, cachedSessionId, expectedSessionId, deadlineEpochMs, capMs }) {
  if (!cachedAgentId && !cachedSessionId) {
    return { skipped: true, timedOut: false, status: null, stdout: '', stderr: '', reason: 'identity_missing' }
  }
  const result = runBounded(
    process.execPath,
    cachedAgentId
      ? [distEntry, 'agent-unregister', '--id', cachedAgentId, '--reason', 'exit', ...(expectedSessionId ? ['--expected-session', expectedSessionId] : [])]
      : [distEntry, 'agent-unregister', '--session', cachedSessionId, '--reason', 'exit'],
    { cwd: rootDir, env: process.env, capMs },
    deadlineEpochMs
  )
  return { ...result, acknowledged: parseMaybeJson(result.stdout)?.ok === true }
}

function cleanupStepSucceeded(result) {
  return !result.skipped && !result.timedOut && !result.error && result.status === 0 && result.acknowledged !== false && parseMaybeJson(result.stdout)?.ok !== false
}

function cleanupFailureReason(result) {
  if (result.acknowledged === false && result.status === 0) return 'unregister_not_acknowledged'
  if (result.reason) return result.reason
  if (result.skipped) return 'budget_exhausted'
  if (result.timedOut) return 'timed_out'
  if (result.error) return 'spawn_failed'
  return `exit_${result.status ?? 'unknown'}`
}

function sanitize(input) {
  return input.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function readFlag(argv, flag) {
  const idx = argv.indexOf(flag)
  if (idx < 0) return null
  return argv[idx + 1] || null
}

function parsePid(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 1) return null
  return Math.floor(value)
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

// The probe retry runs inside a synchronous decision, so the wait has to be synchronous too.
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // no shared memory available; retry immediately rather than not at all
  }
}

// Retire prior occupants of the pane this session just (re)bound: for every OTHER
// channel-state file claiming the same terminal endpoint, stop its background
// heartbeat/inbox-poller processes and unregister its backend identity when it differs
// from the current one. This is what actually kills a rotated-away ghost — its heartbeat
// is pinned to the old id and watches the same live agent process, so it never self-exits
// and keeps the old identity fresh enough to block dispatch. The files are removed right
// after by pruneStalePaneClaims. Best-effort; never throws.
function retireRotatedPaneOccupants(dir, currentStatePath, currentTmuxPane, currentWeztermPane, currentAgentId, workspaceId) {
  const currentEndpoint = paneEndpoint(currentTmuxPane, currentWeztermPane)
  if (!currentEndpoint) return
  let names
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return
  }
  for (const name of names) {
    const path = join(dir, name)
    if (path === currentStatePath) continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf-8'))
    } catch {
      continue
    }
    if (paneEndpoint(parsed?.tmuxPane, parsed?.weztermPane) !== currentEndpoint) continue
    const staleAgentId = typeof parsed?.agentId === 'string' && parsed.agentId.trim()
      ? parsed.agentId.trim()
      : null
    if (staleAgentId && staleAgentId !== currentAgentId) {
      // A reused pane number can leave this cache file behind while the old
      // agent is live elsewhere. The runtime checks ownership and retires in
      // one operation so a rebind cannot land between the check and the write.
      const cachedSessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim() : ''
      const cachedWorkspaceId = typeof parsed?.workspaceId === 'string' ? parsed.workspaceId.trim() : ''
      if (!workspaceId || cachedWorkspaceId !== workspaceId || !cachedSessionId) continue
      const retireArgs = [distEntry, 'pane-rotation-retire', '--workspace', workspaceId,
        '--agent-id', staleAgentId, '--cached-session', cachedSessionId]
      if (currentTmuxPane) retireArgs.push('--tmux-pane', currentTmuxPane)
      else if (currentWeztermPane) retireArgs.push('--wezterm-pane', currentWeztermPane)
      const retired = spawnSync(process.execPath, retireArgs,
        { cwd: rootDir, env: process.env, encoding: 'utf-8' })
      if (retired.status !== 0 || parseMaybeJson(retired.stdout)?.retired !== true) continue
      killPidIfSet(parsed?.heartbeatPid)
      killPidIfSet(parsed?.inboxPollerPid)
    }
  }
}

function paneEndpoint(tmuxPane, weztermPane) {
  const tmux = typeof tmuxPane === 'string' && tmuxPane.trim() ? tmuxPane.trim() : null
  if (tmux) return `tmux:${tmux}`
  const wezterm = typeof weztermPane === 'string' && weztermPane.trim() ? weztermPane.trim() : null
  return wezterm ? `wezterm:${wezterm}` : null
}

function killPidIfSet(rawPid) {
  const pid = parsePid(String(rawPid || ''))
  if (!pid || !isOwnPresenceChildPid(pid)) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // already gone or not our process; best-effort retirement
  }
}

function isOwnPresenceChildPid(pid) {
  return isOwnPresenceChildPidOf(pid, ownershipDeps)
}

function isOwnHeartbeatDaemonPid(pid) {
  return isOwnHeartbeatDaemonPidOf(pid, ownershipDeps)
}

function parseMaybeJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function pickValue(input, keys) {
  if (!input || typeof input !== 'object') return null
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) {
      return value
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value)
    }
  }
  return null
}

function resolveWorkspaceFromProjectPath(projectPath) {
  const unresolved = { workspaceId: null, ambiguousWorkspaceIds: null }
  if (!projectPath || !projectPath.trim()) return unresolved
  try {
    // Bounded on the end path: this is the first CLI call the hook makes, so an unreachable runtime
    // used to hang here before any of the later cleanup even started - and a synchronous spawn
    // blocks the event loop, so the watchdog cannot rescue it (task 8231cc5b). An unresolved
    // workspace is a normal outcome for this helper; returning null is what the caller already
    // expects, and end mode then treats it as a graceful no-op.
    const resolveResult = mode === 'end'
      ? runBounded(process.execPath, [distEntry, 'workspace-resolve', '--project', projectPath.trim()], {
          cwd: rootDir,
          env: process.env
        }, deadlineEpochMs)
      : spawnSync(process.execPath, [distEntry, 'workspace-resolve', '--project', projectPath.trim()], {
          cwd: rootDir,
          env: process.env,
          encoding: 'utf-8'
        })
    if (resolveResult.status !== 0) {
      workspaceResolveFailure = Number.isInteger(resolveResult.status) ? `workspace_resolve_exit_${resolveResult.status}` : 'workspace_resolve_exit_unknown'
      return unresolved
    }
    const parsed = parseMaybeJson(resolveResult.stdout)
    const ambiguous = Array.isArray(parsed?.ambiguousWorkspaceIds) && parsed.ambiguousWorkspaceIds.length > 1
      ? parsed.ambiguousWorkspaceIds.map(String) : null
    const workspaceId = parsed?.ok && parsed.workspace?.id
      ? parsed.workspace.id
      : null
    return {
      workspaceId: typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null,
      ambiguousWorkspaceIds: ambiguous
    }
  } catch {
    workspaceResolveFailure = 'workspace_resolve_spawn_error'
    return unresolved
  }
}

function resolveDisplayName(family, workspaceId) {
  const envHint = typeof process.env.CODORQ_AGENT_DISPLAY_NAME === 'string'
    ? process.env.CODORQ_AGENT_DISPLAY_NAME.trim()
    : ''
  if (envHint) return envHint
  return null
}

function resolveRegistrationRoles({ workspaceId, agentId }) {
  const envRoles = readNonEmpty(process.env.CODORQ_AGENT_ROLES)
  if (envRoles) return envRoles
  const envRole = readNonEmpty(process.env.CODORQ_AGENT_ROLE)
  if (envRole) return envRole
  const existingRoles = resolveExistingAgentRoles({ workspaceId, agentId })
  return existingRoles || 'dev'
}

function resolveExistingAgentRoles({ workspaceId, agentId }) {
  if (!workspaceId || !agentId) return null
  try {
    const result = spawnSync(
      process.execPath,
      [
        distEntry,
        'workspace-my-work',
        '--workspace',
        workspaceId,
        '--agent-id',
        agentId
      ],
      {
        cwd: rootDir,
        env: process.env,
        encoding: 'utf-8'
      }
    )
    if ((result?.status ?? 1) !== 0) return null
    const parsed = parseMaybeJson((result.stdout || '').trim())
    const roles = Array.isArray(parsed?.roles)
      ? parsed.roles
          .map((role) => typeof role === 'string' ? role.trim() : '')
          .filter(Boolean)
      : []
    return roles.length > 0 ? roles.join(',') : null
  } catch {
    return null
  }
}

function resolveModel(payload, family, sessionId) {
  const payloadModel = pickValue(payload, [
    'model',
    'agentModel',
    'agent_model',
    'selectedModel',
    'selected_model'
  ])
  // An Antigravity label with a recognized effort also records that effort separately. The label
  // itself is kept, so an operator row for that exact label still applies; capability lookup and
  // routing fall back to the canonical model row when there is none.
  const reported = (model, source) => {
    if (family !== 'antigravity') return { model, source }
    const { effortLevel } = resolveAntigravityProfile(model)
    return { model, ...(effortLevel ? { effortLevel } : {}), source }
  }
  if (family !== 'codex' && payloadModel) return reported(payloadModel.trim(), 'payload')
  const familyKey = typeof family === 'string' && family.trim()
    ? `CODORQ_${family.trim().replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase()}_AGENT_MODEL`
    : null
  const familyModel = familyKey && typeof process.env[familyKey] === 'string'
    ? process.env[familyKey].trim()
    : ''
  if (family !== 'codex' && familyModel) return reported(familyModel, familyKey)
  const envModel = typeof process.env.CODORQ_AGENT_MODEL === 'string' && process.env.CODORQ_AGENT_MODEL.trim()
    ? process.env.CODORQ_AGENT_MODEL.trim()
    : (typeof process.env.ASSISTANT_AGENT_MODEL === 'string' && process.env.ASSISTANT_AGENT_MODEL.trim()
        ? process.env.ASSISTANT_AGENT_MODEL.trim()
        : '')
  if (family === 'codex') {
    const profile = resolveCodexProfile({ sessionId, payloadModel, payloadEffort: pickValue(payload, ['effortLevel', 'effort', 'reasoning_effort']), envModel: familyModel || envModel })
    return { ...profile, source: profile.model ? 'codex-provenance' : 'missing' }
  }
  return envModel ? reported(envModel, 'env') : { model: null, source: 'missing' }
}

function resolveExplicitWarmStartFrom() {
  return readNonEmpty(process.env.CODORQ_AGENT_WARM_START_FROM)
}

function readNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function resolveTmuxSessionName(paneId) {
  const envValue = typeof process.env.CODORQ_TMUX_SESSION_NAME === 'string' && process.env.CODORQ_TMUX_SESSION_NAME.trim()
    ? process.env.CODORQ_TMUX_SESSION_NAME.trim()
    : (typeof process.env.TMUX_SESSION_NAME === 'string' && process.env.TMUX_SESSION_NAME.trim() ? process.env.TMUX_SESSION_NAME.trim() : '')
  if (envValue) return envValue
  const probed = probeTmuxPane(paneId)
  return probed.sessionName
}

function resolveTmuxWindowIndex(paneId) {
  const envValue = parseNonNegativeInteger(process.env.CODORQ_TMUX_WINDOW_INDEX) ?? parseNonNegativeInteger(process.env.TMUX_WINDOW_INDEX)
  if (envValue !== null) return envValue
  const probed = probeTmuxPane(paneId)
  return probed.windowIndex
}

function probeTmuxPane(paneId) {
  if (!paneId || !process.env.TMUX) return { sessionName: null, windowIndex: null }
  try {
    const result = spawnSync(tmuxBin, ['display-message', '-p', '-t', paneId, '#S\t#I'], { encoding: 'utf-8' })
    if ((result?.status ?? 1) !== 0) return { sessionName: null, windowIndex: null }
    const [sessionNameRaw, windowIndexRaw] = String(result.stdout || '').trim().split('\t')
    return {
      sessionName: sessionNameRaw && sessionNameRaw.trim() ? sessionNameRaw.trim() : null,
      windowIndex: parseNonNegativeInteger(windowIndexRaw)
    }
  } catch {
    return { sessionName: null, windowIndex: null }
  }
}

function parseNonNegativeInteger(value) {
  if (typeof value !== 'string' || !value.trim() || !/^\d+$/.test(value.trim())) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function resolveCachedWarmStartFrom({ cachedState, workspaceId, currentTmuxPane, currentWeztermPane, cwdContradictsCachedWorkspace }) {
  if (cwdContradictsCachedWorkspace) return null
  if (!cachedState || typeof cachedState !== 'object') return null
  if (cachedState.workspaceId !== workspaceId) return null
  const agentId = typeof cachedState.agentId === 'string' && cachedState.agentId.trim()
    ? cachedState.agentId.trim()
    : null
  if (!agentId) return null
  // A cached id is a claim about a pane. Without live pane evidence it is only a memory of who ran
  // here once, and replaying it from a pane-less Codex notify revived the retired 346 onto the
  // lead's session on every turn (task 9ae1a432). The server's session-id reclaim names the real
  // owner instead.
  if (!readNonEmpty(currentTmuxPane) && !readNonEmpty(currentWeztermPane)) return null
  const cachedTmuxPane = typeof cachedState.tmuxPane === 'string' && cachedState.tmuxPane.trim()
    ? cachedState.tmuxPane.trim()
    : null
  const liveTmuxPane = typeof currentTmuxPane === 'string' && currentTmuxPane.trim()
    ? currentTmuxPane.trim()
    : null
  const cachedWeztermPane = typeof cachedState.weztermPane === 'string' && cachedState.weztermPane.trim()
    ? cachedState.weztermPane.trim()
    : null
  const liveWeztermPane = typeof currentWeztermPane === 'string' && currentWeztermPane.trim()
    ? currentWeztermPane.trim()
    : null
  if (cachedTmuxPane && liveTmuxPane && cachedTmuxPane !== liveTmuxPane) return null
  if (cachedWeztermPane && liveWeztermPane && cachedWeztermPane !== liveWeztermPane) return null
  return agentId
}

// End-mode fallback when no session id is available: find the newest state file
// for this agent family whose cached pane matches the pane the end hook runs in.
function resolveEndStateByPane(dir, family, { tmuxPane, weztermPane }) {
  const currentTmux = readNonEmpty(tmuxPane)
  const currentWezterm = readNonEmpty(weztermPane)
  if (!currentTmux && !currentWezterm) return null
  if (!existsSync(dir)) return null
  let candidates
  try {
    candidates = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  let best = null
  for (const name of candidates) {
    const full = join(dir, name)
    let parsed
    try {
      parsed = JSON.parse(readFileSync(full, 'utf-8'))
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    if (parsed.agent !== family) continue
    const candidateTmux = readNonEmpty(parsed.tmuxPane)
    const candidateWezterm = readNonEmpty(parsed.weztermPane)
    if (currentTmux) {
      if (candidateTmux !== currentTmux) continue
    } else if (candidateWezterm !== currentWezterm) {
      continue
    }
    let mtime = 0
    try {
      mtime = statSync(full).mtimeMs
    } catch {
      mtime = 0
    }
    if (!best || mtime > best.mtime) {
      best = { path: full, mtime }
    }
  }
  return best ? best.path : null
}

// An Antigravity client starts each new conversation in the same process, and its hook payload
// names no session source. A previous conversation's state for this pane and this client process
// marks the change as a rotation, like a Claude /clear. Registration still proves it against the
// live process before it keeps the identity (task 8dca9687).
function isAntigravityConversationRotation(dir, workspaceId, currentSessionId, tmuxPane, watchPid) {
  if (!readNonEmpty(tmuxPane) || !watchPid || !existsSync(dir)) return false
  let names
  try {
    names = readdirSync(dir).filter((name) => name.startsWith('antigravity-') && name.endsWith('.json'))
  } catch {
    return false
  }
  return names.some((name) => {
    let state
    try {
      state = JSON.parse(readFileSync(join(dir, name), 'utf-8'))
    } catch {
      return false
    }
    return state?.agent === 'antigravity' && state.workspaceId === workspaceId && state.sessionId !== currentSessionId &&
      state.tmuxPane === tmuxPane && parsePid(String(state.watchPid || '')) === watchPid && Boolean(readNonEmpty(state.agentId))
  })
}

function resolveWarmStartFromTerminalState(dir, family, workspaceId, currentSessionId, { tmuxPane, weztermPane }) {
  const envHint = resolveExplicitWarmStartFrom()
  if (envHint) return null
  const currentTmuxPane = readNonEmpty(tmuxPane)
  const currentWeztermPane = readNonEmpty(weztermPane)
  if (!currentTmuxPane && !currentWeztermPane) return null
  if (!existsSync(dir)) return null
  let candidates
  try {
    candidates = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  let best = null
  for (const name of candidates) {
    const full = join(dir, name)
    let parsed
    try {
      parsed = JSON.parse(readFileSync(full, 'utf-8'))
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    if (parsed.agent !== family) continue
    if (parsed.workspaceId !== workspaceId) continue
    if (parsed.sessionId === currentSessionId) continue
    const agentId = readNonEmpty(parsed.agentId)
    if (!agentId) continue
    const candidateTmuxPane = readNonEmpty(parsed.tmuxPane)
    const candidateWeztermPane = readNonEmpty(parsed.weztermPane)
    if (currentTmuxPane && candidateTmuxPane !== currentTmuxPane) continue
    if (currentWeztermPane && candidateWeztermPane !== currentWeztermPane) continue
    let mtime = 0
    try {
      mtime = statSync(full).mtimeMs
    } catch {
      mtime = 0
    }
    if (!best || mtime > best.mtime) {
      best = { agentId, mtime }
    }
  }
  return best ? best.agentId : null
}

function resolveWarmStartFromPaneEvidence({ family, workspaceId, currentTmuxPane, ignoreExplicitWarm = false, observe = () => {} }) {
  const envHint = ignoreExplicitWarm ? null : resolveExplicitWarmStartFrom()
  if (envHint) { observe('skipped_explicit_warm'); return null }
  if (!workspaceId || !currentTmuxPane) { observe('skipped_missing_context'); return null }
  try {
    const result = spawnSync(
      process.execPath,
      [
        distEntry,
        'pane-agent-resolve',
        '--workspace',
        workspaceId,
        '--family',
        family,
        '--tmux-pane',
        currentTmuxPane
      ],
      {
        cwd: rootDir,
        env: process.env,
        encoding: 'utf-8'
      }
    )
    if ((result?.status ?? 1) !== 0) { observe('error'); return null }
    const parsed = parseMaybeJson((result.stdout || '').trim())
    const agentId = typeof parsed?.agentId === 'string' ? parsed.agentId.trim() : null
    const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim() : null
    observe(agentId ? 'owner_returned' : parsed ? 'no_result' : 'error')
    return agentId ? { agentId, sessionId: sessionId || null } : null
  } catch (err) {
    observe('error')
    return null
  }
}

function withOptionalSocket(args, socketPath) {
  const socket = typeof socketPath === 'string' ? socketPath.trim() : ''
  return socket ? [...args, '--socket', socket] : args
}

function syncAgentTitle({ agent, agentId, workspaceId, displayName, tmuxPane, tmuxSessionName, tmuxWindowIndex }) {
  if (!agentId || !workspaceId) return
  if (!existsSync(titleScript)) return
  if (!process.env.TMUX) return
  const titleEnv = {
    ...process.env,
    CODORQ_WORKSPACE_ID: workspaceId,
    CODORQ_AGENT_ID: agentId,
    CODORQ_AGENT_FAMILY: agent
  }
  if (tmuxPane) {
    titleEnv.TMUX_PANE = tmuxPane
    titleEnv.CODORQ_TMUX_PANE_ID = tmuxPane
  }
  if (displayName) {
    titleEnv.CODORQ_AGENT_DISPLAY_NAME = displayName
  }
  if (tmuxSessionName) {
    titleEnv.CODORQ_TMUX_SESSION_NAME = tmuxSessionName
  }
  if (tmuxWindowIndex !== null && tmuxWindowIndex !== undefined) {
    titleEnv.CODORQ_TMUX_WINDOW_INDEX = String(tmuxWindowIndex)
  }
  spawnSync(
    process.execPath,
    [
      titleScript,
      '--workspace',
      workspaceId,
      '--agent-id',
      agentId,
      '--family',
      agent
    ],
    {
      cwd: rootDir,
      env: titleEnv,
      stdio: 'ignore'
    }
  )
}
