import { basename } from 'node:path'
import type { AllowedAgent } from '../agents.js'

export interface ResolveTaskListIdInput {
  explicitListId?: string
  workspaceId?: string
  agent?: AllowedAgent
  projectPath?: string
  sessionId?: string
  namespace?: string
  env?: NodeJS.ProcessEnv
}

const AGENT_ENV_KEYS: Record<AllowedAgent, string> = {
  codex: 'CODEX_TASK_LIST_ID',
  claude: 'CLAUDE_CODE_TASK_LIST_ID',
  antigravity: 'ANTIGRAVITY_TASK_LIST_ID',
  opencode: 'OPENCODE_TASK_LIST_ID',
  human: 'HUMAN_TASK_LIST_ID',
  system: 'SYSTEM_TASK_LIST_ID'
}

export function resolveTaskListId(input: ResolveTaskListIdInput): string {
  const namespace = sanitizeNamespace(
    input.namespace || (input.env || process.env).CODORQ_NAMESPACE
  )
  const explicit = normalizeTaskListRef(input.explicitListId, namespace)
  if (explicit) return explicit

  const workspaceId = input.workspaceId || (input.env || process.env).CODORQ_WORKSPACE_ID
  if (workspaceId) {
    const wsId = sanitizeTaskListId(workspaceId)
    if (wsId) return withNamespace(`workspace-${wsId}`, namespace)
  }

  const env = input.env || process.env
  const genericEnv = normalizeTaskListRef(env.CODORQ_TASK_LIST_ID, namespace)
  if (genericEnv) return genericEnv

  if (input.agent) {
    const agentEnv = normalizeTaskListRef(env[AGENT_ENV_KEYS[input.agent]], namespace)
    if (agentEnv) return agentEnv
  }

  const repoScoped = sanitizeRepoName(input.projectPath)
  if (repoScoped) return withNamespace(`repo-${repoScoped}`, namespace)

  const sessionScoped = sanitizeTaskListId(input.sessionId)
  if (sessionScoped) return withNamespace(`session-${sessionScoped}`, namespace)

  return withNamespace('default', namespace)
}

function sanitizeRepoName(projectPath?: string): string {
  if (!projectPath) return ''
  const base = basename(projectPath.trim())
  return sanitizeTaskListId(base)
}

function normalizeTaskListRef(value: string | undefined, defaultNamespace: string): string {
  if (!value) return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const sep = trimmed.indexOf('::')
  if (sep > 0) {
    const rawNamespace = trimmed.slice(0, sep)
    const rawListId = trimmed.slice(sep + 2)
    const namespace = sanitizeNamespace(rawNamespace)
    const listId = sanitizeTaskListId(rawListId)
    if (!listId) return ''
    return `${namespace}::${listId}`
  }
  const listId = sanitizeTaskListId(trimmed)
  if (!listId) return ''
  return withNamespace(listId, defaultNamespace)
}

function sanitizeTaskListId(value?: string): string {
  if (!value) return ''
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
}

function sanitizeNamespace(value?: string): string {
  if (!value) return 'work'
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'work'
}

function withNamespace(listId: string, namespace: string): string {
  if (listId.startsWith(`${namespace}::`)) return listId
  return `${namespace}::${listId}`
}
