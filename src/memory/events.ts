import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  PRIVATE_FILE_MODE
} from '../runtime/file-permissions.js'

export interface MemoryEventRecord {
  timestamp: string
  namespace: string
  action: string
  entity: string
  entityId?: string
  actorAgent?: string
  actorAgentId?: string
  projectPath?: string
  sessionId?: string
  metadata?: Record<string, unknown>
}

export interface MemoryEventLogger {
  log: (event: Omit<MemoryEventRecord, 'timestamp'>) => void
}

export function createMemoryEventLogger(
  eventsDir: string,
  defaults?: { namespace?: string }
): MemoryEventLogger {
  ensureEventLogDir(eventsDir)
  return {
    log: (event) => {
      const timestamp = new Date().toISOString()
      const row: MemoryEventRecord = {
        timestamp,
        namespace: event.namespace || defaults?.namespace || 'work',
        action: event.action,
        entity: event.entity,
        entityId: event.entityId,
        actorAgent: event.actorAgent,
        actorAgentId: event.actorAgentId,
        projectPath: event.projectPath,
        sessionId: event.sessionId,
        metadata: event.metadata
      }
      const eventPath = join(eventsDir, `${timestamp.slice(0, 10)}.jsonl`)
      appendFileSync(
        eventPath,
        `${JSON.stringify(row)}\n`,
        { encoding: 'utf-8', mode: PRIVATE_FILE_MODE }
      )
      ensurePrivateFile(eventPath)
    }
  }
}

function ensureEventLogDir(eventsDir: string): void {
  ensurePrivateDirectory(eventsDir)
}
