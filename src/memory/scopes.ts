import { z } from 'zod'

export const MEMORY_SCOPES = [
  'global',
  'family',
  'workspace',
  'task',
  'repo',
  'preferences',
  'insights',
  'lessons',
  'session',
  'collaboration'
] as const
export type MemoryScope = (typeof MEMORY_SCOPES)[number]

export const MemoryScopeSchema = z.enum(MEMORY_SCOPES)

const MEMORY_SCOPE_ALIASES: Record<string, MemoryScope> = {
  user: 'preferences'
}

export function normalizeMemoryScope(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value
  }
  const normalized = value.trim().toLowerCase()
  return MEMORY_SCOPE_ALIASES[normalized] ?? normalized
}

export const MemoryScopeInputSchema = z.preprocess(normalizeMemoryScope, MemoryScopeSchema)
