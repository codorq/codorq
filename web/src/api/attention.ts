import { fetchJson } from '../utils.js'
import type { AttentionResponse, AttentionSeverity } from '../cockpit/types.js'

export interface GetAttentionOptions {
  workspaceId?: string
  namespace?: string
  minSeverity?: AttentionSeverity
}

export async function getAttention(options: GetAttentionOptions = {}): Promise<AttentionResponse> {
  const params = new URLSearchParams()
  if (options.workspaceId) params.append('workspaceId', options.workspaceId)
  if (options.namespace) params.append('namespace', options.namespace)
  if (options.minSeverity) params.append('minSeverity', options.minSeverity)
  
  const query = params.toString()
  return fetchJson<AttentionResponse>(`/api/attention${query ? `?${query}` : ''}`)
}
