import { CoreAuthError, type CorePrincipal, type CredentialTransaction } from './types.js'
import { OwnedCoreMemoryStore } from './owned-memory.js'
import { OwnedCoreCheckpointStore } from './owned-checkpoint.js'
import { stageCoreChannelIntent } from './outbox.js'
import { OwnedCoreChannelStore } from './channel-store.js'
import { readCoreFindingSummary } from './finding-readers.js'
import { readCoreTaskStatusListForMcp } from './task-status-read.js'

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new CoreAuthError('scope_denied')
  return value
}
function limit(value: unknown, fallback: number, maximum: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) throw new CoreAuthError('scope_denied')
  return value
}

// A closed interception layer. Unsafe legacy/global memory APIs must never fall
// through to file readers after a credential-mode ownership failure.
export class OwnedCoreTools {
  private readonly memory = new OwnedCoreMemoryStore()
  private readonly channel = new OwnedCoreChannelStore()
  private readonly checkpoints = new OwnedCoreCheckpointStore()
  handles(name: string, args: Record<string, unknown> = {}): boolean {
    return ['memory_post_status', 'search_memory', 'memory_get', 'channel_post', 'channel_read', 'task_list_by_status', 'capture_checkpoint'].includes(name) ||
      (name === 'review_finding_list' || name === 'qa_result_list') && args.detail !== 'full'
  }

  async execute(tx: CredentialTransaction, principal: CorePrincipal, name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.handles(name, args)) throw new CoreAuthError('scope_denied')
    if (args.workspaceId !== undefined && args.workspaceId !== principal.actor.workspaceId || args.namespace !== undefined && args.namespace !== principal.actor.namespace) throw new CoreAuthError('scope_denied')
    if (name === 'task_list_by_status') return readCoreTaskStatusListForMcp(args)
    if (name === 'review_finding_list' || name === 'qa_result_list') return readCoreFindingSummary(name, args)
    if (name === 'channel_read') return this.channel.read(tx, principal, args)
    if (name === 'capture_checkpoint') {
      // A core checkpoint never carries or acknowledges a pane lifecycle cycle.
      const { checkpoint, detail } = await this.checkpoints.capture(tx, principal, args)
      return { ok: true, perAgentCheckpoint: 'written', checkpointId: checkpoint.recordId, contentHash: checkpoint.contentHash,
        workspaceId: checkpoint.workspaceId, namespace: checkpoint.namespace, agentId: checkpoint.agentId, sessionId: checkpoint.originSessionId,
        updatedAt: checkpoint.updatedAt, ...(detail === 'full' ? { trigger: checkpoint.trigger, checkpoint: checkpoint.payload } : {}) }
    }
    if (name === 'channel_post') {
      if (args.metadata !== undefined && (!args.metadata || typeof args.metadata !== 'object' || Array.isArray(args.metadata))) throw new CoreAuthError('scope_denied')
      return { ok: true, ...await stageCoreChannelIntent(tx, principal, { topic: text(args.topic), message: text(args.message), metadata: args.metadata as Record<string, unknown> | undefined }) }
    }
    if (name === 'memory_post_status') {
      if (args.agent !== principal.actor.family || args.sessionId !== undefined && args.sessionId !== principal.actor.runtimeSessionId) throw new CoreAuthError('scope_denied')
      const status = text(args.status)
      // Tags/source pointers are claims supplied by the model, not authority to
      // promote/read the referenced object. Preserve them as labelled data.
      const hints = { tags: args.tags, topic: args.topic, sourceRef: args.sourceRef, confidence: args.confidence }
      const hasHints = Object.values(hints).some(value => value !== undefined)
      const content = hasHints ? `${status}\n\nUnverified source hints: ${JSON.stringify(hints)}` : status
      const object = await this.memory.capture(tx, principal, { content })
      return { ok: true, path: object.reference, memoryRef: object.reference, contentHash: object.contentHash, workspaceId: object.workspaceId, namespace: object.namespace }
    }
    if (name === 'search_memory') {
      // No projectPath/global-file promotion or unsupported legacy query filter
      // silently broadens this new owned-object search path.
      const supported = new Set(['query', 'limit', 'workspaceId', 'namespace'])
      if (Object.keys(args).some(key => !supported.has(key))) throw new CoreAuthError('scope_denied')
      const results = await this.memory.search(tx, principal, { query: text(args.query), limit: limit(args.limit, 10, 50) })
      return { ok: true, ownership: 'core-workspace', results: results.map(object => ({ path: object.reference, content: object.content.slice(0, 2000), contentHash: object.contentHash, workspaceId: object.workspaceId, namespace: object.namespace })) }
    }
    const object = await this.memory.get(tx, principal, text(args.path))
    const lines = object.content.split('\n')
    const start = limit(args.startLine, 1, Math.max(lines.length, 1))
    const end = limit(args.endLine, lines.length, Math.max(lines.length, 1))
    if (end < start) throw new CoreAuthError('scope_denied')
    return { path: object.reference, content: lines.slice(start - 1, end).join('\n'), startLine: start, endLine: end, totalLines: lines.length, contentHash: object.contentHash, workspaceId: object.workspaceId, namespace: object.namespace }
  }
}
