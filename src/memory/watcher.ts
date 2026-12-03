import { watch, type FSWatcher } from 'node:fs'
import { dirname } from 'node:path'
import type { MemoryService } from '../core/service.js'
import { createAsyncDrain } from '../runtime/shutdown.js'
import { listMarkdownMemoryDocs } from './files.js'

export interface WatchPaths {
  dataDir: string
  memoryDir: string
  longTermMemoryPath: string
}

export interface WatchOptions {
  enabled: boolean
  debounceMs: number
  pollMs?: number
  onSyncError?: (error: unknown) => void
}

export function startMemorySyncWatcher(
  service: MemoryService,
  paths: WatchPaths,
  options: WatchOptions
): { close: () => Promise<void> } {
  if (!options.enabled) {
    return { close: async () => undefined }
  }

  const watchers: FSWatcher[] = []
  let timer: NodeJS.Timeout | undefined
  let pollTimer: NodeJS.Timeout | undefined
  const syncs = createAsyncDrain()
  let closing: Promise<void> | undefined

  const scheduleSync = () => {
    if (closing) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      void syncs.run(async () => {
        await service.syncMarkdownDocs(
          listMarkdownMemoryDocs(paths.dataDir, paths.memoryDir, paths.longTermMemoryPath)
        )
      }).catch(error => {
        if (options.onSyncError) {
          options.onSyncError(error)
        }
      })
    }, options.debounceMs)
  }

  for (const target of [paths.memoryDir, dirname(paths.longTermMemoryPath)]) {
    const recursiveWatcher = tryWatch(target, true, scheduleSync)
    if (recursiveWatcher) {
      watchers.push(recursiveWatcher)
      continue
    }
    const plainWatcher = tryWatch(target, false, scheduleSync)
    if (plainWatcher) {
      watchers.push(plainWatcher)
    }
  }

  if ((options.pollMs ?? 0) > 0) {
    pollTimer = setInterval(() => scheduleSync(), options.pollMs)
  }

  return {
    close: () => closing ??= Promise.resolve().then(async () => {
      if (timer) clearTimeout(timer)
      if (pollTimer) clearInterval(pollTimer)
      for (const watcher of watchers) {
        try {
          watcher.close()
        } catch {
          // Best-effort close.
        }
      }
      await syncs.close()
    })
  }
}

function tryWatch(
  target: string,
  recursive: boolean,
  onEvent: () => void
): FSWatcher | null {
  try {
    const watcher = watch(target, { recursive }, () => onEvent())
    watcher.on('error', () => undefined)
    return watcher
  } catch {
    return null
  }
}
