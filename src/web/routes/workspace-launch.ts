import { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { type MemoryService } from '../../core/service.js'
import { AgentRoleSchema } from '../../agents.js'
import { createTmuxSessionForWorkspace, ensureTmuxInstalled, formatPaneTitle, TmuxNotInstalled } from '../../terminal/tmux-orchestrator.js'
import { openWezTermForTmuxSession } from '../../terminal/wezterm-controller.js'
import { computeLayout } from '../../terminal/layout.js'
import { buildAgentLaunchCommand, DEFAULT_OPENCODE_TERMINAL_MODE } from '../../terminal/command-builder.js'
import { liveEventBus } from '../../core/event-bus.js'
import { json } from '../server.js'

const WorkspaceLaunchInputSchema = z.object({
  workspace: z.object({
    id: z.string().optional(),
    title: z.string().min(1),
    primaryPath: z.string().min(1),
    paths: z.array(z.string()).optional(),
    namespace: z.string().min(1),
    worktreeStrategy: z.string().optional()
  }),
  roster: z.array(z.object({
    family: z.string(),
    model: z.string().optional(),
    effort: z.string().optional(),
    profile: z.string().optional(),
    role: AgentRoleSchema,
    displayName: z.string().min(1),
    startupPrompt: z.string().optional(),
    openImmediately: z.boolean().optional(),
    openCodeMode: z.enum(['linear', 'native-tui']).optional()
  })),
  launchMode: z.enum(['now', 'on-demand']),
  resume: z.boolean().optional()
})

export interface WorkspaceLaunchDependencies {
  createTmuxSessionForWorkspace: typeof createTmuxSessionForWorkspace
  openWezTermForTmuxSession: typeof openWezTermForTmuxSession
  computeLayout: typeof computeLayout
  ensureTmuxInstalled?: () => void
  publishLaunchEvent?: (input: { workspaceId: string; payload: Record<string, unknown> }) => void
}

export async function handleWorkspaceLaunchApi(input: {
  req: IncomingMessage
  res: ServerResponse
  service: MemoryService
  deps?: WorkspaceLaunchDependencies
}): Promise<void> {
  const { req, res, service, deps } = input
  const createTmux = deps?.createTmuxSessionForWorkspace || createTmuxSessionForWorkspace
  const openWezterm = deps?.openWezTermForTmuxSession || openWezTermForTmuxSession
  const layoutFn = deps?.computeLayout || computeLayout
  const probeTmux = deps?.ensureTmuxInstalled || ensureTmuxInstalled
  const publishLaunch = deps?.publishLaunchEvent || ((evt: { workspaceId: string; payload: Record<string, unknown> }) =>
    liveEventBus.publish({ type: 'workspace.launched', workspaceId: evt.workspaceId, payload: evt.payload })
  )

  try {
    const body = await new Promise<string>((resolve, reject) => {
      let data = ''
      req.on('data', chunk => data += chunk)
      req.on('end', () => resolve(data))
      req.on('error', reject)
    })

    let parsedJson
    try {
      parsedJson = JSON.parse(body)
    } catch (err) {
      json(res, 400, { error: 'Invalid JSON' })
      return
    }

    const parsedBody = WorkspaceLaunchInputSchema.parse(parsedJson)

    probeTmux()

    const workspace = await service.upsertWorkspaceAsync({
      ...parsedBody.workspace,
      id: parsedBody.workspace.id || crypto.randomUUID()
    })

    const rosterWithAgents = await Promise.all(parsedBody.roster.map(async (item) => {
      let agent: any
      let resumeId: string | undefined = undefined

      if (parsedBody.resume) {
        const lastAgent = await service.getLastExpiredAgentByDisplayNameAsync(workspace.id, item.family, item.displayName)
        if (lastAgent) {
          resumeId = lastAgent.sessionId
        }
      }

      // Idempotency: lookup existing active agent
      const existing = await service.listActiveAgentInstancesAsync(workspace.id)
      const match = existing.find((a: any) => a.displayName === item.displayName && a.family === item.family)

      if (match) {
        agent = match
      } else {
        agent = await service.registerAgentInstance({
          workspaceId: workspace.id,
          family: item.family,
          roles: [item.role],
          sessionId: resumeId, // Pass the discovered resumeId during registration
          metadata: { displayName: item.displayName, model: item.model, startupPrompt: item.startupPrompt }
        })
      }

      if (!resumeId && parsedBody.resume) {
        resumeId = agent.sessionId
      }

      // The OpenCode terminal mode is a durable agent marker read by wake suppression and dispatch.
      // Stamp it on every launch, including a reused identity, so a legacy linear agent relaunched
      // under the native default cannot keep its old adapter status and stay wakeable.
      if (item.family === 'opencode') {
        const openCodeTerminalMode = item.openCodeMode ?? DEFAULT_OPENCODE_TERMINAL_MODE
        await service.updateAgentInstanceAsync({
          agentId: agent.id,
          metadata: openCodeTerminalMode === 'linear'
            ? { openCodeTerminalMode }
            : { openCodeTerminalMode, adapterTransportStatus: null, adapterOpenCodeSessionId: null, adapterStatePath: null }
        })
      }

      const codorqSessionId = agent.sessionId || (item.family === 'codex' ? crypto.randomUUID() : undefined)
      if (item.family === 'codex' && !agent.sessionId) {
        await service.startRuntimeSessionAsync({ workspaceId: workspace.id, agentId: agent.id, sessionId: codorqSessionId })
      }
      return { ...item, agentId: agent.id, resumeId, codorqSessionId }
    }))

    const layout = layoutFn(rosterWithAgents.map(a => ({
      agentId: a.agentId,
      displayName: a.displayName,
      role: a.role,
      family: a.family,
      model: a.model,
      effort: a.effort,
      profile: a.profile
    })))
    const rosterForTmux = rosterWithAgents.map(a => ({
      agentId: a.agentId,
      displayName: a.displayName,
      role: a.role,
      family: a.family,
      model: a.model,
      effort: a.effort,
      profile: a.profile
    }))

    const commandsByAgentId: Record<string, string> = {}
    const promptsByAgentId: Record<string, string> = {}
    for (const item of rosterWithAgents) {
      commandsByAgentId[item.agentId] = buildAgentLaunchCommand({
        family: item.family,
        model: item.model,
        effort: item.effort,
        profile: item.profile,
        resumeId: item.resumeId,
        openCodeMode: item.openCodeMode,
        workspaceId: workspace.id,
        agentId: item.agentId,
        codorqSessionId: item.codorqSessionId,
        cwd: workspace.primaryPath
      })
      if (item.startupPrompt) {
        promptsByAgentId[item.agentId] = item.startupPrompt
      }
    }

    // Now tmux call (might throw TmuxNotInstalled)
    const tmuxSession = createTmux({
      workspaceId: workspace.id,
      roster: rosterForTmux,
      commandsByAgentId,
      promptsByAgentId
    })

    let weztermWindowId: string | null = null
    let degraded: 'tmux-only' | null = null
    const warnings: string[] = []

    for (const failure of tmuxSession.promptDeliveryFailures ?? []) {
      warnings.push(
        `Startup prompt not submitted in pane ${failure.paneIndex} (${failure.target}): ${failure.diagnostic.reason}. Re-send it via workspace_agent_prompt or press Enter in the pane.`
      )
    }

    try {
      const weztermResult = await openWezterm({ tmuxSessionName: tmuxSession.sessionName, workspaceTitle: workspace.title })
      if (typeof weztermResult === 'string') {
        weztermWindowId = weztermResult
      } else if (weztermResult && typeof weztermResult === 'object' && 'paneId' in weztermResult) {
        weztermWindowId = String(weztermResult.paneId)
      } else {
        degraded = 'tmux-only'
        warnings.push('WezTerm not installed, falling back to tmux-only mode.')
      }
    } catch (err) {
      degraded = 'tmux-only'
      warnings.push(`WezTerm launch failed: ${err}`)
    }

    // Persist bindings
    const persistedBindingIds: string[] = []
    try {
      for (const item of rosterWithAgents) {
        const existing = await service.getTerminalBinding(item.agentId, workspace.id)
        if (existing) continue

        const pane = tmuxSession.plan.panes.find(p => p.agentId === item.agentId)
        const paneIndex = pane ? pane.index : 0

        const binding = await service.createTerminalBinding({
          workspaceId: workspace.id,
          agentId: item.agentId,
          tmuxSessionName: tmuxSession.sessionName,
          tmuxWindowIndex: 0,
          tmuxPaneIndex: paneIndex,
          weztermWindowId: weztermWindowId || undefined,
          paneTitle: formatPaneTitle({
            displayName: item.displayName,
            role: item.role,
            model: item.model
          })
        })
        persistedBindingIds.push(binding.id)
      }
    } catch (err) {
      for (const id of persistedBindingIds) {
        await service.deleteTerminalBinding(id).catch(() => {})
      }
      throw err
    }

    const bindings = await service.listTerminalBindings(workspace.id)

    publishLaunch({
      workspaceId: workspace.id,
      payload: {
        workspaceId: workspace.id,
        sessionName: tmuxSession.sessionName,
        degraded,
        rosterSummary: rosterWithAgents.map(a => ({
          agentId: a.agentId,
          family: a.family,
          role: a.role,
          displayName: a.displayName
        }))
      }
    })

    json(res, 200, { workspaceId: workspace.id, bindings, degraded, warnings })
  } catch (err) {
    if (err instanceof z.ZodError) {
      json(res, 400, { error: err.message })
    } else if (err instanceof TmuxNotInstalled) {
      json(res, 503, { error: err.message, code: 'TMUX_NOT_INSTALLED' })
    } else {
      json(res, 500, { error: String(err) })
    }
  }
}
