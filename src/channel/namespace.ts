export const CHANNEL_GLOBAL_PREFIX = 'global/'
export const CHANNEL_WORKSPACE_PREFIX = 'workspace/'
export const CHANNEL_LEGACY_PRESENCE = 'agents/presence'

export const GLOBAL_TOPICS = [
  'global/announcements',
  'global/system'
] as const

export type ChannelAudience =
  | { type: 'broadcast' }
  | { type: 'agent'; agentId: string }
  | { type: 'role'; role: string }
  | { type: 'here' }

export interface ChannelPostMention {
  audience: ChannelAudience[]
}

export function isGlobalTopic(topic: string): boolean {
  return topic.startsWith(CHANNEL_GLOBAL_PREFIX)
}

export function isWorkspaceTopic(topic: string): boolean {
  return topic.startsWith(CHANNEL_WORKSPACE_PREFIX)
}

export function isLegacyPresenceTopic(topic: string): boolean {
  return topic === CHANNEL_LEGACY_PRESENCE
}

export function parseWorkspaceTopic(topic: string): {
  workspaceId: string
  subtopic: string
} | null {
  if (!isWorkspaceTopic(topic)) return null
  const rest = topic.slice(CHANNEL_WORKSPACE_PREFIX.length)
  const slashIndex = rest.indexOf('/')
  if (slashIndex < 1) return null
  return {
    workspaceId: rest.slice(0, slashIndex),
    subtopic: rest.slice(slashIndex + 1)
  }
}

export function workspaceTopic(workspaceId: string, subtopic: string): string {
  return `${CHANNEL_WORKSPACE_PREFIX}${workspaceId}/${subtopic}`
}

export function validateChannelPost(
  topic: string,
  senderWorkspaceId?: string
): { valid: boolean; reason?: string } {
  if (isLegacyPresenceTopic(topic)) return { valid: true }
  if (isGlobalTopic(topic)) return { valid: true }
  if (isWorkspaceTopic(topic)) {
    const parsed = parseWorkspaceTopic(topic)
    if (!parsed) return { valid: false, reason: 'Malformed workspace topic' }
    if (senderWorkspaceId && parsed.workspaceId !== senderWorkspaceId) {
      return { valid: false, reason: `Cross-workspace post rejected: sender workspace ${senderWorkspaceId} cannot post to ${parsed.workspaceId}` }
    }
    return { valid: true }
  }
  return { valid: false, reason: `Topic must start with "${CHANNEL_GLOBAL_PREFIX}" or "${CHANNEL_WORKSPACE_PREFIX}", or be "${CHANNEL_LEGACY_PRESENCE}"` }
}

const LIST_ID_WORKSPACE_PREFIX = 'workspace-'

export interface ChannelPostAgentTarget {
  type: 'agent'
  agentId: string
  displayName?: string
  liveDeliveryPossible: boolean
}

export type ChannelPostTarget =
  | ChannelPostAgentTarget
  | { type: 'role'; role: string }
  | { type: 'broadcast' }

export interface ChannelPostResolution {
  valid: boolean
  reason?: string
  canonicalWorkspaceId?: string
  target?: ChannelPostTarget
}

export interface ChannelPostResolvers {
  workspaceExists: (workspaceId: string) => Promise<boolean>
  resolveAgent: (workspaceId: string, agentId: string) => Promise<{ displayName?: string; isLive: boolean } | null>
}

/**
 * Extends `validateChannelPost`'s structural check with canonical existence checks: a direct
 * workspace or agent topic is only valid when it resolves to a real, currently-registered
 * workspace/agent, not merely a well-formed string. This is what catches a list id (the internal
 * `<namespace>::workspace-<workspaceId>` key) being reused as a channel topic's workspace segment.
 */
