import { spawnSync } from 'node:child_process'
import { resolveCurrentTmuxPaneEvidence } from '../../scripts/lib/current-tmux-pane.mjs'
import type { MemoryService } from './service.js'
import type { TmuxProbe } from '../terminal/manual-tmux-binding.js'
import { AgentRoleSchema, type AgentRole } from '../agents.js'

type BootstrapService = Pick<MemoryService,
  'workspaceResolutionByPathAsync' | 'listWorkspacesAsync' | 'listTerminalBindings' | 'getAgentInstanceByIdAsync' |
  'listCanonicalSessionIdsByNativeIdAsync' | 'getRuntimeSessionByIdAsync' | 'hasRecordedConversationIdentityAsync' | 'mintIdentityProofAsync'>

export interface CodexBootstrapInput {
  workspaceId?: string
  sessionId?: string
  projectPath?: string
  roles?: AgentRole[]
}

// Runtime fields come from this CLI process, never public tool/command arguments. The injected
// runtime is a fixture seam; mint independently verifies its caller PID, pane and session again.
export interface CodexBootstrapRuntime {
  env: NodeJS.ProcessEnv
  pid: number
  ppid: number
  cwd: string
  probe: TmuxProbe
}

// A service provider is resolved only after the local role and pane-ancestry refusals pass, so a
// refused pane or ancestry needs no database (or PostgreSQL admission) at all.
export async function bootstrapCodexIdentity(
  source: BootstrapService | (() => Promise<BootstrapService>),
  input: CodexBootstrapInput,
  runtime: CodexBootstrapRuntime = { env: process.env, pid: process.pid, ppid: process.ppid, cwd: process.cwd(), probe: spawnSync as TmuxProbe }
) {
  const roles = AgentRoleSchema.array().min(1).safeParse(input.roles ?? ['dev'])
  if (!roles.success) return { ok: false as const, reason: 'invalid_roles' }
  let livePanesAvailable = false
  let ownCoordinates: { paneId: string; sessionName: string; windowIndex: number; paneIndex: number }[] = []
  const pane = resolveCurrentTmuxPaneEvidence({
    env: runtime.env, pid: runtime.pid, ppid: runtime.ppid, allowMissingTmuxEnv: true,
    spawnSync: (command, args, options) => {
      // The shared resolver retains an environment fallback for older callers. This bootstrap
      // requires live pane inspection before even discovering an owner; hints never authorize it.
      let result
      try {
        result = runtime.probe(command, args, { encoding: 'utf-8', timeout: options?.timeout })
      } catch {
        result = { status: 1, stdout: '' }
      }
      if (command === 'tmux') livePanesAvailable = result.status === 0 && String(result.stdout || '').split('\n').some((line) => {
        const [paneId, panePid] = line.split('\t')
        return /^%\d+$/.test(paneId || '') && Number.isSafeInteger(Number(panePid)) && Number(panePid) > 0
      })
      if (command === 'tmux' && result.status === 0) ownCoordinates = String(result.stdout || '').split('\n').flatMap((line) => {
        const [paneId, , sessionName, windowIndex, paneIndex] = line.split('\t')
        return /^%\d+$/.test(paneId || '') && sessionName && /^\d+$/.test(windowIndex || '') && /^\d+$/.test(paneIndex || '')
          ? [{ paneId, sessionName, windowIndex: Number(windowIndex), paneIndex: Number(paneIndex) }] : []
      })
      return result
    }
  })
  if (!livePanesAvailable || !pane.paneId) {
    const reason = livePanesAvailable ? pane.reason : 'tmux_unavailable'
    return {
      ok: false as const, reason,
      recovery: {
        action: reason === 'process_table_unavailable' ? 'scoped_own_process_retry' : reason === 'no_owned_pane' ? 'inspect_detached_executor' : 'restore_own_pane_evidence',
        message: reason === 'process_table_unavailable'
          ? 'Request narrowly scoped native approval for this same codex-bootstrap command in your own pane, then retry once. The process ancestry must be readable; public IDs, environment hints and the focused pane do not prove ownership. Do not register a replacement.'
          : reason === 'no_owned_pane'
            ? 'The readable tool-executor ancestry reaches no live tmux pane. Launch flags alone do not prove ownership: even an explicit --no-daemon launch must pass this probe. Preserve the running conversation and shared daemon. Compare a genuinely new local --no-daemon conversation with an existing-thread resume, recording the client and tool-executor ancestry; do not repeatedly resume or register to bypass this refusal. Restore a process-owned tool shell before onboarding. Do not choose a focused pane, borrow a proof or restart the shared daemon.'
            : 'Restore inspection of this process and its own live tmux pane, then retry. Do not choose a focused pane, borrow a proof or register a replacement.'
      }
    }
  }
  const service = typeof source === 'function' ? await source() : source
  const pathResolution = input.workspaceId ? null : await service.workspaceResolutionByPathAsync(input.projectPath || runtime.cwd)
  // Equal claims on the project path: the inherited CODORQ_WORKSPACE_ID is a hint, not a selection,
  // so it must not choose between them. An explicit workspaceId still does.
  if (pathResolution?.workspaceId === null) {
    return { ok: false as const, reason: 'workspace_path_ambiguous', ambiguousWorkspaceIds: pathResolution.ambiguousWorkspaceIds, tmuxPaneId: pane.paneId }
  }
  const workspaceId = input.workspaceId || pathResolution?.workspaceId || runtime.env.CODORQ_WORKSPACE_ID
  if (!workspaceId) return { ok: false as const, reason: 'workspace_not_resolved' }
  // /new rotates CODEX_THREAD_ID while managed launch CODORQ_SESSION_ID can still name the
  // original conversation. Let mint verify same-process continuity using the CURRENT thread.
  const sessionId = (input.sessionId || runtime.env.CODEX_THREAD_ID)?.trim()
  if (!sessionId) return { ok: false as const, reason: 'current_session_not_resolved' }
  const coordinates = ownCoordinates.find((entry) => entry.paneId === pane.paneId)
  const ownsPane = (binding: Awaited<ReturnType<BootstrapService['listTerminalBindings']>>[number]) =>
    binding.tmuxPaneId === pane.paneId || (!binding.tmuxPaneId && coordinates &&
      binding.tmuxSessionName === coordinates.sessionName && (binding.tmuxWindowIndex == null || binding.tmuxWindowIndex === coordinates.windowIndex) &&
      binding.tmuxPaneIndex === coordinates.paneIndex)
  const bindings = (await service.listTerminalBindings(workspaceId))
    .filter((binding) => binding.status !== 'replaced' && !binding.replacedByAgentId)
  const ownerIds = [...new Set(bindings.filter(ownsPane).map((binding) => binding.agentId))]
  if (ownerIds.length > 1) {
    return { ok: false as const, reason: 'ambiguous_pane_evidence', workspaceId, tmuxPaneId: pane.paneId }
  }
  let owner = ownerIds[0] ? await service.getAgentInstanceByIdAsync(ownerIds[0]) : undefined

  // A new tmux server may reuse a pane number from another identity. Discover the incumbent
  // using the actual Codex thread and its recorded binding before diagnosing the pane owner.
  // Mint and adoption still prove the prior lifetime ended and that the destination is free.
  if (runtime.env.CODEX_THREAD_ID?.trim() === sessionId) {
    const formerBindings = bindings.filter((binding) => binding.tmuxPaneId && binding.tmuxPaneId !== pane.paneId)
    const nativeMatches = new Set(formerBindings.length
      ? await service.listCanonicalSessionIdsByNativeIdAsync(sessionId, workspaceId)
      : [])
    const matchingBindings = []
    for (const binding of formerBindings) {
      if (binding.sessionId === sessionId) {
        matchingBindings.push(binding)
      } else if (binding.sessionId && nativeMatches.has(binding.sessionId)) {
        const recorded = await service.getRuntimeSessionByIdAsync(binding.sessionId, binding.agentId)
        if (recorded?.agentId === binding.agentId && recorded.workspaceId === workspaceId && recorded.nativeSessionId === sessionId) {
          matchingBindings.push(binding)
        }
      }
    }
    const matchingOwnerIds = new Set(matchingBindings.map((binding) => binding.agentId))
    if (matchingOwnerIds.size > 1) {
      return { ok: false as const, reason: 'ambiguous_session_evidence', workspaceId, tmuxPaneId: pane.paneId }
    }
    const [priorOwnerId] = matchingOwnerIds
    if (priorOwnerId) {
      const priorOwner = await service.getAgentInstanceByIdAsync(priorOwnerId)
      if (priorOwner?.workspaceId === workspaceId && priorOwner.family === 'codex' &&
        matchingBindings.some((binding) => binding.sessionId === priorOwner.sessionId)) {
        const currentSession = owner?.sessionId && nativeMatches.has(owner.sessionId)
          ? await service.getRuntimeSessionByIdAsync(owner.sessionId, owner.id)
          : null
        const currentMatches = owner?.sessionId === sessionId ||
          (currentSession?.agentId === owner?.id && currentSession?.workspaceId === workspaceId && currentSession.nativeSessionId === sessionId)
        if (currentMatches && owner?.id !== priorOwnerId) {
          return { ok: false as const, reason: 'ambiguous_session_evidence', workspaceId, tmuxPaneId: pane.paneId }
        }
        owner = priorOwner
      }
    }
  }
  if (!ownerIds.length && !owner) {
    if (!coordinates) return { ok: false as const, reason: 'pane_coordinates_unverified', workspaceId, tmuxPaneId: pane.paneId }
    for (const workspace of await service.listWorkspacesAsync({ includeArchived: true })) {
      if (workspace.id === workspaceId) continue
      const foreign = (await service.listTerminalBindings(workspace.id))
        .some((binding) => binding.status !== 'replaced' && !binding.replacedByAgentId && ownsPane(binding))
      if (foreign) return { ok: false as const, reason: 'pane_workspace_mismatch', workspaceId, tmuxPaneId: pane.paneId }
    }
    // Absence of a pane owner is not absence of a conversation identity. In particular, a
    // resumed thread with a missing binding must not silently become a new agent.
    if (await service.hasRecordedConversationIdentityAsync(sessionId)) {
      return { ok: false as const, reason: 'session_identity_not_bound', workspaceId, tmuxPaneId: pane.paneId }
    }
    if (runtime.env.CODORQ_AGENT_ID?.trim()) {
      return { ok: false as const, reason: 'launch_identity_not_bound', workspaceId, tmuxPaneId: pane.paneId }
    }
    if (runtime.env.CODEX_THREAD_ID?.trim() !== sessionId) {
      return { ok: false as const, reason: 'fresh_thread_not_verified', workspaceId, tmuxPaneId: pane.paneId }
    }
    // Read-only preparation, not a proof or registration. The original interactive MCP
    // transport performs registration; its incumbent/race/reclaim guards remain authoritative.
    return {
      ok: true as const, mode: 'fresh' as const, workspaceId, tmuxPaneId: pane.paneId,
      terminalEvidence: { source: 'process-ancestry' as const, primaryPaneId: pane.paneId },
      nextCall: {
        tool: 'agent_register' as const,
        arguments: { workspaceId, family: 'codex' as const, roles: [...new Set(roles.data)],
          sessionId, projectPath: input.projectPath || runtime.cwd, primaryPaneId: pane.paneId }
      },
      note: 'Verified process-owned pane has no unreplaced owner or recorded current session. Run nextCall on your original MCP transport, require a verified boundPane without needs_rebind, then workspace_my_work with the returned canonical identity. A registration conflict requires recovery; do not retry a replacement.'
    }
  }
  if (!owner || owner.workspaceId !== workspaceId || owner.family !== 'codex') {
    return { ok: false as const, reason: 'pane_family_mismatch', workspaceId, tmuxPaneId: pane.paneId }
  }
  // Choosing the bound identity is discovery, never transport authority. Do not register,
  // refresh roles/session/liveness, or adopt here; only the existing verified mint may issue proof.
  const minted = await service.mintIdentityProofAsync({
    workspaceId, agentId: owner.id, tmuxPaneId: pane.paneId,
    hookSessionId: sessionId, callerPid: runtime.pid
  })
  if (!minted.ok) return { ...minted, workspaceId, agentId: owner.id, tmuxPaneId: pane.paneId }
  return {
    ...minted, mode: 'existing' as const, workspaceId, agentId: owner.id, tmuxPaneId: pane.paneId,
    nextCall: {
      tool: 'workspace_my_work' as const,
      arguments: { workspaceId, agentId: owner.id, identityProof: minted.proof, tmuxPaneId: pane.paneId, cursor: 'full' }
    }
  }
}
