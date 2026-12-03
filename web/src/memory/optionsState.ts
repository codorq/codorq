import type { MemoryOptionsResponse } from '../types'

export type MemoryOptionsLoad = {
  options: MemoryOptionsResponse | null
  error: string
}

/** Keep a failed filter discovery distinct from an empty options response. */
export async function loadMemoryOptions(source: () => Promise<MemoryOptionsResponse>): Promise<MemoryOptionsLoad> {
  try {
    return { options: await source(), error: '' }
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : String(reason ?? '')
    return { options: null, error: message || 'Memory filter options could not be loaded.' }
  }
}

export function isCurrentMemoryOptionsRequest(requestVersion: number, currentVersion: number): boolean {
  return requestVersion === currentVersion
}
