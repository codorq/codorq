import { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { type MemoryService } from '../../core/service.js'
import { AgentRoleSchema } from '../../agents.js'
import { EXECUTION_AGENT_FAMILIES } from '../../shared-agent-families.js'
import { isFamilyAutonomousAllowed } from '../../core/agent-family-policy.js'
import { readWorkspaceFamilyPause } from '../../core/scheduler-assignment.js'
import {
  AgentWindowAllocationUnknown,
  allocateAgentWindow,
  buildWorkspaceSessionName,
  ensureTmuxInstalled,
  formatPaneTitle,
  killPaneById,
  prepareAgentWindow,
  submitAgentCommand,
  TmuxNotInstalled,
  type AgentWindow
} from '../../terminal/tmux-orchestrator.js'
import { openWezTermForTmuxSession } from '../../terminal/wezterm-controller.js'
import { buildAgentLaunchCommand, DEFAULT_OPENCODE_TERMINAL_MODE } from '../../terminal/command-builder.js'
import { liveEventBus } from '../../core/event-bus.js'
import { json } from '../server.js'

export const ADD_AGENT_PATH = '/api/workspace-launch/add-agent'

const AddAgentInputSchema = z.object({
  workspaceId: z.string().min(1),
  family: z.enum(EXECUTION_AGENT_FAMILIES),
  model: z.string().trim().max(200).optional(),
  role: AgentRoleSchema,
  displayName: z.string().trim().min(1).max(80)
}).strict()

export interface AddAgentDependencies {
  ensureTmuxInstalled: () => void
  allocateAgentWindow: (input: { sessionName: string; cwd: string }) => AgentWindow
  prepareAgentWindow: (window: AgentWindow, input: { sessionName: string; displayName: string; role: string; model?: string }) => void
  submitAgentCommand: (paneId: string, command: string) => ReturnType<typeof submitAgentCommand>
  killPaneById: (paneId: string) => void
  openWezTermForTmuxSession: typeof openWezTermForTmuxSession
  publishLaunchEvent: (input: { workspaceId: string; payload: Record<string, unknown> }) => void
}

const defaultDeps: AddAgentDependencies = {
  ensureTmuxInstalled: () => ensureTmuxInstalled(),
  allocateAgentWindow: (input) => allocateAgentWindow(input),
  prepareAgentWindow: (window, input) => prepareAgentWindow(window, input),
  submitAgentCommand: (paneId, command) => submitAgentCommand(paneId, command),
  killPaneById: (paneId) => killPaneById(paneId),
  openWezTermForTmuxSession,
  publishLaunchEvent: (evt) => liveEventBus.publish({ type: 'workspace.launched', workspaceId: evt.workspaceId, payload: evt.payload })
}

const BLOCKED_WORKSPACE_STATUSES = new Set(['archived', 'paused', 'draining'])

/**
 * Adds exactly one agent to an existing workspace. The workspace record is only read, never
 * upserted, and the agent gets its own new tmux window, so no existing pane, identity or binding is
 * touched. The launch runs in phases: register the agent, allocate an empty window, persist that
 * pane's binding, and only then type the provider command, so the provider's own startup finds the
 * pane already owned by the registered id. A failure before the command is submitted closes the
 * empty window and withdraws the registration, so a retry leaves no duplicate; a submission that
 * cannot be confirmed keeps both and says so.
 */
export async function handleAddAgentApi(input: {
  req: IncomingMessage
  res: ServerResponse
  service: MemoryService
  deps?: Partial<AddAgentDependencies>
}): Promise<void> {
  const { req, res, service } = input
  const deps = { ...defaultDeps, ...input.deps }
  let body: z.infer<typeof AddAgentInputSchema>
  try {
    const text = await new Promise<string>((resolve, reject) => {
      let data = ''
      req.on('data', chunk => data += chunk)
      req.on('end', () => resolve(data))
      req.on('error', reject)
    })
    body = AddAgentInputSchema.parse(JSON.parse(text))
  } catch (err) {
    json(res, 400, { ok: false, kind: 'validation', error: err instanceof z.ZodError ? err.issues.map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ') : 'Invalid JSON' })
    return
  }

  try {
    await addAgent(res, service, deps, body)
  } catch (err) {
    json(res, 500, { ok: false, kind: 'unknown', error: err instanceof Error ? err.message : String(err) })
  }
}

async function addAgent(
  res: ServerResponse,
  service: MemoryService,
  deps: AddAgentDependencies,
  body: z.infer<typeof AddAgentInputSchema>
): Promise<void> {
  const workspace = await service.getWorkspaceByIdAsync(body.workspaceId)
  if (!workspace) {
    json(res, 404, { ok: false, kind: 'workspace_not_found', error: `Workspace not found: ${body.workspaceId}` })
    return
  }
  if (BLOCKED_WORKSPACE_STATUSES.has(workspace.status)) {
    json(res, 409, { ok: false, kind: 'workspace_unavailable', error: `Workspace ${workspace.title} is ${workspace.status}; resume it before adding an agent.` })
    return
  }
  const cwd = workspace.primaryPath
  if (!cwd) {
    json(res, 409, { ok: false, kind: 'workspace_unavailable', error: `Workspace ${workspace.title} has no primary path to start an agent in.` })
    return
  }
  const familyPolicy = await service.getEffectiveAgentFamilyPolicyAsync(workspace.id)
  if (!isFamilyAutonomousAllowed(body.family, familyPolicy)) {
    const entry = familyPolicy[body.family]
    json(res, 409, { ok: false, kind: 'family_disabled', error: `The ${body.family} family is disabled by ${entry?.source || 'policy'}${entry?.reason ? `: ${entry.reason}` : ''}.` })
    return
  }
  const pause = readWorkspaceFamilyPause(workspace, body.family)
  if (pause) {
    json(res, 409, { ok: false, kind: 'family_paused', error: `The ${body.family} family is paused in this workspace${pause.reason ? `: ${pause.reason}` : ''}.` })
    return
  }
  const active = await service.listActiveAgentInstancesAsync(workspace.id)
  // The operator sees the record's callsign (displayName/operatorLabel); metadata.displayName holds the
  // internal logical id, so compare against every name an operator could recognise an agent by.
  const requested = body.displayName.toLowerCase()
  const sameName = active.find(agent => [agent.displayName, agent.operatorLabel, agent.logicalName]
    .some(name => typeof name === 'string' && name.trim().toLowerCase() === requested))
  if (sameName) {
    json(res, 409, { ok: false, kind: 'display_name_in_use', error: `An active agent is already named ${body.displayName}. Choose another name.`, agentId: sameName.id })
    return
  }

  try {
    deps.ensureTmuxInstalled()
  } catch (err) {
    if (err instanceof TmuxNotInstalled) {
      json(res, 503, { ok: false, kind: 'tmux-not-installed', error: err.message })
      return
    }
    throw err
  }

  const model = body.model || undefined
  const agent = await service.registerAgentInstance({
    workspaceId: workspace.id,
    family: body.family,
    roles: [body.role],
    metadata: {
      displayName: body.displayName,
      model,
      ...(body.family === 'opencode' ? { openCodeTerminalMode: DEFAULT_OPENCODE_TERMINAL_MODE } : {})
    }
  })
  // Registration may settle on a different free callsign; report and title the one it recorded.
  const label = agent.operatorLabel || agent.displayName || body.displayName
  const withdraw = async (reason: string): Promise<boolean> =>
    service.unregisterAgentInstanceAsync(agent.id, reason).catch(() => false)

  const sessionName = buildWorkspaceSessionName(workspace.id)
  const message = (err: unknown) => err instanceof Error ? err.message : String(err)
  const launchFailed = async (err: unknown) => {
    const withdrawn = await withdraw('add_agent_launch_failed')
    json(res, 502, {
      ok: false,
      kind: 'launch_failed',
      error: `The terminal could not be started: ${message(err)}`,
      registrationWithdrawn: withdrawn,
      agentId: withdrawn ? undefined : agent.id
    })
  }

  let command: string
  let window: AgentWindow
  try {
    const codorqSessionId = agent.sessionId || (body.family === 'codex' ? crypto.randomUUID() : undefined)
    if (body.family === 'codex' && !agent.sessionId) {
      await service.startRuntimeSessionAsync({ workspaceId: workspace.id, agentId: agent.id, sessionId: codorqSessionId })
    }
    command = buildAgentLaunchCommand({
      family: body.family,
      model,
      workspaceId: workspace.id,
      agentId: agent.id,
      codorqSessionId,
      cwd
    })
    window = deps.allocateAgentWindow({ sessionName, cwd })
  } catch (err) {
    if (err instanceof AgentWindowAllocationUnknown) {
      // No command was typed anywhere, so nothing can start under this identity: withdrawing it is
      // safe. Whether an empty window was left behind is unknown, so do not claim there is none.
      const withdrawn = await withdraw('add_agent_launch_failed')
      json(res, 500, {
        ok: false,
        kind: 'allocation_unknown',
        error: `The agent was not started, but tmux may have left an empty window in session ${sessionName} (${message(err)}). Check it with: tmux list-windows -t ${sessionName}, and close any empty window before retrying.`,
        registrationWithdrawn: withdrawn,
        agentId: withdrawn ? undefined : agent.id
      })
      return
    }
    await launchFailed(err)
    return
  }

  const location = `${sessionName} window ${window.windowIndex} (${window.paneId})`
  // Nothing has been typed into the fresh window yet: close it and withdraw, so a retry is safe.
  const discard = async (err: unknown, bindingId?: string) => {
    let closed = false
    try {
      deps.killPaneById(window.paneId)
      closed = true
    } catch {}
    if (bindingId) await service.deleteTerminalBinding(bindingId).catch(() => {})
    if (closed) {
      await launchFailed(err)
      return
    }
    const withdrawn = await withdraw('add_agent_launch_failed')
    json(res, 500, {
      ok: false,
      kind: 'partial_launch',
      error: `The agent was not started (${message(err)}), but its empty terminal window ${location} could not be closed. Close it before retrying.`,
      registrationWithdrawn: withdrawn,
      agentId: withdrawn ? undefined : agent.id,
      paneId: window.paneId
    })
  }

  const paneTitle = formatPaneTitle({ displayName: label, role: body.role, model })
  let binding
  try {
    deps.prepareAgentWindow(window, { sessionName, displayName: label, role: body.role, model })
    binding = await service.createTerminalBinding({
      workspaceId: workspace.id,
      agentId: agent.id,
      tmuxSessionName: sessionName,
      tmuxWindowIndex: window.windowIndex,
      tmuxPaneIndex: window.paneIndex,
      tmuxPaneId: window.paneId,
      paneTitle
    })
  } catch (err) {
    await discard(err)
    return
  }

  const submission = deps.submitAgentCommand(window.paneId, command)
  if (submission.submitted === false) {
    await discard(submission.error, binding.id)
    return
  }
  if (submission.submitted === 'unknown') {
    // The command is in the pane and may already be running: keep the identity and binding.
    json(res, 500, {
      ok: false,
      kind: 'launch_unconfirmed',
      error: `The launch command was typed into ${location}, but submitting it could not be confirmed (${message(submission.error)}). Check that window: press Enter there if the agent has not started, or close it. Do not add the agent again until then.`,
      agentId: agent.id,
      paneId: window.paneId
    })
    return
  }

  const warnings: string[] = []
  let degraded: 'tmux-only' | null = null
  if (window.createdSession) {
    try {
      const opened = deps.openWezTermForTmuxSession({ tmuxSessionName: sessionName, workspaceTitle: workspace.title })
      if (!opened.ok) {
        degraded = 'tmux-only'
        warnings.push(`${opened.message} Attach with: tmux attach -t ${sessionName}`)
      }
    } catch (err) {
      degraded = 'tmux-only'
      warnings.push(`WezTerm launch failed (${err instanceof Error ? err.message : String(err)}); attach with: tmux attach -t ${sessionName}`)
    }
  }

  deps.publishLaunchEvent({
    workspaceId: workspace.id,
    payload: {
      workspaceId: workspace.id,
      sessionName,
      degraded,
      rosterSummary: [{ agentId: agent.id, family: body.family, role: body.role, displayName: label }]
    }
  })

  json(res, 200, {
    ok: true,
    workspaceId: workspace.id,
    agentId: agent.id,
    displayName: label,
    family: body.family,
    role: body.role,
    sessionName,
    windowIndex: window.windowIndex,
    paneId: window.paneId,
    createdSession: window.createdSession,
    binding,
    degraded,
    warnings
  })
}
