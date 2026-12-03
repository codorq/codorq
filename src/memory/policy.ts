export const MEMORY_POLICIES = ['default', 'strict', 'wide'] as const
export type MemoryPolicy = (typeof MEMORY_POLICIES)[number]

export function normalizePolicy(raw: string | undefined): MemoryPolicy {
  const lowered = raw?.trim().toLowerCase()
  if (lowered === 'strict') return 'strict'
  if (lowered === 'wide') return 'wide'
  return 'default'
}
