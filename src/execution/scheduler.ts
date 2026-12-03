import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { schedulerServiceOptions, type MemoryConfig } from '../config.js'
import { MemoryService, type WorkspaceRecord } from '../core/service.js'
import { createMemoryEventLogger } from '../memory/events.js'
import {
  ExecutionStore,
  type ExecutionAgentRecord,
  type ExecutionPlanDetail
} from './store.js'
import { launchCodexExec } from './launchers/codex.js'
import { launchClaudeExec } from './launchers/claude.js'
import { launchAntigravityExec } from './launchers/antigravity.js'
import { launchOpenCodeExec } from './launchers/opencode.js'
import { installAgentExitHook, type AgentExitHookHandle } from '../agent-runner/exit-hook.js'
import type { RuntimeLogger } from '../runtime/logger.js'
import { createAsyncDrain } from '../runtime/shutdown.js'

import { MemoryDb } from '../db/index.js'

export interface ExecutionScheduler {
  close: () => Promise<void>
  startPlan: (planId: string) => Promise<ExecutionPlanDetail>
  pausePlan: (planId: string) => Promise<ExecutionPlanDetail>
  resumePlan: (planId: string) => Promise<ExecutionPlanDetail>
  stopPlan: (planId: string) => Promise<ExecutionPlanDetail>
  runAgentNow: (executionAgentId: string) => Promise<void>
  getService: () => MemoryService
}

