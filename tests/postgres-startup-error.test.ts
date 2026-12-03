import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type pg from 'pg'
import { PostgresAdapter } from '../src/db/adapters/postgres.js'
import type { PostgresConfig } from '../src/config.js'
import { partialRecord } from './support/partial-shape.js'

const CREDENTIAL_URL = 'postgres://dbuser:sup3rsecret@dbhost:5433/mydb'

function failingPool(error: unknown): pg.Pool {
  return {
    query: async () => {
      throw error
    },
    connect: async () => {
      throw error
    }
  } as unknown as pg.Pool
}

function adapterWithPool(config: PostgresConfig, pool: pg.Pool): PostgresAdapter {
  const adapter = new PostgresAdapter(config)
  ;(adapter as any).pool = pool
  return adapter
}

function networkError(code: string): NodeJS.ErrnoException {
  const err = new Error(`connect ${code} 127.0.0.1:5433`) as NodeJS.ErrnoException
  err.code = code
  return err
}

test('PostgresAdapter.init wraps an SSL-unsupported failure with CODORQ_PG_SSL guidance and no credentials', async () => {
  const unsupported = new Error('The server does not support SSL connections')
  const adapter = adapterWithPool(
    partialRecord<PostgresConfig>({ url: CREDENTIAL_URL, ssl: true }),
    failingPool(unsupported)
  )

  await assert.rejects(adapter.init(), (err: unknown) => {
    assert.ok(err instanceof Error)
    assert.match(err.message, /Postgres at dbhost:5433 \(database "mydb", ssl=enabled\) does not support SSL connections/)
    assert.match(err.message, /CODORQ_PG_SSL=false/)
    assert.match(err.message, /CODORQ_PG_SSL=true/)
    assert.doesNotMatch(err.message, /sup3rsecret/)
    assert.doesNotMatch(err.message, /dbuser/)
    assert.equal((err as Error & { cause?: unknown }).cause, undefined)
    return true
  })
})

test('PostgresAdapter.init matches the SSL-unsupported text exactly and passes near-misses through', async () => {
  for (const message of [
    'The server does not support SSL connections, retrying',
    'the server does not support ssl connections',
    'SSL connection is required'
  ]) {
    const nearMiss = new Error(message)
    const adapter = adapterWithPool(
      partialRecord<PostgresConfig>({ url: CREDENTIAL_URL, ssl: true }),
      failingPool(nearMiss)
    )
    await assert.rejects(adapter.init(), (err: unknown) => {
      assert.equal(err, nearMiss)
      return true
    })
  }
})

test('PostgresAdapter.init wraps each network failure with actionable, credential-free diagnostics', async () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET']) {
    const original = networkError(code)
    const adapter = adapterWithPool(
      partialRecord<PostgresConfig>({ url: CREDENTIAL_URL, ssl: true }),
      failingPool(original)
    )

    await assert.rejects(adapter.init(), (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /Cannot reach Postgres at dbhost:5433/)
      assert.match(err.message, /database "mydb"/)
      assert.match(err.message, /ssl=enabled/)
      assert.match(err.message, /CODORQ_PG_URL/)
      assert.doesNotMatch(err.message, /sup3rsecret/)
      assert.doesNotMatch(err.message, /CODORQ_PG_SSL=false/)
      assert.equal((err as NodeJS.ErrnoException).code, code)
      assert.equal((err as Error & { cause?: unknown }).cause, undefined)
      return true
    })
  }
})

test('PostgresAdapter.init never copies upstream text from a known-code Error or plain object', async () => {
  const hostileText = `connect ECONNREFUSED ${CREDENTIAL_URL} config={"password":"sup3rsecret"}`
  const hostileError = Object.assign(new Error(hostileText), { code: 'ECONNREFUSED', stack: hostileText })
  const hostileObject = { code: 'ETIMEDOUT', message: hostileText, toString: () => hostileText }

  for (const [hostile, code] of [[hostileError, 'ECONNREFUSED'], [hostileObject, 'ETIMEDOUT']] as const) {
    const adapter = adapterWithPool(
      partialRecord<PostgresConfig>({ url: CREDENTIAL_URL, ssl: true }),
      failingPool(hostile)
    )
    await assert.rejects(adapter.init(), (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.notEqual(err, hostile)
      assert.match(err.message, new RegExp(`Cannot reach Postgres at dbhost:5433 .*\\(${code}\\)`))
      assert.doesNotMatch(err.message, /sup3rsecret/)
      assert.doesNotMatch(err.message, /dbuser/)
      assert.doesNotMatch(err.message, /password/)
      assert.doesNotMatch(String(err.stack), /sup3rsecret/)
      assert.equal((err as NodeJS.ErrnoException).code, code)
      assert.equal((err as Error & { cause?: unknown }).cause, undefined)
      return true
    })
  }
})

test('PostgresAdapter.init leaves non-connection errors unwrapped (regression: 9759cd0c)', async () => {
  const fakePool = {
    query: async (text: string) => {
      if (text.indexOf('information_schema.columns') !== -1) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 1 }
    },
    connect: async () => ({
      query: async (text: string) => {
        if (text.indexOf('information_schema.columns') !== -1) {
          return { rows: [], rowCount: 0 }
        }
        return { rows: [], rowCount: 1 }
      },
      release: () => {}
    })
  } as unknown as pg.Pool

  const adapter = adapterWithPool(partialRecord<PostgresConfig>({ url: 'postgres://localhost/test' }), fakePool)

  await assert.rejects(adapter.init(), /Critical: Required column .* is missing after init\(\)/)
})

test('README, GETTING_STARTED and the generated release QUICK_START agree on the CODORQ_PG_SSL guidance', () => {
  for (const path of ['README.md', 'docs/user/GETTING_STARTED.md', 'scripts/package-release.mjs']) {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
    assert.match(text, /CODORQ_PG_SSL=false/, path)
    assert.match(text, /self-managed\s+local\s+Postgres\s+\(Homebrew,\s+apt,\s+or\s+the\s+Windows\s+installer\)\s+has\s+no\s+TLS\s+certificate/, path)
    assert.match(text, /default[^.]*CODORQ_PG_SSL=true\\?`?\s+for\s+managed/, path)
    assert.match(text, /The\s+server\s+does\s+not\s+support\s+SSL\s+connections/, path)
  }
})
