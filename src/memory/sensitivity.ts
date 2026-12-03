export const MEMORY_SENSITIVITIES = ['public', 'private', 'confidential'] as const
export type MemorySensitivity = (typeof MEMORY_SENSITIVITIES)[number]

export function normalizeSensitivity(
  raw: string | undefined,
  fallback: MemorySensitivity = 'private'
): MemorySensitivity {
  const lowered = raw?.trim().toLowerCase()
  if (lowered === 'public' || lowered === 'private' || lowered === 'confidential') {
    return lowered
  }
  return fallback
}

export function sensitivityRank(value: MemorySensitivity): number {
  switch (value) {
    case 'public':
      return 0
    case 'private':
      return 1
    case 'confidential':
      return 2
    default:
      return 1
  }
}

export function maxSensitivity(
  current: MemorySensitivity,
  next: MemorySensitivity
): MemorySensitivity {
  return sensitivityRank(next) > sensitivityRank(current) ? next : current
}

export function allowedSensitivities(
  max: MemorySensitivity
): MemorySensitivity[] {
  switch (max) {
    case 'public':
      return ['public']
    case 'private':
      return ['public', 'private']
    case 'confidential':
      return ['public', 'private', 'confidential']
    default:
      return ['public', 'private']
  }
}

export function allowsSensitivity(
  value: MemorySensitivity,
  max: MemorySensitivity
): boolean {
  return sensitivityRank(value) <= sensitivityRank(max)
}