export async function resolveChannelPost(
  topic: string,
  senderWorkspaceId: string | undefined,
  resolvers: ChannelPostResolvers
): Promise<ChannelPostResolution> {
  const structural = validateChannelPost(topic, senderWorkspaceId)
  if (!structural.valid) return structural
  if (isLegacyPresenceTopic(topic) || isGlobalTopic(topic)) {
    return { valid: true, target: { type: 'broadcast' } }
  }
  const parsed = parseWorkspaceTopic(topic)
  if (!parsed) return structural

  if (!(await resolvers.workspaceExists(parsed.workspaceId))) {
    const strippedId = parsed.workspaceId.startsWith(LIST_ID_WORKSPACE_PREFIX)
      ? parsed.workspaceId.slice(LIST_ID_WORKSPACE_PREFIX.length)
      : undefined
    const hint = strippedId && (await resolvers.workspaceExists(strippedId))
      ? ` A workspace named '${strippedId}' exists; '${parsed.workspaceId}' looks like a list id reused as a workspace id.`
      : ''
    return { valid: false, reason: `Unknown workspace '${parsed.workspaceId}' in topic '${topic}'.${hint}` }
  }

  const segments = parsed.subtopic.split('/')
  const [kind, targetId] = segments
  if (kind === 'agent' || kind === 'role') {
    if (segments.length !== 2 || !targetId) {
      return { valid: false, reason: `Malformed ${kind} topic '${topic}': expected exactly "${kind}/<${kind === 'agent' ? 'agentId' : 'role'}>", got ${segments.length} segment(s)` }
    }
    if (kind === 'agent') {
      const agent = await resolvers.resolveAgent(parsed.workspaceId, targetId)
      if (!agent) {
        return { valid: false, reason: `Unknown or expired agent '${targetId}' in workspace '${parsed.workspaceId}'` }
      }
      return {
        valid: true,
        canonicalWorkspaceId: parsed.workspaceId,
        target: { type: 'agent', agentId: targetId, displayName: agent.displayName, liveDeliveryPossible: agent.isLive }
      }
    }
    return { valid: true, canonicalWorkspaceId: parsed.workspaceId, target: { type: 'role', role: targetId } }
  }
  return { valid: true, canonicalWorkspaceId: parsed.workspaceId, target: { type: 'broadcast' } }
}

export function parseAudienceMetadata(
  metadata: Record<string, unknown> | undefined
): ChannelAudience[] {
  if (!metadata) return []
  const raw = metadata.audience
  if (!Array.isArray(raw)) return []
  const result: ChannelAudience[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const typed = entry as Record<string, unknown>
    if (typed.type === 'agent' && typeof typed.agentId === 'string') {
      result.push({ type: 'agent', agentId: typed.agentId })
    } else if (typed.type === 'role' && typeof typed.role === 'string') {
      result.push({ type: 'role', role: typed.role })
    } else if (typed.type === 'here') {
      result.push({ type: 'here' })
    } else if (typed.type === 'broadcast') {
      result.push({ type: 'broadcast' })
    }
  }
  return result
}

export function isMessageRelevantToAgent(
  audience: ChannelAudience[],
  agentId: string,
  agentRoles: string[]
): boolean {
  if (audience.length === 0) return true
  for (const entry of audience) {
    if (entry.type === 'broadcast' || entry.type === 'here') return true
    if (entry.type === 'agent' && entry.agentId === agentId) return true
    if (entry.type === 'role' && agentRoles.includes(entry.role)) return true
  }
  return false
}

export function channelAttentionPriority(
  topic: string,
  audience: ChannelAudience[],
  metadata?: Record<string, unknown>
): number {
  const isInstruction = metadata?.type === 'instruction'
  const hasDirectMention = audience.some((a) => a.type === 'agent')
  if (hasDirectMention) return isInstruction ? -1 : 0
  const hasRoleMention = audience.some((a) => a.type === 'role')
  if (hasRoleMention) return isInstruction ? 0 : 1
  const hasHere = audience.some((a) => a.type === 'here')
  if (hasHere) return 2
  if (isWorkspaceTopic(topic)) return 3
  if (isGlobalTopic(topic)) return 4
  return 5
}