export async function startExecutionScheduler(input: {
  config: MemoryConfig
  memDb: MemoryDb
  namespace: string
  eventLogger: ReturnType<typeof createMemoryEventLogger> | undefined
  runtimeLogger?: RuntimeLogger
}): Promise<ExecutionScheduler> {
  const store = new ExecutionStore(input.memDb.getAdapter(), input.namespace)
  const running = new Map<string, ChildProcess>()
  const launches = createAsyncDrain()
  const writes = createAsyncDrain()
  const children = new Map<ChildProcess, Promise<void>>()
  let persistenceFailed = false
  let firstPersistenceError: unknown
  let closed = false
  let closing: Promise<void> | undefined
  const persist = (action: () => Promise<unknown>) => {
    void writes.run(action).catch(error => {
      if (!persistenceFailed) firstPersistenceError = error
      persistenceFailed = true
      input.runtimeLogger?.warn('execution-scheduler', 'persistence-failed', {
        error: error instanceof Error ? error.message : String(error)
      })
    })
  }
  const liveDurableAgents = new Set<string>()
  const exitHooks: AgentExitHookHandle[] = []
  const service = new MemoryService(input.memDb, {
    redactSensitive: input.config.redactSensitive,
    dataDir: input.config.dataDir,
    namespace: input.namespace,
    policy: input.config.policy,
    sensitivity: input.config.sensitivity,
    semantic: input.config.semantic,
    jiraInProgressSyncEnabled: input.config.jiraInProgressSyncEnabled,
    ...schedulerServiceOptions(input.config),
    backgroundTimersDisabled: true,
    wakeIdleIntervalMs: 0,
    eventLogger: input.eventLogger,
    runtimeLogger: input.runtimeLogger
  })
  await service.init()

  const tick = async () => {
    if (closed) return
    const due = await store.listDueExecutionAgents(new Date().toISOString())
    input.runtimeLogger?.debug('execution-scheduler', 'tick', {
      dueCount: due.length,
      runningCount: running.size
    })
    for (const agent of due) {
      if (running.has(agent.id)) {
        input.runtimeLogger?.debug('execution-scheduler', 'skip-running-agent', {
          executionAgentId: agent.id,
          family: agent.family,
          role: agent.role
        })
        continue
      }
      if (!closed) void launches.run(() => launchAgent(agent)).catch(error => {
        input.runtimeLogger?.warn('execution-scheduler', 'launch-failed', {
          error: error instanceof Error ? error.message : String(error)
        })
      })
    }
  }

  const timer = setInterval(() => { void launches.run(tick).catch(() => undefined) }, 10_000)

  async function launchAgent(agent: ExecutionAgentRecord) {
    const planDetail = await store.getExecutionPlan(agent.planId)
    if (!planDetail) {
      input.runtimeLogger?.warn('execution-scheduler', 'missing-plan', {
        executionAgentId: agent.id,
        planId: agent.planId
      })
      return
    }
    if (planDetail.plan.status !== 'running') {
      input.runtimeLogger?.debug('execution-scheduler', 'skip-inactive-plan', {
        executionAgentId: agent.id,
        planId: planDetail.plan.id,
        planStatus: planDetail.plan.status
      })
      return
    }
    if (await store.getLatestActiveRunForAgent(agent.id)) {
      input.runtimeLogger?.debug('execution-scheduler', 'skip-active-run', {
        executionAgentId: agent.id,
        planId: planDetail.plan.id
      })
      return
    }

    const cwd = resolveWorkspaceCwd(planDetail.workspace)
    if (!cwd) {
      input.runtimeLogger?.error('execution-scheduler', 'missing-workspace-path', {
        executionAgentId: agent.id,
        planId: planDetail.plan.id,
        workspaceId: planDetail.plan.workspaceId
      })
      await store.updateExecutionAgent({
        id: agent.id,
        status: 'error',
        lastSummary: 'No workspace path available for execution.',
        nextRunAt: new Date(Date.now() + agent.intervalSec * 1000).toISOString()
      })
      return
    }

    const sessionId = randomUUID()
    let durableAgentId: string | undefined
    try {
      const registered = await service.registerAgentInstance({
        workspaceId: planDetail.plan.workspaceId,
        family: agent.family,
        roles: [agent.role],
        sessionId,
        metadata: {
          source: 'execution-scheduler',
          executionAgentId: agent.id,
          planId: planDetail.plan.id,
          model: agent.model
        }
      })
      durableAgentId = registered.id
      liveDurableAgents.add(durableAgentId)
      const hook = installAgentExitHook({
        agentId: durableAgentId,
        unregister: ({ agentId }) => writes.run(async () => {
          if (!liveDurableAgents.has(agentId)) return
          liveDurableAgents.delete(agentId)
          await service.unregisterAgentInstanceAsync(agentId)
        }),
        onError: (error) => {
          if (!persistenceFailed) firstPersistenceError = error
          persistenceFailed = true
          input.runtimeLogger?.warn('execution-scheduler', 'exit-hook-unregister-failed', {
            executionAgentId: agent.id,
            durableAgentId,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      })
      exitHooks.push(hook)
      await service.startRuntimeSessionAsync({
        sessionId,
        agentId: durableAgentId,
        workspaceId: planDetail.plan.workspaceId,
        projectPath: cwd,
        title: `${agent.family}/${agent.role} (scheduler)`,
        metadata: {
          source: 'execution-scheduler',
          executionAgentId: agent.id,
          planId: planDetail.plan.id
        }
      })
    } catch (err) {
      input.runtimeLogger?.error('execution-scheduler', 'identity-provision-failed', {
        executionAgentId: agent.id,
        planId: planDetail.plan.id,
        error: err instanceof Error ? err.message : String(err)
      })
      await store.updateExecutionAgent({
        id: agent.id,
        status: 'error',
        lastSummary: `Identity provisioning failed: ${err instanceof Error ? err.message : String(err)}`,
        nextRunAt: new Date(Date.now() + agent.intervalSec * 1000).toISOString()
      })
      return
    }

    const run = await store.createExecutionRun({
      planId: planDetail.plan.id,
      executionAgentId: agent.id,
      status: 'running',
      cwd,
      reason: `agentId=${durableAgentId} sessionId=${sessionId}`
    })

    await store.updateExecutionAgent({
      id: agent.id,
      status: 'running',
      lastRunAt: run.startedAt,
      lastSummary: `Started ${agent.family} ${agent.role} run.`,
      nextRunAt: null
    })
    await store.appendExecutionLog({
      runId: run.id,
      stream: 'event',
      message: `Starting ${agent.family}/${agent.role} for plan ${planDetail.plan.title}`
    })
    input.runtimeLogger?.info('execution-scheduler', 'run-started', {
      runId: run.id,
      executionAgentId: agent.id,
      planId: planDetail.plan.id,
      family: agent.family,
      role: agent.role,
      cwd
    })

    const brief = await service.workspaceBrief(planDetail.plan.workspaceId)
    const prompt = buildPrompt(planDetail, agent, brief?.text)
    const onExit = ({ exitCode, signal }: { exitCode: number | null; signal: NodeJS.Signals | null }) => {
      running.delete(agent.id)
      const endedAt = new Date().toISOString()
      const success = (exitCode ?? 1) === 0 && !signal
      persist(() => store.updateExecutionRun({
        id: run.id,
        status: success ? 'completed' : 'failed',
        endedAt,
        exitCode: exitCode ?? null,
        summary: success ? 'Completed successfully.' : `Exited with ${exitCode ?? signal ?? 'unknown'}`
      }))
      persist(() => store.updateExecutionAgent({
        id: agent.id,
        status: success ? 'idle' : 'error',
        lastExitCode: exitCode ?? null,
        lastSummary: success ? 'Last run completed successfully.' : `Last run failed: ${exitCode ?? signal ?? 'unknown'}`,
        nextRunAt: new Date(Date.now() + agent.intervalSec * 1000).toISOString()
      }))
      persist(() => store.appendExecutionLog({
        runId: run.id,
        stream: 'event',
        message: success ? 'Run completed.' : `Run failed: ${exitCode ?? signal ?? 'unknown'}`
      }))
      input.runtimeLogger?.[success ? 'info' : 'warn']('execution-scheduler', 'run-finished', {
        runId: run.id,
        executionAgentId: agent.id,
        planId: planDetail.plan.id,
        exitCode: exitCode ?? undefined,
        signal: signal ?? undefined,
        success
      })
      liveDurableAgents.delete(durableAgentId)
      persist(() => service.unregisterAgentInstanceAsync(durableAgentId).catch((err) => {
        input.runtimeLogger?.warn('execution-scheduler', 'identity-cleanup-failed', {
          executionAgentId: agent.id,
          durableAgentId,
          error: err instanceof Error ? err.message : String(err)
        })
        throw err
      }))
    }

    const launchEnv: Record<string, string> = {
      CODORQ_AGENT_ID: durableAgentId,
      CODORQ_SESSION_ID: sessionId,
      CODORQ_WORKSPACE_ID: planDetail.plan.workspaceId,
      CODORQ_PROJECT_PATH: cwd,
      CODORQ_AGENT_FAMILY: agent.family,
      CODORQ_AGENT_ROLE: agent.role
    }

    const commonLaunchHandlers = {
      cwd,
      prompt,
      env: launchEnv,
      onStdout: (chunk: string) => { persist(() => appendLogChunks(store, run.id, 'stdout', chunk)) },
      onStderr: (chunk: string) => { persist(() => appendLogChunks(store, run.id, 'stderr', chunk)) },
      onExit
    }

    const child =
      agent.family === 'codex'
        ? launchCodexExec({
            ...commonLaunchHandlers,
            model: agent.model,
            profile: agent.profile
          })
        : agent.family === 'claude'
          ? launchClaudeExec({
              ...commonLaunchHandlers,
              model: agent.model
            })
          : agent.family === 'antigravity'
            ? launchAntigravityExec({
                ...commonLaunchHandlers,
                model: agent.model
              })
            : agent.family === 'opencode'
              ? launchOpenCodeExec({
                  ...commonLaunchHandlers,
                  model: agent.model
                })
              : (() => { throw new Error(`Unsupported execution agent family: ${agent.family}`) })()

    running.set(agent.id, child)
    const childClosed = new Promise<void>(resolve => child.once('close', () => resolve()))
    children.set(child, childClosed)
    void childClosed.then(() => children.delete(child))
    await store.updateExecutionRun({ id: run.id, pid: child.pid ?? null })
    input.runtimeLogger?.debug('execution-scheduler', 'child-spawned', {
      runId: run.id,
      executionAgentId: agent.id,
      pid: child.pid ?? undefined
    })
  }

  async function startPlan(planId: string) {
    input.runtimeLogger?.info('execution-scheduler', 'plan-start', { planId })
    return store.schedulePlanStart(planId)
  }

  async function pausePlan(planId: string) {
    const detail = await store.getExecutionPlan(planId)
    if (!detail) throw new Error(`Execution plan not found: ${planId}`)
    await store.updateExecutionPlanStatus(planId, 'paused')
    for (const agent of detail.agents) {
      await store.updateExecutionAgent({ id: agent.id, status: 'paused', nextRunAt: null })
    }
    input.runtimeLogger?.info('execution-scheduler', 'plan-paused', { planId })
    const refreshed = await store.getExecutionPlan(planId)
    return refreshed!
  }

  async function resumePlan(planId: string) {
    const detail = await store.getExecutionPlan(planId)
    if (!detail) throw new Error(`Execution plan not found: ${planId}`)
    await store.updateExecutionPlanStatus(planId, 'running')
    for (let index = 0; index < detail.agents.length; index++) {
      const agent = detail.agents[index]
      await store.updateExecutionAgent({
        id: agent.id,
        status: 'idle',
        nextRunAt: new Date(Date.now() + index * 5_000).toISOString()
      })
    }
    input.runtimeLogger?.info('execution-scheduler', 'plan-resumed', { planId, agentCount: detail.agents.length })
    const refreshed = await store.getExecutionPlan(planId)
    return refreshed!
  }

  async function stopPlan(planId: string) {
    const detail = await store.getExecutionPlan(planId)
    if (!detail) throw new Error(`Execution plan not found: ${planId}`)
    await store.updateExecutionPlanStatus(planId, 'cancelled')
    for (const agent of detail.agents) {
      const child = running.get(agent.id)
      if (child) {
        try { child.kill('SIGTERM') } catch {}
        running.delete(agent.id)
      }
      await store.updateExecutionAgent({ id: agent.id, status: 'stopped', nextRunAt: null })
    }
    input.runtimeLogger?.warn('execution-scheduler', 'plan-stopped', { planId, agentCount: detail.agents.length })
    const refreshed = await store.getExecutionPlan(planId)
    return refreshed!
  }

  async function runAgentNow(executionAgentId: string) {
    const agent = await store.getExecutionAgent(executionAgentId)
    if (!agent) throw new Error(`Execution agent not found: ${executionAgentId}`)
    if (running.has(agent.id)) return
    await store.updateExecutionAgent({
      id: agent.id,
      status: 'idle',
      nextRunAt: new Date().toISOString()
    })
    input.runtimeLogger?.info('execution-scheduler', 'run-now', {
      executionAgentId,
      planId: agent.planId
    })
    await tick()
  }

  return {
    close: () => closing ??= Promise.resolve().then(async () => {
      closed = true
      clearInterval(timer)
      // A launch admitted before close must finish publishing its owned child
      // before we signal or wait for children. No late child escapes ownership.
      await launches.close()
      const childClosures = [...children.values()]
      for (const child of children.keys()) child.kill('SIGTERM')
      await Promise.all(childClosures)
      running.clear()
      for (const hook of exitHooks) hook.dispose()
      exitHooks.length = 0
      await writes.close()
      await service.close()
      if (persistenceFailed) throw new AggregateError([firstPersistenceError], 'execution_shutdown_persistence_failed')
    }),
    startPlan,
    pausePlan,
    resumePlan,
    stopPlan,
    runAgentNow,
    getService: () => service
  }
}

function resolveWorkspaceCwd(workspace: WorkspaceRecord | ExecutionPlanDetail['workspace'] | undefined): string | undefined {
  if (!workspace) return undefined
  return workspace.primaryPath || workspace.paths[0]
}

export function buildPrompt(plan: ExecutionPlanDetail, agent: ExecutionAgentRecord, workspaceBrief?: string): string {
  return [
    `You are running as a scheduled ${agent.family} execution agent for Codorq.`,
    `Workspace id: ${plan.plan.workspaceId}`,
    `Plan title: ${plan.plan.title}`,
    `Task kind: ${plan.plan.taskKind}`,
    `Assigned role: ${agent.role}`,
    plan.plan.spec ? `Execution spec:\n${plan.plan.spec}` : '',
    workspaceBrief ? `Workspace brief:\n${workspaceBrief}` : '',
    'Codorq MCP is your source of truth; do not rely on terminal chat history or guessed SQL for state.',
    'Durable discipline is mandatory: persist all task updates, review findings, or QA results through Codorq tools BEFORE reporting completion.',
    'Load workspace context first, inspect actionable work for your role, act only if action is needed, persist updates through Codorq, and exit cleanly when there is nothing useful to do.',
    roleDirective(agent.role)
  ].filter(Boolean).join('\n\n')
}

export function roleDirective(role: string): string {
  switch (role) {
    case 'lead':
      return 'Lead priority: inspect the plan, blockers, review queue, QA queue, and newly completed work. Release ready work, react to findings and QA failures, and keep execution moving. Standardize major tradeoffs as durable Decision Notes.'
    case 'reviewer':
      return 'Reviewer priority: inspect work waiting for review, create structured findings for EVERY issue (severity/category/detail/fix), and move work to changes_required or ready_for_qa. Do not skip structured findings in favor of prose.'
    case 'qa':
      return 'QA priority: inspect work waiting for QA, run the planned checks, record structured QA results with pass/fail evidence, and move work either to qa_failed or done.'
    default:
      return 'Implementation priority: inspect assigned work and role-matched ready work, take only genuinely ready tasks, implement, test, and move work to ready_for_review with evidence recorded in task metadata.'
  }
}

async function appendLogChunks(
  store: ExecutionStore,
  runId: string,
  stream: 'stdout' | 'stderr',
  chunk: string
) {
  for (const line of chunk.split(/\r?\n/g)) {
    const trimmed = line.trimEnd()
    if (!trimmed) continue
    await store.appendExecutionLog({ runId, stream, message: trimmed })
  }
}
