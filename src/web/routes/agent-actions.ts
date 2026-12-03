import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { type MemoryService } from '../../core/service.js'
import { json } from '../server.js'
import {
  buildPaneTarget,
  focusPaneTarget,
  formatPaneTitle,
  respawnPaneTarget,
  setPaneTitleById,
  TmuxNotInstalled
} from '../../terminal/tmux-orchestrator.js'
import { activateWezTermWindow, findWezTermPaneByLabels, WezTermNotInstalled } from '../../terminal/wezterm-controller.js'
import { sendChannelPost } from '../../channel/socket.js'

const PAUSED_SUFFIX = ' [paused]'
const RELAUNCH_COMMAND = 'codorq-agent --resume'

export function decoratePaneTitleForPause(baseTitle: string, paused: boolean): string {
  const stripped = baseTitle.endsWith(PAUSED_SUFFIX)
    ? baseTitle.slice(0, -PAUSED_SUFFIX.length)
    : baseTitle
  return paused ? `${stripped}${PAUSED_SUFFIX}` : stripped
}

export function buildAgentChannelTopic(workspaceId: string, agentId: string): string {
  return `workspace/${workspaceId}/agent/${agentId}`
}

type TmuxBindingTarget = {
  tmuxSessionName?: string
  tmuxWindowIndex?: number
  tmuxPaneIndex?: number
}

async function resolvePaneTitleWorkState(
  service: MemoryService,
  workspaceId: string,
  agentId: string,
  roles: string[] = []
): Promise<{ state: string; taskTitle?: string }> {
  try {
    const myWork = await service.workspaceMyWork(workspaceId, agentId, 5, {
      detail: 'compact',
      includeRecentResults: false,
      callerVerified: false
    })
    if (myWork.ok !== true) return { state: 'idle' }

    const inProgress = Array.isArray(myWork.myInProgress) ? myWork.myInProgress : []
    if (inProgress.length > 0) {
      const task = pickPaneTitleTask(inProgress)
      return {
        state: paneTitleStateForStatus(task?.status, roles),
        taskTitle: typeof task?.title === 'string' ? task.title : undefined
      }
    }

    const assigned = Array.isArray(myWork.assignedToMe) ? myWork.assignedToMe : []
    const assignedReady = assigned.find((task) => task?.status === 'ready')
    if (assignedReady) return {
      state: 'ready',
      taskTitle: typeof assignedReady.title === 'string' ? assignedReady.title : undefined
    }

    const hasAddressedChannel = Array.isArray(myWork.channelAttention)
      && myWork.channelAttention.some((channel) => typeof channel.topic === 'string' && channel.topic.includes(`/agent/${agentId}`))
    if (hasAddressedChannel) return { state: 'waiting' }

    return { state: 'idle' }
  } catch {
    return { state: 'idle' }
  }
}

function pickPaneTitleTask<T extends { status?: string }>(tasks: T[]): T | undefined {
  for (const status of ['in_progress', 'review_in_progress', 'qa_in_progress']) {
    const match = tasks.find((task) => task?.status === status)
    if (match) return match
  }
  return tasks[0]
}

function paneTitleStateForStatus(status: string | undefined, roles: string[]): string {
  const isLead = roles.includes('lead')
  if (status === 'review_in_progress') return isLead ? 'lead/review' : 'review'
  if (status === 'qa_in_progress') return isLead ? 'lead/qa' : 'qa'
  return 'working'
}

function tmuxTargetFromBinding(binding: TmuxBindingTarget): string | undefined {
  if (!binding.tmuxSessionName || typeof binding.tmuxPaneIndex !== 'number') return undefined
  return buildPaneTarget(binding.tmuxSessionName, binding.tmuxWindowIndex ?? 0, binding.tmuxPaneIndex)
}

export interface AgentActionsDeps {
  channelSocketPath?: string
  setPaneTitleById?: typeof setPaneTitleById
}

