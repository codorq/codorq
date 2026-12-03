import { execFile } from 'node:child_process'
import { liveEventBus, type LiveEvent } from '../core/event-bus.js'
import type { AttentionSeverity } from '../core/attention.js'
import type { OperatorActionRecord } from '../core/service.js'

export type NotificationBackendName = 'macos' | 'terminal-bell' | 'stdout' | 'slack'

export interface Notification {
  title: string
  body: string
  severity: AttentionSeverity
  dedupeKey: string
  workspaceId?: string
  actions?: Array<{ label: string; url?: string }>
  skipBackends?: NotificationBackendName[]
}

export interface NotificationBackend {
  name: NotificationBackendName
  available(): boolean
  send(notification: Notification): void
}

// ── Backends ──────────────────────────────────────────────────────────────────

function sanitizeForAppleScript(s: string): string {
  return s.replace(/[\r\n\t]/g, ' ').replace(/"/g, "'").slice(0, 200)
}

class MacOsNotificationBackend implements NotificationBackend {
  readonly name: NotificationBackendName = 'macos'

  available(): boolean {
    return process.platform === 'darwin'
  }

  send(n: Notification): void {
    const sound = n.severity === 'critical' || n.severity === 'high' ? 'Funk' : 'Glass'
    const script = `display notification "${sanitizeForAppleScript(n.body)}" with title "${sanitizeForAppleScript(n.title)}" sound name "${sound}"`
    execFile('osascript', ['-e', script], () => {})
  }
}

class TerminalBellBackend implements NotificationBackend {
  readonly name: NotificationBackendName = 'terminal-bell'

  available(): boolean {
    return Boolean((process.stderr as NodeJS.WriteStream).isTTY)
  }

  send(_n: Notification): void {
    process.stderr.write('\a')
  }
}

class StdoutBackend implements NotificationBackend {
  readonly name: NotificationBackendName = 'stdout'

  available(): boolean {
    return true
  }

  send(n: Notification): void {
    const ts = new Date().toISOString()
    process.stderr.write(`[codorq:notify] [${n.severity}] ${n.title} — ${n.body} (${ts})\n`)
  }
}

export interface SlackNotificationConfig {
  enabled: boolean
  webhookUrl?: string
  channel?: string
  dryRun?: boolean
}

function sanitizeForSlack(s: string): string {
  return s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200)
}

class SlackNotificationBackend implements NotificationBackend {
  readonly name: NotificationBackendName = 'slack'

  constructor(private readonly config: SlackNotificationConfig) {}

  available(): boolean {
    return this.config.enabled && (this.config.dryRun === true || Boolean(this.config.webhookUrl))
  }

  send(n: Notification): void {
    const text = [
      `*${sanitizeForSlack(n.title)}*`,
      sanitizeForSlack(n.body),
      n.actions?.length
        ? n.actions.map((action) => action.url ? `<${action.url}|${sanitizeForSlack(action.label)}>` : sanitizeForSlack(action.label)).join(' | ')
        : undefined
    ].filter(Boolean).join('\n')
    const payload: Record<string, unknown> = { text }
    if (this.config.channel) payload.channel = this.config.channel
    if (this.config.dryRun) {
      process.stderr.write(`[codorq:notify:slack:dry-run] ${JSON.stringify(payload)}\n`)
      return
    }
    if (!this.config.webhookUrl) return
    void fetch(this.config.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(() => {})
  }
}

const BACKEND_REGISTRY: Record<NotificationBackendName, NotificationBackend> = {
  'macos': new MacOsNotificationBackend(),
  'terminal-bell': new TerminalBellBackend(),
  'stdout': new StdoutBackend(),
  'slack': new SlackNotificationBackend({ enabled: false })
}

// ── Dispatcher ────────────────────────────────────────────────────────────────

const NOTIFY_ON_STATUS = new Set([
  'blocked',
  'ready_for_review',
  'ready_for_qa',
  'qa_failed',
  'changes_required',
  'waiting_for_human'
])

const STATUS_SEVERITY: Record<string, AttentionSeverity> = {
  blocked: 'high',
  ready_for_review: 'medium',
  ready_for_qa: 'low',
  qa_failed: 'high',
  changes_required: 'medium',
  waiting_for_human: 'critical'
}

const SEVERITY_ORDER: Record<AttentionSeverity, number> = {
  critical: 4, high: 3, medium: 2, low: 1
}

export interface NotificationDispatcherOptions {
  backends: NotificationBackendName[]
  throttleMs: number
  minSeverity: AttentionSeverity
  humanActionDelayMs?: number
  openUrl?: string
  slack?: SlackNotificationConfig
}

export class NotificationDispatcher {
  private readonly backends: NotificationBackend[]
  private readonly sent = new Map<string, number>()
  private readonly pendingHumanAction = new Map<string, NodeJS.Timeout>()
  private unsubscribe: (() => void) | null = null

