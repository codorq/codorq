import { readdirSync, statSync, unlinkSync, rmdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { MemoryConfig } from '../config.js'

export interface CleanupResult {
  deletedFiles: number
  deletedBytes: number
  scannedFiles: number
  errors: number
  log: string[]
}

export async function cleanupRuntimeArtifacts(config: MemoryConfig, dryRun: boolean): Promise<CleanupResult> {
  const result: CleanupResult = {
    deletedFiles: 0,
    deletedBytes: 0,
    scannedFiles: 0,
    errors: 0,
    log: []
  }

  const now = Date.now()

  const deleteIfExpired = (filePath: string, maxAgeDays: number, isDir = false) => {
    try {
      const stat = statSync(filePath)
      result.scannedFiles++
      const ageDays = (now - stat.mtimeMs) / (1000 * 60 * 60 * 24)
      
      if (ageDays > maxAgeDays) {
        if (!dryRun) {
          if (isDir) {
            // we only delete empty directories or recursively if safe
            rmdirSync(filePath)
          } else {
            unlinkSync(filePath)
          }
        }
        result.deletedFiles++
        result.deletedBytes += stat.size
        result.log.push(`[${dryRun ? 'DRY-RUN' : 'DELETED'}] ${filePath} (age: ${ageDays.toFixed(1)} days)`)
      }
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        result.errors++
        result.log.push(`[ERROR] Failed to process ${filePath}: ${err.message}`)
      }
    }
  }

  const cleanDirectory = (dir: string, maxAgeDays: number, maxSizeBytes?: number, pattern?: RegExp) => {
    if (!existsSync(dir)) return
    try {
      let totalSize = 0
      const allFiles: { path: string, size: number, mtimeMs: number }[] = []

      const processDir = (currentDir: string) => {
        const entries = readdirSync(currentDir, { withFileTypes: true })
        for (const entry of entries) {
          const fullPath = join(currentDir, entry.name)
          if (entry.isDirectory()) {
            processDir(fullPath)
            // Try to delete empty directories
            deleteIfExpired(fullPath, maxAgeDays, true)
          } else if (entry.isFile()) {
            if (!pattern || pattern.test(entry.name)) {
              deleteIfExpired(fullPath, maxAgeDays)
              
              // Only consider files that still exist after expiry check
              if (existsSync(fullPath)) {
                const stat = statSync(fullPath)
                totalSize += stat.size
                allFiles.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs })
              }
            }
          }
        }
      }
      
      processDir(dir)

      if (maxSizeBytes && totalSize > maxSizeBytes) {
        result.log.push(`Directory ${dir} exceeds max size (${(totalSize / 1024 / 1024).toFixed(2)} MB > ${(maxSizeBytes / 1024 / 1024).toFixed(2)} MB). Culling oldest files...`)
        allFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
        for (const file of allFiles) {
          if (totalSize <= maxSizeBytes) break
          if (!dryRun) {
            unlinkSync(file.path)
          }
          result.deletedFiles++
          result.deletedBytes += file.size
          totalSize -= file.size
          result.log.push(`[${dryRun ? 'DRY-RUN' : 'DELETED'}] ${file.path} (size capped)`)
        }
      }
    } catch (err: any) {
      result.errors++
      result.log.push(`[ERROR] Failed to read directory ${dir}: ${err.message}`)
    }
  }

  // 1. Antigravity/Gemini tmp chats
  const agyChatsDir = join(homedir(), '.gemini', 'tmp', 'codorq', 'chats')
  result.log.push(`Scanning ${agyChatsDir}...`)
  cleanDirectory(agyChatsDir, config.cleanup.tmpChatsDays, config.cleanup.maxSizeChatsBytes)

  // 2. Antigravity/Gemini tmp tool-outputs
  const agyToolOutputsDir = join(homedir(), '.gemini', 'tmp', 'codorq', 'tool-outputs')
  result.log.push(`Scanning ${agyToolOutputsDir}...`)
  cleanDirectory(agyToolOutputsDir, config.cleanup.tmpToolOutputsDays, config.cleanup.maxSizeToolOutputsBytes)

  // 3. Payload caches
  const payloadCacheDir1 = join(config.dataDir, 'payload-cache')
  const payloadCacheDir2 = join(config.dataDir, '.codorq', 'payload-cache') // Fallback for the bug
  result.log.push(`Scanning payload caches...`)
  cleanDirectory(payloadCacheDir1, config.cleanup.payloadCacheDays, config.cleanup.maxSizePayloadCacheBytes)
  cleanDirectory(payloadCacheDir2, config.cleanup.payloadCacheDays, config.cleanup.maxSizePayloadCacheBytes)

  // 4. Channel events (disposable cache)
  const channelEventsDir = join(config.dataDir, 'channel-events')
  result.log.push(`Scanning ${channelEventsDir}...`)
  cleanDirectory(channelEventsDir, config.cleanup.channelEventsDays, config.cleanup.maxSizeChannelEventsBytes, /\.json$/)

  // 5. Diagnostics bundles
  const diagnosticsDir = join(config.dataDir, 'diagnostics')
  result.log.push(`Scanning ${diagnosticsDir}...`)
  cleanDirectory(diagnosticsDir, config.cleanup.diagnosticBundlesDays, config.cleanup.maxSizeDiagnosticsBytes, /\.(json|md)$/)
  
  // 6. Old runtime logs
  const logsDir = config.logging.dir
  result.log.push(`Scanning ${logsDir}...`)
  cleanDirectory(logsDir, config.cleanup.channelEventsDays, config.cleanup.maxSizeLogsBytes, /\.log$/)

  return result
}