export function agentActionsRouter(service: MemoryService, deps: AgentActionsDeps = {}) {
  const router = Router()

  router.get('/:agentId/binding', async (req: Request, res: Response) => {
    try {
      const agentId = String(req.params.agentId)
      const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
      if (!workspaceId) return json(res, 400, { error: 'workspaceId is required' })

      const observation = await service.getTerminalBindingAvailability(agentId, workspaceId)
      json(res, 200, { ok: true, ...observation })
    } catch (err) {
      json(res, 500, { error: String(err) })
    }
  })

  router.post('/:agentId/binding', async (req: Request, res: Response) => {
    try {
      const agentId = String(req.params.agentId)
      const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
      if (!workspaceId) return json(res, 400, { error: 'workspaceId is required' })

      const body = z.object({
        sessionId: z.string().trim().min(1).optional(),
        tmuxSessionName: z.string().trim().min(1),
        tmuxWindowIndex: z.number().int().nonnegative().optional(),
        tmuxPaneIndex: z.number().int().nonnegative(),
        weztermWindowId: z.string().trim().min(1).optional(),
        paneTitle: z.string().trim().min(1).optional()
      }).parse(req.body ?? {})

      const agent = await service.getAgentInstanceByIdAsync(agentId)
      const workState = agent
        ? await resolvePaneTitleWorkState(service, workspaceId, agentId, agent.roles)
        : { state: 'idle' }
      const paneTitle = body.paneTitle || (agent
        ? formatPaneTitle({
            displayName: agent.displayName,
            role: agent.isLead ? 'lead' : agent.roles[0],
            model: agent.model,
            state: workState.state,
            taskTitle: workState.taskTitle
          })
        : undefined)

      const binding = await service.createTerminalBinding({
        workspaceId,
        agentId,
        sessionId: body.sessionId,
        tmuxSessionName: body.tmuxSessionName,
        tmuxWindowIndex: body.tmuxWindowIndex ?? 0,
        tmuxPaneIndex: body.tmuxPaneIndex,
        weztermWindowId: body.weztermWindowId,
        paneTitle
      })
      let titleApplied = false
      let titleWarning: string | undefined
      const target = await service.resolveOwnedPaneTitleTargetAsync({ ...binding, agentId, workspaceId })
      if (!target) titleWarning = 'Pane ownership unresolved; title unchanged'
      if (target && binding.paneTitle) {
        try {
          (deps.setPaneTitleById ?? setPaneTitleById)(target, binding.paneTitle)
          titleApplied = true
        } catch (err) {
          titleWarning = err instanceof Error ? err.message : String(err)
        }
      }
      json(res, 200, { ok: true, binding, titleApplied, titleWarning })
    } catch (err) {
      json(res, 500, { error: String(err) })
    }
  })

  router.post('/:agentId/focus', async (req: Request, res: Response) => {
    try {
      const agentId = String(req.params.agentId)
      const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
      if (!workspaceId) return json(res, 400, { error: 'workspaceId is required' })

      const binding = await service.getTerminalBinding(agentId, workspaceId)
      if (!binding) return json(res, 404, { error: 'No binding found' })

      const target = tmuxTargetFromBinding(binding)
      const failures: Array<{ step: 'no_binding_target' | 'tmux_focus_failed' | 'no_matching_pane' | 'discovery_failed' | 'focus_failed'; detail: string }> = []

      let tmuxFocused: { paneSelected: boolean; clientSwitched: boolean } | undefined
      if (target) {
        try {
          tmuxFocused = focusPaneTarget(target)
        } catch (err) {
          if (!(err instanceof TmuxNotInstalled)) {
            failures.push({ step: 'tmux_focus_failed', detail: err instanceof Error ? err.message : String(err) })
          }
        }
      }

      // The tmux side only selects the pane inside the tmux server. Raising the
      // OS window needs WezTerm: use the bound pane id when the binding has
      // one, otherwise discover the hosting pane by its title.
      let weztermActivated = false
      let weztermPaneId: string | undefined = binding.weztermWindowId || undefined
      if (!weztermPaneId) {
        try {
          const match = findWezTermPaneByLabels([workspaceId, binding.tmuxSessionName || ''])
          if (match) {
            weztermPaneId = match.paneId
          } else {
            failures.push({
              step: 'no_matching_pane',
              detail: `no WezTerm pane's tab_title or window_title matched "${workspaceId}"${binding.tmuxSessionName ? ` or "${binding.tmuxSessionName}"` : ''}`
            })
          }
        } catch (err) {
          if (!(err instanceof WezTermNotInstalled)) {
            failures.push({ step: 'discovery_failed', detail: err instanceof Error ? err.message : String(err) })
          }
        }
      }
      if (weztermPaneId) {
        try {
          activateWezTermWindow(weztermPaneId)
          weztermActivated = true
        } catch (err) {
          if (!(err instanceof WezTermNotInstalled)) {
            failures.push({ step: 'focus_failed', detail: err instanceof Error ? err.message : String(err) })
          }
        }
      }

      if (!target && !weztermPaneId) {
        failures.push({ step: 'no_binding_target', detail: 'binding carries no tmux pane target and no WezTerm pane could be found' })
      }

      const focused = Boolean(tmuxFocused?.paneSelected) || weztermActivated
      if (!focused) {
        return json(res, 502, {
          ok: false,
          error: failures.length
            ? `Focus did nothing: ${failures.map(f => `${f.step} (${f.detail})`).join('; ')}`
            : 'Focus did nothing: no tmux and no WezTerm control is available on this host.',
          failures,
          transport: binding.status,
          target,
          tmuxFocused,
          weztermActivated
        })
      }

      json(res, 200, { ok: true, transport: binding.status, target, tmuxFocused, weztermActivated, weztermPaneId, failures })
    } catch (err) {
      json(res, 500, { error: String(err) })
    }
  })

  router.post('/:agentId/relaunch', async (req: Request, res: Response) => {
    try {
      const agentId = String(req.params.agentId)
      const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
      if (!workspaceId) return json(res, 400, { error: 'workspaceId is required' })

      const binding = await service.getTerminalBinding(agentId, workspaceId)
      if (!binding) return json(res, 404, { error: 'No binding found' })
      const target = tmuxTargetFromBinding(binding)
      if (!target) {
        return json(res, 409, { error: 'Binding has no tmux pane to relaunch into', transport: binding.status })
      }

      respawnPaneTarget(target, RELAUNCH_COMMAND)

      json(res, 200, { ok: true, transport: binding.status })
    } catch (err) {
      if (err instanceof TmuxNotInstalled) return json(res, 503, { error: 'tmux not installed' })
      json(res, 500, { error: String(err) })
    }
  })

  router.post('/:agentId/pause', async (req: Request, res: Response) => {
    try {
      const agentId = String(req.params.agentId)
      const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
      if (!workspaceId) return json(res, 400, { error: 'workspaceId is required' })

      const body = z.object({ action: z.enum(['pause', 'resume']) }).parse(req.body ?? {})
      const paused = body.action === 'pause'

      const workspace = await service.getWorkspaceByIdAsync(workspaceId)
      if (!workspace) {
        return json(res, 404, { error: `Workspace not found: ${workspaceId}` })
      }

      const agent = await service.getAgentInstanceByIdAsync(agentId)
      if (!agent) {
        return json(res, 404, { error: `Agent not found: ${agentId}` })
      }
      if (agent.workspaceId !== workspaceId) {
        return json(res, 400, { error: `Agent ${agentId} does not belong to workspace ${workspaceId}` })
      }

      await service.updateAgentInstanceAsync({ agentId, metadata: { paused } })

      if (deps.channelSocketPath) {
        try {
          await sendChannelPost(deps.channelSocketPath, {
            topic: buildAgentChannelTopic(workspaceId, agentId),
            sender: 'cockpit',
            message: paused ? 'pause' : 'resume',
            metadata: { type: 'directive', directive: body.action, source: 'cockpit-agent-actions' }
          })
        } catch {
          /* channel post failure is non-fatal for the pause UI; the title update still proceeds */
        }
      }

      const binding = await service.getTerminalBinding(agentId, workspaceId)
      if (!binding) {
        return json(res, 200, { ok: true, transport: null, paused, titleApplied: false })
      }

      const workState = await resolvePaneTitleWorkState(service, workspaceId, agentId, agent.roles)
      const paneTitle = binding.paneTitle || formatPaneTitle({
        displayName: agent.displayName,
        role: agent.isLead ? 'lead' : agent.roles[0],
        model: agent.model,
        state: workState.state,
        taskTitle: workState.taskTitle
      })
      let titleApplied = false
      let titleWarning: string | undefined

      const target = await service.resolveOwnedPaneTitleTargetAsync({ ...binding, agentId, workspaceId })
      if (!target) titleWarning = 'Pane ownership unresolved; title unchanged'
      if (target) {
        try {
          (deps.setPaneTitleById ?? setPaneTitleById)(target, decoratePaneTitleForPause(paneTitle, paused))
          titleApplied = true
        } catch (err) {
          if (!(err instanceof TmuxNotInstalled)) throw err
          titleWarning = err.message
        }
      }

      json(res, 200, { ok: true, transport: binding.status, paused, titleApplied, titleWarning })
    } catch (err) {
      json(res, 500, { error: String(err) })
    }
  })

  router.post('/:agentId/capacity-clear', async (req: Request, res: Response) => {
    try {
      const agentId = String(req.params.agentId)
      const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
      if (!workspaceId) return json(res, 400, { error: 'workspaceId is required' })
      const agent = await service.getAgentInstanceByIdAsync(agentId)
      if (!agent) return json(res, 404, { error: `Agent not found: ${agentId}` })
      if (agent.workspaceId !== workspaceId) return json(res, 400, { error: `Agent ${agentId} does not belong to workspace ${workspaceId}` })
      const result = await service.clearProviderCapacitySuppressionAsync({ workspaceId, agentId })
      json(res, 200, { ok: true, cleared: result.cleared })
    } catch (err) {
      json(res, 500, { error: String(err) })
    }
  })

  router.post('/:agentId/send-input', async (req: Request, res: Response) => {
    try {
      const agentId = String(req.params.agentId)
      const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
      if (!workspaceId) return json(res, 400, { error: 'workspaceId is required' })

      const body = z.object({
        input: z.string().trim().min(1),
        enter: z.boolean().optional()
      }).parse(req.body ?? {})
      if (body.enter === false) {
        return json(res, 400, {
          ok: false,
          error: 'Manual key-send without submit is disabled. Operator input must use guarded prompt delivery.'
        })
      }

      const agent = await service.getAgentInstanceByIdAsync(agentId)
      if (!agent) return json(res, 404, { ok: false, error: `Agent not found: ${agentId}`, reason: 'agent_not_found' })
      if (agent.workspaceId !== workspaceId) {
        return json(res, 400, {
          ok: false,
          error: `Agent ${agentId} does not belong to workspace ${workspaceId}`,
          reason: 'workspace_mismatch'
        })
      }

      const result = await service.sendCheckInPromptAsync({
        workspaceId,
        agentIds: [agentId],
        prompt: body.input,
        dryRun: false,
        caller: { kind: 'operator' }
      })
      if (result.sent.includes(agentId)) {
        return json(res, 200, { ok: true, sent: result.sent, refused: result.refused, guarded: true })
      }

      const refusal = result.refused.find((entry) => entry.agentId === agentId)
      const reason = refusal?.reason || 'prompt_not_sent'
      return json(res, 409, {
        ok: false,
        error: refusal?.nextStep ? `Prompt delivery not confirmed: ${reason} — ${refusal.nextStep}` : `Prompt delivery not confirmed: ${reason}`,
        reason,
        selfClearing: refusal?.selfClearing,
        nextStep: refusal?.nextStep,
        sent: result.sent,
        refused: result.refused,
        guarded: true
      })
    } catch (err) {
      if (err instanceof TmuxNotInstalled) return json(res, 503, { error: 'tmux not installed' })
      json(res, 500, { error: String(err) })
    }
  })

  return router
}
