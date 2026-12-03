import { IncomingMessage, ServerResponse } from 'node:http'
import { MemoryService } from '../../core/service.js'
import { json } from '../server.js'

export async function handleIdleReportApi(input: {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  service: MemoryService
  namespace: string
}): Promise<void> {
  const { res, url, service } = input

  const workspaceId = url.searchParams.get('workspaceId')
  if (!workspaceId) {
    json(res, 400, { ok: false, error: 'workspaceId is required' })
    return
  }

  try {
    const report = await service.workspaceIdleReport(workspaceId)
    json(res, 200, {
      ok: true,
      report
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    json(res, 500, { ok: false, error: message })
  }
}
