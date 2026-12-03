import {
  buildCheckinInjectionPlan,
  type CheckinInjectionBinding,
  type CheckinInjectionDecision,
  type CheckinInjectionOptions,
  type CheckinInjectionPlan
} from './checkin-injector.js'

export interface CheckinInjectionRunInput {
  workspaceId: string
  agentIds: ReadonlyArray<string>
  prompt: string
  dryRun: boolean
  options?: Partial<CheckinInjectionOptions>
}

export interface CheckinInjectionRunDeps {
  listBindings: (workspaceId: string) => Promise<ReadonlyArray<CheckinInjectionBinding>>
  getLastTaskActivityAt: (agentId: string) => Promise<string | null | undefined>
  sendKeys: (target: string, input: string, enter: boolean) => Promise<void>
  recordEvent: (event: CheckinInjectionEvent) => Promise<void>
  lastInjectionStore: LastInjectionStore
  now: () => number
}

export interface LastInjectionStore {
  get(workspaceId: string, agentId: string): string | null | undefined
  set(workspaceId: string, agentId: string, isoTimestamp: string): void
}

export interface CheckinInjectionEvent {
  workspaceId: string
  agentId: string
  prompt: string
  decision: CheckinInjectionDecision
  injectedAt: string
  dryRun: boolean
  injected?: boolean
  injectionError?: string
}

export interface CheckinInjectionExecutionResult {
  agentId: string
  decision: CheckinInjectionDecision
  injected: boolean
  injectionError?: string
  injectedAt?: string
}

export interface CheckinInjectionRunResult {
  workspaceId: string
  prompt: string
  dryRun: boolean
  plan: CheckinInjectionPlan
  results: CheckinInjectionExecutionResult[]
  injectedCount: number
  errorCount: number
}

export interface CheckinInjectionTaskActivitySource {
  status?: string
  updatedAt?: string | null
  metadata?: Record<string, unknown>
}

const TERMINAL_TASK_STATUSES = new Set(['done', 'cancelled'])

export function getLatestTaskActivityAtForAgent(
  tasks: ReadonlyArray<CheckinInjectionTaskActivitySource>,
  agentId: string
): string | null {
  let latestMs = Number.NEGATIVE_INFINITY
  let latestIso: string | null = null

  for (const task of tasks) {
    if (task.status && TERMINAL_TASK_STATUSES.has(task.status)) continue
    if (!isAssignedToAgent(task.metadata, agentId)) continue

    const execution = readObject(task.metadata?.execution)
    const candidates = [
      readString(execution?.lastActivityAt),
      readString(execution?.firstWorkEvidenceAt),
      readString(task.metadata?.lastActivityAt),
      readString(task.metadata?.activityUpdatedAt),
      task.updatedAt ?? null
    ]

    for (const candidate of candidates) {
      if (!candidate) continue
      const ms = Date.parse(candidate)
      if (!Number.isFinite(ms)) continue
      if (ms > latestMs) {
        latestMs = ms
        latestIso = candidate
      }
    }
  }

  return latestIso
}

