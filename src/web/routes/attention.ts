import { IncomingMessage, ServerResponse } from 'node:http'
import { MemoryService } from '../../core/service.js'
import { computeAttention, AttentionQuery } from '../../core/attention.js'
import { json } from '../server.js'

export async function handleAttentionApi(input: {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  service: MemoryService
  namespace: string
}): Promise<void> {
  const { res, url, service, namespace } = input
  
  const query: AttentionQuery = {
    workspaceId: url.searchParams.get('workspaceId') || undefined,
    namespace: url.searchParams.get('namespace') || namespace,
    minSeverity: (url.searchParams.get('minSeverity') as any) || undefined
  }
  
  try {
    const result = await computeAttention({ service }, query)
    json(res, 200, {
      ok: true,
      ...result
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    json(res, 500, { ok: false, error: message })
  }
}
