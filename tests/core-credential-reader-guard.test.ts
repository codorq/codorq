import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryDb } from '../src/db/index.js'
import { createPrivateDirectory, writePrivateCredential } from '../src/core/credentials/private-files.js'
import { partialMemoryConfig } from './support/memory-db.js'

// Every ordinary database open goes through MemoryDb. On an installation that carries a
// core-auth reader marker this build is not a credential-aware reader, so it must refuse
// before any adapter exists: the observable proof is that no SQLite file is created.

function installation() {
  const root = mkdtempSync(join(tmpdir(), 'core-reader-guard-'))
  const dataDir = join(root, 'data')
  createPrivateDirectory(dataDir)
  const dbPath = join(dataDir, 'memory.db')
  return { root, dataDir, dbPath, config: partialMemoryConfig({ dbEngine: 'sqlite', dataDir, dbPath }) }
}

function writeMarker(dataDir: string, marker: Record<string, unknown>): string {
  const authDir = join(dataDir, 'core-auth')
  createPrivateDirectory(authDir)
  const file = join(authDir, 'reader.json')
  writePrivateCredential(file, marker)
  return file
}

// Unsafe files surface as different errors (unsafe file, ELOOP, ENOTDIR); only refusal matters there.
function assertRefusedBeforeDatabase(fixture: ReturnType<typeof installation>, expected: RegExp = /./): void {
  assert.throws(() => new MemoryDb(fixture.config), expected)
  assert.equal(existsSync(fixture.dbPath), false, 'the refused open must not create the database file')
}

test('without a reader marker the ordinary database opens exactly as before', async () => {
  const fixture = installation()
  const db = new MemoryDb(fixture.config)
  try {
    await db.init()
    assert.equal(db.getEngine(), 'sqlite')
    assert.equal(existsSync(fixture.dbPath), true)
  } finally {
    await db.close()
  }
})

test('a required-credential marker refuses before the database is created', () => {
  const fixture = installation()
  writeMarker(fixture.dataDir, { format: 1, minimumReader: 1, requireCredentials: true })
  assertRefusedBeforeDatabase(fixture, /credential_feature_incomplete/)
})

test('a marker that demands a newer reader refuses before the database is created', () => {
  const fixture = installation()
  writeMarker(fixture.dataDir, { format: 1, minimumReader: 2, requireCredentials: false })
  assertRefusedBeforeDatabase(fixture, /credential_feature_incomplete/)
})

test('an unsafe or unreadable marker refuses and is never treated as absent', () => {
  const unsafeMode = installation()
  chmodSync(writeMarker(unsafeMode.dataDir, { format: 1, minimumReader: 1, requireCredentials: false }), 0o644)
  assertRefusedBeforeDatabase(unsafeMode)

  const symlinked = installation()
  const authDir = join(symlinked.dataDir, 'core-auth')
  createPrivateDirectory(authDir)
  const target = join(symlinked.root, 'elsewhere.json')
  writeFileSync(target, JSON.stringify({ format: 1, minimumReader: 1, requireCredentials: false }), { mode: 0o600 })
  symlinkSync(target, join(authDir, 'reader.json'))
  assertRefusedBeforeDatabase(symlinked)

  const notDirectory = installation()
  writeFileSync(join(notDirectory.dataDir, 'core-auth'), '', { mode: 0o600 })
  assertRefusedBeforeDatabase(notDirectory)
})

test('a coexistence marker needs a valid existing host fence', async () => {
  const fixture = installation()
  const hostDir = join(fixture.root, 'host')
  createPrivateDirectory(hostDir)
  const hostFenceFile = join(hostDir, 'generation.json')
  const installationId = 'installation-reader-guard'
  writeMarker(fixture.dataDir, { format: 1, minimumReader: 1, requireCredentials: false, installationId, hostFenceFile })

  assertRefusedBeforeDatabase(fixture, /credential_feature_incomplete/)

  writePrivateCredential(hostFenceFile, { format: 1, minimumReader: 1, installationId, generation: 1, requireCredentials: false, status: 'pending' })
  assertRefusedBeforeDatabase(fixture, /credential_feature_incomplete/)

  writePrivateCredential(hostFenceFile, { format: 1, minimumReader: 1, installationId, generation: 1, requireCredentials: false, status: 'active' })
  const db = new MemoryDb(fixture.config)
  try {
    await db.init()
    assert.equal(existsSync(fixture.dbPath), true)
  } finally {
    await db.close()
  }
})