  constructor(
    private readonly opts: NotificationDispatcherOptions,
    backends?: NotificationBackend[]
  ) {
    this.backends = (backends ?? opts.backends.map(name => name === 'slack'
      ? new SlackNotificationBackend(opts.slack || { enabled: false })
      : BACKEND_REGISTRY[name]
    ))
      .filter(b => b?.available())
  }

  start(): void {
    if (this.unsubscribe) return
    this.unsubscribe = liveEventBus.subscribe((event) => this.handleEvent(event))
  }

  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
    for (const timer of this.pendingHumanAction.values()) {
      clearTimeout(timer)
    }
    this.pendingHumanAction.clear()
  }

  dispatch(n: Notification): void {
    if (SEVERITY_ORDER[n.severity] < SEVERITY_ORDER[this.opts.minSeverity]) return
    const now = Date.now()
    const last = this.sent.get(n.dedupeKey)
    if (last && now - last < this.opts.throttleMs) return
    this.sent.set(n.dedupeKey, now)
    const skipped = new Set(n.skipBackends || [])
    for (const b of this.backends) {
      if (skipped.has(b.name)) continue
      b.send(n)
    }
  }

  handleEvent(event: LiveEvent): void {
    const p = event.payload as Record<string, unknown>
    switch (event.type) {
      case 'context.reminder': {
        if (typeof p.cycleId !== 'string' || typeof p.remindedAt !== 'string') return
        this.dispatch({
          title: typeof p.title === 'string' ? p.title : 'Manual context reset pending',
          body: typeof p.message === 'string' ? p.message : 'The operator still owns the reset.',
          severity: p.hard === true ? 'high' : 'medium',
          dedupeKey: `context.reminder:${p.cycleId}:${p.remindedAt}`,
          workspaceId: event.workspaceId
        })
        break
      }
      case 'lead.wake_unacknowledged': {
        if (typeof p.agentId !== 'string' || typeof p.deliveryStartedAt !== 'number') return
        const lead = typeof p.displayName === 'string' ? p.displayName : p.agentId
        const pane = typeof p.target === 'string' ? p.target : 'unknown pane'
        const minutes = typeof p.pendingSec === 'number' ? Math.floor(p.pendingSec / 60) : undefined
        this.dispatch({
          title: `Lead wake unacknowledged: ${lead}`,
          body: `Lead ${lead} (${pane}) has not acknowledged its redelivered wake for ${minutes ?? '?'} min; lead wakes stay suppressed until a verified check-in.`,
          severity: 'high',
          dedupeKey: `lead.wake_unacknowledged:${p.agentId}:${p.deliveryStartedAt}`,
          workspaceId: event.workspaceId
        })
        break
      }
      case 'agent.status_changed': {
        const metadata = p.metadata as Record<string, unknown> | undefined
        const state = typeof metadata?.activityState === 'string' ? metadata.activityState : undefined
        if (typeof metadata?.waitingForHumanApprovalId === 'string') return

        const agentId = typeof p.agentId === 'string' ? p.agentId : 'unknown'
        const pendingKey = `agent.waiting_for_human:${event.workspaceId || 'global'}:${agentId}`
        if (state !== 'waiting_for_human') {
          const pending = this.pendingHumanAction.get(pendingKey)
          if (pending) {
            clearTimeout(pending)
            this.pendingHumanAction.delete(pendingKey)
          }
          return
        }

        const displayName = typeof p.displayName === 'string' ? p.displayName : agentId
        const reason = typeof metadata?.waitingForHumanReason === 'string' ? metadata.waitingForHumanReason : 'Agent is waiting for operator input'
        const send = () => {
          this.pendingHumanAction.delete(pendingKey)
          this.dispatch({
            title: `Agent Waiting: ${displayName}`,
            body: redactNotificationText(reason).slice(0, 160),
            severity: 'critical',
            dedupeKey: `agent.waiting_for_human:${agentId}:${reason.slice(0, 40)}`,
            workspaceId: event.workspaceId,
            actions: this.opts.openUrl ? [{ label: 'Open Codorq', url: this.opts.openUrl }] : undefined
          })
        }

        if (this.pendingHumanAction.has(pendingKey)) return
        const delayMs = Math.max(0, this.opts.humanActionDelayMs ?? 0)
        if (delayMs === 0) {
          send()
        } else {
          this.pendingHumanAction.set(pendingKey, setTimeout(send, delayMs))
        }
        break
      }
      case 'approval.created': {
        const approvalId = typeof p.approvalId === 'string' ? p.approvalId : undefined
        if (!approvalId) return
        const metadata = p.metadata as Record<string, unknown> | undefined
        const operatorNotification = metadata?.operatorNotification as Record<string, unknown> | undefined
        const requestType = typeof p.requestType === 'string' ? p.requestType : 'approval'
        const description = typeof p.description === 'string' ? p.description : 'Operator approval is required'
        const agentId = typeof p.agentId === 'string' ? p.agentId : 'unknown'
        const pendingKey = `approval.required:${event.workspaceId || 'global'}:${approvalId}`

        if (this.pendingHumanAction.has(pendingKey)) return
        const send = () => {
          this.pendingHumanAction.delete(pendingKey)
          this.dispatch({
            title: `Approval Required: ${requestType}`,
            body: `${redactNotificationText(description).slice(0, 160)} (${agentId})`,
            severity: 'critical',
            dedupeKey: pendingKey,
            workspaceId: event.workspaceId,
            skipBackends: ['slack'],
            actions: this.opts.openUrl ? [{ label: 'Open Codorq', url: this.opts.openUrl }] : undefined
          })
        }
        const configuredDelay = typeof operatorNotification?.delayMs === 'number'
          ? operatorNotification.delayMs
          : this.opts.humanActionDelayMs
        const delayMs = Math.max(0, configuredDelay ?? 0)
        if (delayMs === 0) {
          send()
        } else {
          this.pendingHumanAction.set(pendingKey, setTimeout(send, delayMs))
        }
        break
      }
      case 'approval.resolved': {
        const approvalId = typeof p.approvalId === 'string' ? p.approvalId : undefined
        if (!approvalId) return
        const pendingKey = `approval.required:${event.workspaceId || 'global'}:${approvalId}`
        const pending = this.pendingHumanAction.get(pendingKey)
        if (pending) {
          clearTimeout(pending)
          this.pendingHumanAction.delete(pendingKey)
        }
        break
      }
      case 'task.transition': {
        const to = typeof p.to === 'string' ? p.to : undefined
        if (!to || !NOTIFY_ON_STATUS.has(to)) return
        const taskId = typeof p.taskId === 'string' ? p.taskId : 'unknown'
        const title = typeof p.title === 'string' ? p.title : taskId
        const severity = STATUS_SEVERITY[to] ?? 'medium'
        this.dispatch({
          title: `Task: ${to.replace(/_/g, ' ')}`,
          body: title.slice(0, 80),
          severity,
          dedupeKey: `task.transition:${taskId}:${to}`,
          workspaceId: event.workspaceId
        })
        break
      }
      case 'channel.posted': {
        const topic = typeof p.topic === 'string' ? p.topic : ''
        const isOperatorTopic = /\/lead$|\/instructions$/.test(topic)
        const sender = typeof p.sender === 'string' ? p.sender : ''
        if (!isOperatorTopic || sender === 'codorq' || !sender) return
        const message = typeof p.message === 'string' ? p.message : ''
        const metadata = isRecord(p.metadata)
        if (isTransientInternalFailureNotice(message, metadata)) return
        this.dispatch({
          title: `Channel: ${sender}`,
          body: message.slice(0, 100),
          severity: 'medium',
          dedupeKey: `channel.posted:${topic}:${sender}:${message.slice(0, 40)}`,
          workspaceId: event.workspaceId
        })
        break
      }
    }
  }
}

