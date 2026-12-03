import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'

const root = process.cwd()
const distEntry = join(root, 'dist', 'index.js')
const srcEntry = join(root, 'src', 'index.ts')
const cliArgs = existsSync(distEntry)
  ? [distEntry]
  : ['--import', 'tsx', srcEntry]

test('memory-note command works when database is locked', () => {
  const dataDir = join(tmpdir(), `codorq-test-locks-${Date.now()}`)
  const dbPath = join(dataDir, 'memory.db')
  const memoryDir = join(dataDir, 'memory')
  const longTermMemoryPath = join(dataDir, 'MEMORY.md')
  
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(memoryDir, { recursive: true })
  writeFileSync(longTermMemoryPath, '# Memory\n', 'utf-8')

  // Create and lock the DB
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.exec('CREATE TABLE IF NOT EXISTS test (id INTEGER PRIMARY KEY)')
  db.exec('BEGIN EXCLUSIVE')
  
  try {
    const result = spawnSync(process.execPath, [
      ...cliArgs,
      'memory-note',
      '--note', 'test lock',
      '--agent', 'antigravity',
      '--scope', 'session'
    ], {
      env: {
        ...process.env,
        CODORQ_DIR: dataDir
      },
      encoding: 'utf-8'
    })

    assert.equal(result.status, 0, `Command failed: ${result.stderr}`)
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.ok, true)
    assert.ok(existsSync(parsed.dailyPath), `File does not exist: ${parsed.dailyPath}`)
  } finally {
    db.exec('ROLLBACK')
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
