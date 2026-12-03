import { probePaneForRedrive, type AsyncTmuxRunner } from '../terminal/tmux-orchestrator.js'
import type { SchedulerWakeCandidate } from './scheduler-wake.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { TerminalBindingRecord } from './terminal-binding-types.js'

export interface WakeTargetObservations {
  expiresAt: number
  byScope: ReadonlyMap<string, string | null>
}

export function wakeTargetScopeKey(agent: AgentInstanceRecord, binding: TerminalBindingRecord, target: string): string {
  return JSON.stringify([agent.workspaceId, agent.id, agent.sessionId, binding.workspaceId,
    binding.agentId, binding.id, binding.sessionId, binding.status, binding.tmuxSocketPath,
    binding.tmuxPaneId, target])
}

// One finite preselection pass; no timer survives a capture or refreshes this cache.
// The existing delivery path still renews identity, input, turn-lease and hold guards.
export class WakeTargetObservationPass {
  private readonly expiresAt: number
  private readonly captures = new Map<string, Promise<string | null>>()
  private readonly settled = new Map<string, string | null>()
  private readonly queue: Array<() => void> = []
  private active = 0
  private deadlineReached = false

  constructor(private readonly runner: AsyncTmuxRunner, private readonly limits = {
    budgetMs: 750, captureMs: 250, maxTargets: 8, concurrency: 2
  }) {
    this.expiresAt = Date.now() + limits.budgetMs
  }

  isCurrent(): boolean {
    return !this.deadlineReached && Date.now() < this.expiresAt
  }

  async prepare(candidates: readonly SchedulerWakeCandidate[]): Promise<WakeTargetObservations> {
    await Promise.all(candidates.map(candidate => this.inspect(candidate)))
    return { expiresAt: this.deadlineReached ? Math.min(this.expiresAt, Date.now()) : this.expiresAt,
      byScope: new Map(this.settled) }
  }

  private inspect({ agent, binding, target }: SchedulerWakeCandidate): Promise<string | null> {
    if (!binding || !target) return Promise.resolve(null) // headless/manual candidates need no pane
    const key = wakeTargetScopeKey(agent, binding, target)
    const existing = this.captures.get(key)
    if (existing) return existing
    if (this.captures.size >= this.limits.maxTargets || this.deadlineReached || Date.now() >= this.expiresAt) {
      return Promise.resolve('wake_target_pass_budget_exhausted')
    }
    const scopedAgent = { ...agent }
    const scopedBinding = { ...binding }
    const result = new Promise<string | null>(resolve => {
      this.queue.push(() => {
        this.active++
        void this.capture(scopedAgent, scopedBinding, target).then(reason => {
          this.settled.set(key, reason)
          resolve(reason)
        }).finally(() => { this.active--; this.drain() })
      })
    })
    this.captures.set(key, result)
    this.drain()
    return result
  }

  private drain(): void {
    while (this.active < this.limits.concurrency && this.queue.length > 0) this.queue.shift()!()
  }

  private async capture(agent: AgentInstanceRecord, binding: TerminalBindingRecord, target: string): Promise<string | null> {
    if (binding.status !== 'live' || binding.agentId !== agent.id ||
        binding.workspaceId !== agent.workspaceId || !agent.sessionId ||
        binding.sessionId !== agent.sessionId) return 'wake_target_session_unverified'
    const remaining = this.expiresAt - Date.now()
    if (this.deadlineReached || remaining <= 0) return 'wake_target_pass_budget_exhausted'
    const controller = new AbortController()
    const timeoutMs = Math.min(remaining, this.limits.captureMs)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<string>(resolve => {
        timer = setTimeout(() => {
          if (timeoutMs === remaining) this.deadlineReached = true
          controller.abort()
          resolve('wake_target_state_timeout')
        }, timeoutMs)
      })
      // A late custom adapter result cannot mutate settled state after the timeout wins.
      const observed = Promise.resolve().then(() => {
        if (this.deadlineReached || controller.signal.aborted || Date.now() >= this.expiresAt) {
          return { status: 1, stdout: '', stderr: 'observation deadline expired' }
        }
        return this.runner([...(binding.tmuxSocketPath ? ['-S', binding.tmuxSocketPath] : []),
          'capture-pane', '-t', binding.tmuxPaneId || target, '-p', '-e'], { timeoutMs, signal: controller.signal })
      }).then(result => {
        if (controller.signal.aborted || this.deadlineReached || Date.now() >= this.expiresAt ||
            result.status !== 0 || Buffer.byteLength(result.stdout, 'utf8') > 64 * 1024) return 'wake_target_state_unreadable'
        // Existing styling-aware classifier, fed only the captured bytes. No second native read.
        const facts = probePaneForRedrive(target, '', () => result)
        if (!facts.readable) return 'wake_target_state_unreadable'
        if (facts.modal) return 'target_permission_modal'
        if (facts.userInput) return 'user_input_present'
        if (facts.composer === 'queued') return 'target_pending_automated_wake_prompt'
        return facts.busy ? 'target_busy_agent_work_visible' : null
      }).catch(() => 'wake_target_state_unreadable')
      return await Promise.race([observed, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
