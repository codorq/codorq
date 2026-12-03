import { CoreAuthError, type CorePrincipal } from './types.js'

export type CoreBriefTool = 'workspace_my_work' | 'workspace_brief_get' | 'agent_brief_get'
export function isCoreBriefTool(name: string): name is CoreBriefTool {
  return name === 'workspace_my_work' || name === 'workspace_brief_get' || name === 'agent_brief_get'
}

// Pure input validation shared by authorization and the leaf. Never strip keys,
// supply defaults, resolve targets or derive identity from the caller's body.
export function assertCoreBriefInput(principal: CorePrincipal, name: CoreBriefTool, args: unknown): asserts args is Record<string, unknown> {
  const deny = (): never => { throw new CoreAuthError('scope_denied') }
  if (!args || typeof args !== 'object' || Array.isArray(args)) deny()
  const input = args as Record<string, unknown>
  const allowed = name === 'workspace_my_work'
    ? ['workspaceId', 'namespace', 'agentId', 'detail', 'includeRecentResults', 'channelLimit', 'cursor']
    : name === 'agent_brief_get' ? ['workspaceId', 'namespace', 'agentId'] : ['workspaceId', 'namespace']
  if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !allowed.includes(key))) deny()
  const actor = principal.actor
  for (const [key, expected] of [['workspaceId', actor.workspaceId], ['namespace', actor.namespace], ['agentId', actor.agentId]]) {
    if (Object.hasOwn(input, key) && input[key] !== expected) deny()
  }
  if (Object.hasOwn(input, 'cursor') && input.cursor !== 'full' ||
    input.detail !== undefined && (typeof input.detail !== 'string' || !['compact', 'full'].includes(input.detail)) ||
    input.includeRecentResults !== undefined && typeof input.includeRecentResults !== 'boolean' ||
    input.channelLimit !== undefined && (typeof input.channelLimit !== 'number' || !Number.isInteger(input.channelLimit) || input.channelLimit < 1 || input.channelLimit > 20)) deny()
}
