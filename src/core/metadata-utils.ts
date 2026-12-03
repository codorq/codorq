import { AGENT_ROLES, type AgentRole } from '../agents.js'

export function readStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
}

export function normalizeAgentRoles(value: unknown): AgentRole[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is AgentRole => typeof entry === 'string' && AGENT_ROLES.includes(entry as AgentRole))
    : []
}

export function readBooleanFlag(value: unknown): boolean | undefined {
  if (value === true) return true
  if (value === false) return false
  if (typeof value === 'string') {
    if (value === 'true') return true
    if (value === 'false') return false
  }
  return undefined
}

export function parseJsonObject(input: string | null): Record<string, unknown> | undefined {
  if (!input) return undefined
  try {
    const parsed = JSON.parse(input)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return undefined
  }
  return undefined
}

export function isStaleTimestamp(timestamp: string | undefined, ttlMs = 10 * 60 * 1000): boolean {
  if (!timestamp) return true
  const parsed = Date.parse(timestamp)
  if (!Number.isFinite(parsed)) return true
  return Date.now() - parsed > ttlMs
}

export function parseJsonArray(input: string | null): unknown[] {
  if (!input) return []
  try {
    const parsed = JSON.parse(input)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  return String(error)
}
