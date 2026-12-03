import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, symlink, realpath, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { openSetupTarget, readSetupJournal } from '../src/setup/postgres.js'

// Separate admission only: the QA actor must own an entire disposable PG instance and its private output root.
// No fallback to developer/live PG settings. The fixture leaves DBs and files for the admitted owner's teardown.
const admitted = process.env.CODORQ_SETUP_TEST_PG_DISPOSABLE === 'owned-disposable-instance'
function config(database: string) {
  const port = Number(process.env.CODORQ_SETUP_TEST_PG_PORT)
  assert.ok(admitted && Number.isInteger(port) && port > 1024 && port !== 5432 && port < 65536)
  return { host: '127.0.0.1', port, user: 'codorq_fixture', password: 'fixture-only-not-a-secret', database, schema: 'public', ssl: false }
}
async function root() { return mkdtemp(join(await realpath(tmpdir()), 'codorq-setup-pg-owned-')) }
const name = (suffix: string) => `setup_${process.pid}_${Date.now()}_${suffix}`

test('private journal refuses malformed, foreign, public-permission and symlink state', async () => {
  const dir = await root()
  const path = join(dir, 'journal.json')
  const target = 'a'.repeat(64)
  const journal = { format: 1, target, nonce: '12345678-1234-1234-1234-123456789abc' }
  await writeFile(path, JSON.stringify(journal), { mode: 0o600 })
  assert.deepEqual(await readSetupJournal(path, target), journal)
  await assert.rejects(() => readSetupJournal(path, 'b'.repeat(64)))
  await writeFile(path, '{')
  await assert.rejects(() => readSetupJournal(path, target))
  const link = join(dir, 'link.json'); await symlink(path, link)
  await assert.rejects(() => readSetupJournal(link, target))
  const publicFile = join(dir, 'public.json')
  await writeFile(publicFile, JSON.stringify(journal), { mode: 0o644 })
  await chmod(publicFile, 0o644)
  await assert.rejects(() => readSetupJournal(publicFile, target))
  // Retained for the QA evidence collector, including failure state; no broad cleanup.
})
test('isolated PG: durable owned partial retry, lock exclusion, migration readback and record-last', { skip: !admitted }, async t => {
  const dir = await root(); const cfg = config(name('retry'))
  const first = await openSetupTarget(cfg, dir, true)
  try {
    assert.equal(first.mode, 'fresh')
    await assert.rejects(() => openSetupTarget(cfg, dir, true))
    await first.create()
    await assert.rejects(() => readFile(join(dir, 'installation-state.json')))
  } finally { await first.close() }
  const retry = await openSetupTarget(cfg, dir, true)
  try {
    assert.equal(retry.mode, 'resume')
    await retry.create(); await retry.initialize(); await retry.verifyMigrations()
    await assert.rejects(() => readFile(join(dir, 'installation-state.json')))
    await retry.finish('0.5.0')
  } finally { await retry.close() }
  const before = await readFile(join(dir, 'installation-state.json'), 'utf8')
  const completed = await openSetupTarget(cfg, dir, true)
  try { assert.equal(completed.mode, 'existing'); await completed.verifyCompleted('0.5.0'); await assert.rejects(() => completed.create()) }
  finally { await completed.close() }
  assert.equal(await readFile(join(dir, 'installation-state.json'), 'utf8'), before)
  t.diagnostic(`Retained owned fixture root: ${dir}; database: ${cfg.database}`)
})
test('isolated PG: foreign schema is status-only and journal mismatch refuses retry', { skip: !admitted }, async t => {
  const dir = await root(); const cfg = config(name('foreign'))
  const first = await openSetupTarget(cfg, dir, true)
  try { await first.create() } finally { await first.close() }
  const client = new pg.Client(cfg)
  await client.connect()
  try { await client.query("UPDATE codorq_setup_attempt_v1 SET nonce='foreign'") } finally { await client.end() }
  await assert.rejects(() => openSetupTarget(cfg, dir, true))
  await assert.rejects(() => readFile(join(dir, 'installation-state.json')))
  t.diagnostic(`Retained refused fixture root: ${dir}; database: ${cfg.database}`)
})

test('isolated PG: explicit inspection of foreign schema is read-only and never claims it', { skip: !admitted }, async t => {
  const dir = await root(); const cfg = config(name('schema'))
  const maintenance = new pg.Client({ ...cfg, database: 'postgres' })
  await maintenance.connect()
  try { await maintenance.query(`CREATE DATABASE "${cfg.database}"`) } finally { await maintenance.end() }
  const client = new pg.Client(cfg); await client.connect()
  try { await client.query('CREATE TABLE foreign_fixture (id integer)') } finally { await client.end() }
  const inspection = await openSetupTarget(cfg, dir, false)
  try { assert.equal(inspection.mode, 'existing'); await assert.rejects(() => inspection.create()) }
  finally { await inspection.close() }
  await assert.rejects(() => readFile(join(dir, 'installation-state.json')))
  t.diagnostic(`Retained foreign-schema fixture root: ${dir}; database: ${cfg.database}`)
})
test('isolated PG: interrupted unmarked creation is refused even with a private journal', { skip: !admitted }, async t => {
  const dir = await root(); const cfg = config(name('unmarked'))
  const owned = await openSetupTarget(cfg, dir, true)
  try { await owned.create() } finally { await owned.close() }
  const client = new pg.Client(cfg); await client.connect()
  try { await client.query('DROP TABLE codorq_setup_attempt_v1') } finally { await client.end() }
  await assert.rejects(() => openSetupTarget(cfg, dir, true))
  await assert.rejects(() => readFile(join(dir, 'installation-state.json')))
  t.diagnostic(`Retained unmarked fixture root: ${dir}; database: ${cfg.database}`)
})
