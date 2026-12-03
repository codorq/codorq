import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('postgres:init reports the failed stage without printing connection data', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codorq-postgres-init-'))
  try {
    const script = join(directory, 'postgres-init.mjs')
    copyFileSync(join(import.meta.dirname, '../scripts/postgres-init.mjs'), script)
    const pg = join(directory, 'node_modules/pg')
    mkdirSync(pg, { recursive: true })
    writeFileSync(join(pg, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }))
    writeFileSync(join(pg, 'index.js'), `
      class Client {
        constructor({ connectionString }) {
          this.error = new Error(connectionString)
          if (process.env.TEST_PG_FAILURE === 'constructor') throw this.error
        }
        async connect() {
          if (process.env.TEST_PG_FAILURE === 'connect') throw this.error
        }
        async query(sql) {
          if (process.env.TEST_PG_FAILURE === 'inspect' || sql.startsWith('CREATE DATABASE')) {
            throw this.error
          }
          return { rowCount: 0 }
        }
        async end() {}
      }
      export default { Client }
    `)

    const user = 'fixture-db-user'
    const password = 'fixture-db-password'
    const option = 'fixture-db-option'
    const target = `postgres://${user}:${password}@localhost/codorq?application_name=${option}`
    const cases = [
      { failure: 'invalid-url', url: target.replace('localhost', '['), message: 'could not parse CODORQ_PG_URL' },
      { failure: 'invalid-database-encoding', url: target.replace('/codorq?', '/%ZZ?'), message: 'could not parse CODORQ_PG_URL' },
      { failure: 'constructor', url: target, message: 'unexpected error' },
      { failure: 'connect', url: target, message: 'could not connect to maintenance database "postgres"' },
      { failure: 'inspect', url: target, message: 'could not create or inspect the target database' },
      { failure: 'create', url: target, message: 'could not create or inspect the target database' }
    ]

    for (const { failure, url, message } of cases) {
      const result = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: { CODORQ_PG_URL: url, TEST_PG_FAILURE: failure },
        timeout: 5_000
      })
      assert.ifError(result.error)
      assert.equal(result.status, 1, failure)
      assert.ok(result.stderr.includes(`Postgres init failed: ${message}`), failure)
      for (const secret of [user, password, option]) {
        assert.ok(!`${result.stdout}${result.stderr}`.includes(secret), `${failure}: printed connection data`)
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