export async function runCheckinInjection(
  input: CheckinInjectionRunInput,
  deps: CheckinInjectionRunDeps
): Promise<CheckinInjectionRunResult> {
  if (!input.workspaceId.trim()) throw new Error('workspaceId is required')
  if (!input.prompt) throw new Error('prompt is required')
  if (input.agentIds.length === 0) throw new Error('agentIds must include at least one agent')

  const allBindings = await deps.listBindings(input.workspaceId)
  const bindingsGroupedByAgentId = new Map<string, CheckinInjectionBinding[]>()
  for (const binding of allBindings) {
    const list = bindingsGroupedByAgentId.get(binding.agentId)
    if (list) list.push(binding)
    else bindingsGroupedByAgentId.set(binding.agentId, [binding])
  }

  const bindingsByAgentId = new Map<string, CheckinInjectionBinding>()
  const ambiguousAgentDetails = new Map<string, string>()
  for (const [agentId, list] of bindingsGroupedByAgentId) {
    const liveBindings = list.filter(binding => binding.status === 'live')
    if (liveBindings.length === 1) {
      bindingsByAgentId.set(agentId, liveBindings[0])
    } else if (liveBindings.length > 1) {
      ambiguousAgentDetails.set(agentId, buildAmbiguousBindingDetail(agentId, liveBindings))
    } else if (list.length === 1) {
      bindingsByAgentId.set(agentId, list[0])
    } else if (list.length > 1) {
      ambiguousAgentDetails.set(agentId, buildAmbiguousBindingDetail(agentId, list))
    }
  }

  const lastTaskActivityByAgentId = new Map<string, string | null | undefined>()
  const lastInjectionByAgentId = new Map<string, string | null | undefined>()
  for (const agentId of input.agentIds) {
    const lastActivity = await deps.getLastTaskActivityAt(agentId)
    lastTaskActivityByAgentId.set(agentId, lastActivity ?? null)
    lastInjectionByAgentId.set(agentId, deps.lastInjectionStore.get(input.workspaceId, agentId) ?? null)
  }

  const now = deps.now()
  const plan = buildCheckinInjectionPlan({
    agentIds: input.agentIds,
    bindingsByAgentId,
    lastTaskActivityByAgentId,
    lastInjectionByAgentId,
    ambiguousAgentDetails,
    now,
    options: input.options
  })

  const results: CheckinInjectionExecutionResult[] = []
  let injectedCount = 0
  let errorCount = 0
  const injectedAtIso = new Date(now).toISOString()

  for (const decision of plan.decisions) {
    if (!decision.ok) {
      await deps.recordEvent({
        workspaceId: input.workspaceId,
        agentId: decision.agentId,
        prompt: input.prompt,
        decision,
        injectedAt: injectedAtIso,
        dryRun: input.dryRun
      })
      results.push({ agentId: decision.agentId, decision, injected: false })
      continue
    }
    if (input.dryRun) {
      await deps.recordEvent({
        workspaceId: input.workspaceId,
        agentId: decision.agentId,
        prompt: input.prompt,
        decision,
        injectedAt: injectedAtIso,
        dryRun: true
      })
      results.push({ agentId: decision.agentId, decision, injected: false })
      continue
    }
    try {
      await deps.sendKeys(decision.target, input.prompt, true)
      deps.lastInjectionStore.set(input.workspaceId, decision.agentId, injectedAtIso)
      await deps.recordEvent({
        workspaceId: input.workspaceId,
        agentId: decision.agentId,
        prompt: input.prompt,
        decision,
        injectedAt: injectedAtIso,
        dryRun: false,
        injected: true
      })
      results.push({ agentId: decision.agentId, decision, injected: true, injectedAt: injectedAtIso })
      injectedCount += 1
    } catch (err) {
      errorCount += 1
      const message = err instanceof Error ? err.message : String(err)
      await deps.recordEvent({
        workspaceId: input.workspaceId,
        agentId: decision.agentId,
        prompt: input.prompt,
        decision,
        injectedAt: injectedAtIso,
        dryRun: false,
        injected: false,
        injectionError: message
      })
      results.push({ agentId: decision.agentId, decision, injected: false, injectionError: message })
    }
  }

  return {
    workspaceId: input.workspaceId,
    prompt: input.prompt,
    dryRun: input.dryRun,
    plan,
    results,
    injectedCount,
    errorCount
  }
}

function buildAmbiguousBindingDetail(agentId: string, list: ReadonlyArray<CheckinInjectionBinding>): string {
  const candidates = list.map(b => `${formatBindingTarget(b)}[status=${b.status}]`).join(', ')
  return `Multiple terminal bindings recorded for agent ${agentId} (${list.length}): ${candidates}. Refusing injection until the duplicate bindings are resolved.`
}

function formatBindingTarget(binding: CheckinInjectionBinding): string {
  const session = binding.tmuxSessionName ?? '?'
  const window = binding.tmuxWindowIndex ?? '?'
  const pane = binding.tmuxPaneIndex ?? '?'
  return `${session}:${window}.${pane}`
}

function isAssignedToAgent(metadata: Record<string, unknown> | undefined, agentId: string): boolean {
  if (readString(metadata?.assignedAgentId) === agentId) return true
  const routing = readObject(metadata?.routing)
  return readString(routing?.assignedAgentId) === agentId
}

function readObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

export function createInMemoryLastInjectionStore(): LastInjectionStore {
  const store = new Map<string, string>()
  const key = (workspaceId: string, agentId: string) => `${workspaceId}::${agentId}`
  return {
    get(workspaceId, agentId) {
      return store.get(key(workspaceId, agentId))
    },
    set(workspaceId, agentId, isoTimestamp) {
      store.set(key(workspaceId, agentId), isoTimestamp)
    }
  }
}