const TRANSIENT_FAILURE_KINDS = new Set([
  'build_failure',
  'command_failure',
  'internal_failure',
  'lint_failure',
  'test_failure',
  'transient_failure',
  'validation_failure'
])

const ACTIVE_TASK_STATUSES = new Set([
  'in_progress',
  'review_in_progress',
  'qa_in_progress'
])

const ACTIVE_PHASES = new Set([
  'implementation',
  'implementing',
  'validation',
  'validating',
  'testing',
  'running checks',
  'fixing'
])

function isTransientInternalFailureNotice(message: string, metadata: Record<string, unknown> | undefined): boolean {
  if (!metadata) return false
  if (metadata.operatorAttention === true || metadata.notifyOperator === true) return false
  if (metadata.operatorAttention === false || metadata.notifyOperator === false) return true

  const kind = readLowerString(metadata.kind)
  const isFailureKind = Boolean(kind && TRANSIENT_FAILURE_KINDS.has(kind))
  const looksLikeFailure = /\b(test|tests|lint|typecheck|build|check|checks)\b.{0,40}\b(fail|failed|failure|error|errors)\b/i.test(message)
  if (!isFailureKind && !looksLikeFailure) return false

  const status =
    readLowerString(metadata.taskStatus) ||
    readLowerString(metadata.status) ||
    readLowerString(metadata.taskState)
  const phase = readLowerString(metadata.phase)
  const final = metadata.final === true || metadata.durableFailure === true

  return !final && (
    (status ? ACTIVE_TASK_STATUSES.has(status) : false) ||
    (phase ? ACTIVE_PHASES.has(phase) : false)
  )
}

function isRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readLowerString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.trim().toLowerCase()
    : undefined
}

export function createNotificationDispatcher(opts: NotificationDispatcherOptions): NotificationDispatcher {
  return new NotificationDispatcher(opts)
}

export function redactNotificationText(input: string): string {
  return input
    .replace(/(xox[baprs]-)[A-Za-z0-9-]+/g, '$1[redacted]')
    .replace(/(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1[redacted]')
    .replace(/(api[_-]?key\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/(token\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
}

export interface OperatorSlackNotificationConfig extends SlackNotificationConfig {
  openUrl?: string
}

export function buildOperatorSlackNotificationPayload(
  action: OperatorActionRecord,
  config: OperatorSlackNotificationConfig = { enabled: false }
): Record<string, unknown> {
  const title = action.taskTitle || action.description
  const lines = [
    '*Codorq operator action required*',
    `Workspace: ${sanitizeForSlack(action.workspaceTitle || action.workspaceId)}`,
    `Agent: ${sanitizeForSlack(action.agentDisplayName || action.agentId)}`,
    `Task: ${sanitizeForSlack(title)}`,
    `Reason: ${sanitizeForSlack(redactNotificationText(action.reason))}`,
    'Review sensitive commands before approving.'
  ]
  if (config.openUrl) {
    lines.push(`Open Codorq: ${config.openUrl}`)
  }
  lines.push('Actions: approve or deny in Codorq. Typed approval is used when supported; terminal input is fallback only.')
  const payload: Record<string, unknown> = { text: lines.join('\n') }
  if (config.channel) payload.channel = config.channel
  return payload
}

export async function sendOperatorSlackNotification(
  action: OperatorActionRecord,
  config: OperatorSlackNotificationConfig
): Promise<{ ok: boolean; error?: string }> {
  const payload = buildOperatorSlackNotificationPayload(action, config)
  if (config.dryRun) {
    process.stderr.write(`[codorq:operator:slack:dry-run] ${JSON.stringify(payload)}\n`)
    return { ok: true }
  }
  if (!config.enabled) return { ok: false, error: 'Slack notifications disabled' }
  if (!config.webhookUrl) return { ok: false, error: 'Slack webhook URL is not configured' }
  try {
    const response = await fetch(config.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    })
    if (!response.ok) return { ok: false, error: `Slack webhook returned ${response.status}` }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
