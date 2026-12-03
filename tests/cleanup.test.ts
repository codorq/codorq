import { test } from 'node:test'
import * as assert from 'node:assert'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { cleanupRuntimeArtifacts } from '../src/core/cleanup.js'
import type { MemoryConfig } from '../src/config.js'

test('cleanupRuntimeArtifacts: dry-run does not delete files but logs correctly', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-cleanup-test-'))
  
  try {
    const payloadDir = join(baseDir, 'payload-cache')
    mkdirSync(payloadDir, { recursive: true })
    
    // Create an old file
    const oldFile = join(payloadDir, 'old.json')
    writeFileSync(oldFile, '{}')
    const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(oldFile, oldTime, oldTime)
    
    // Create a new file
    const newFile = join(payloadDir, 'new.json')
    writeFileSync(newFile, '{}')

    const mockConfig = {
      dataDir: baseDir,
      events: { dir: join(baseDir, 'events') },
      logging: { dir: join(baseDir, 'logs') },
      cleanup: {
        tmpChatsDays: 14,
        tmpToolOutputsDays: 14,
        payloadCacheDays: 30,
        channelEventsDays: 30,
        diagnosticBundlesDays: 30
      }
    } as unknown as MemoryConfig

    const result = await cleanupRuntimeArtifacts(mockConfig, true)
    
    assert.strictEqual(result.scannedFiles >= 2, true)
    assert.strictEqual(result.deletedFiles, 1) // In dry run it counts as "deleted"
    
    // But files still exist
    assert.strictEqual(statSync(oldFile).isFile(), true)
    assert.strictEqual(statSync(newFile).isFile(), true)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('cleanupRuntimeArtifacts: actually deletes expired files', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-cleanup-test-'))
  
  try {
    const payloadDir = join(baseDir, 'payload-cache')
    mkdirSync(payloadDir, { recursive: true })
    
    const oldFile = join(payloadDir, 'old.json')
    writeFileSync(oldFile, '{}')
    const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(oldFile, oldTime, oldTime)
    
    const newFile = join(payloadDir, 'new.json')
    writeFileSync(newFile, '{}')

    const mockConfig = {
      dataDir: baseDir,
      events: { dir: join(baseDir, 'events') },
      logging: { dir: join(baseDir, 'logs') },
      cleanup: {
        tmpChatsDays: 14,
        tmpToolOutputsDays: 14,
        payloadCacheDays: 30,
        channelEventsDays: 30,
        diagnosticBundlesDays: 30
      }
    } as unknown as MemoryConfig

    const result = await cleanupRuntimeArtifacts(mockConfig, false)
    
    assert.strictEqual(result.deletedFiles, 1)
    
    // Old file should be gone
    let oldExists = true
    try { statSync(oldFile) } catch { oldExists = false }
    assert.strictEqual(oldExists, false)

    // New file should remain
    assert.strictEqual(statSync(newFile).isFile(), true)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('cleanupRuntimeArtifacts: ignores files not matching pattern for specific folders', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-cleanup-test-'))
  
  try {
    const logsDir = join(baseDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    
    // This is old but wrong extension, shouldn't be deleted
    const oldMdFile = join(logsDir, 'old.md')
    writeFileSync(oldMdFile, 'test')
    const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(oldMdFile, oldTime, oldTime)
    
    // This is old and right extension, should be deleted
    const oldLogFile = join(logsDir, 'old.log')
    writeFileSync(oldLogFile, '{}')
    utimesSync(oldLogFile, oldTime, oldTime)

    const mockConfig = {
      dataDir: baseDir,
      events: { dir: join(baseDir, 'events') },
      logging: { dir: logsDir },
      cleanup: {
        tmpChatsDays: 14,
        tmpToolOutputsDays: 14,
        payloadCacheDays: 30,
        channelEventsDays: 30,
        diagnosticBundlesDays: 30
      }
    } as unknown as MemoryConfig

    const result = await cleanupRuntimeArtifacts(mockConfig, false)
    
    assert.strictEqual(result.deletedFiles, 1)
    
    // MD file should still exist
    assert.strictEqual(statSync(oldMdFile).isFile(), true)

  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('cleanupRuntimeArtifacts: deletes oldest files when max size is exceeded', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'codorq-cleanup-test-size-'))
  
  try {
    const payloadDir = join(baseDir, 'payload-cache')
    mkdirSync(payloadDir, { recursive: true })
    
    // Create an older file (within TTL but older)
    const olderFile = join(payloadDir, 'older.json')
    writeFileSync(olderFile, 'A'.repeat(1024 * 10)) // 10KB
    const olderTime = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000)
    utimesSync(olderFile, olderTime, olderTime)
    
    // Create a newer file (within TTL but newer)
    const newerFile = join(payloadDir, 'newer.json')
    writeFileSync(newerFile, 'B'.repeat(1024 * 10)) // 10KB
    const newerTime = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000)
    utimesSync(newerFile, newerTime, newerTime)

    const mockConfig = {
      dataDir: baseDir,
      events: { dir: join(baseDir, 'events') },
      logging: { dir: join(baseDir, 'logs') },
      cleanup: {
        tmpChatsDays: 14,
        tmpToolOutputsDays: 14,
        payloadCacheDays: 30, // Not expired
        channelEventsDays: 30,
        diagnosticBundlesDays: 30,
        maxSizePayloadCacheBytes: 15 * 1024 // 15KB max size, so one of the 10KB files must be deleted
      }
    } as unknown as MemoryConfig

    const result = await cleanupRuntimeArtifacts(mockConfig, false)
    
    // 2 files scanned, 1 deleted due to size cap
    assert.strictEqual(result.deletedFiles, 1)
    
    // Older file should be gone
    let olderExists = true
    try { statSync(olderFile) } catch { olderExists = false }
    assert.strictEqual(olderExists, false)

    // Newer file should remain
    assert.strictEqual(statSync(newerFile).isFile(), true)
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})
