process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestMemoryDb } from './support/memory-db.js'

const postgresOverrides = () => ({
  dbEngine: 'postgres' as const,
  postgres: {
    host: 'localhost',
    port: 5432,
    database: 'codorq-test',
    user: process.env.CODORQ_PG_USER
  }
})

test('real Postgres fixtures isolate distinct test-file configs and preserve reopen state', async () => {
  const firstConfig = postgresOverrides()
  const secondConfig = postgresOverrides()
  const first = await createTestMemoryDb(firstConfig)
  const second = await createTestMemoryDb(secondConfig)
  const firstPool = first.getAdapter().requirePostgres()
  const secondPool = second.getAdapter().requirePostgres()

  const firstSchema = (await firstPool.query('SELECT current_schema() AS schema')).rows[0].schema
  const secondSchema = (await secondPool.query('SELECT current_schema() AS schema')).rows[0].schema
  assert.match(firstSchema, /^codorq_test_[0-9]+_[a-f0-9]{32}$/)
  assert.match(secondSchema, /^codorq_test_[0-9]+_[a-f0-9]{32}$/)
  assert.notEqual(firstSchema, secondSchema)

  await firstPool.query(
    "INSERT INTO schema_meta(key, value) VALUES ('isolation-probe', 'first') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
  )
  await secondPool.query(
    "INSERT INTO schema_meta(key, value) VALUES ('isolation-probe', 'second') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
  )
  assert.equal((await firstPool.query("SELECT value FROM schema_meta WHERE key = 'isolation-probe'")).rows[0].value, 'first')
  assert.equal((await secondPool.query("SELECT value FROM schema_meta WHERE key = 'isolation-probe'")).rows[0].value, 'second')

  await first.close()
  await second.close()

  const reopened = await createTestMemoryDb(firstConfig)
  const reopenedPool = reopened.getAdapter().requirePostgres()
  assert.equal((await reopenedPool.query('SELECT current_schema() AS schema')).rows[0].schema, firstSchema)
  assert.equal((await reopenedPool.query("SELECT value FROM schema_meta WHERE key = 'isolation-probe'")).rows[0].value, 'first')
  await reopened.close()
})
