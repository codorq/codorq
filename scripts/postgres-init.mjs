#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import pg from 'pg'

const { Client } = pg

const targetUrl = process.env.CODORQ_PG_URL || 'postgres://localhost:5432/codorq'

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`
}

function fail(message) {
  console.error(`Postgres init failed: ${message}`)
  console.error('')
  console.error('Check that PostgreSQL is installed, running, and that CODORQ_PG_URL has a user with permission to create or access the target database.')
  process.exit(1)
}

async function main() {
  let adminUrl
  let targetDatabase
  try {
    adminUrl = new URL(targetUrl)
    targetDatabase = decodeURIComponent(adminUrl.pathname.replace(/^\//, '') || 'codorq')
  } catch {
    fail('could not parse CODORQ_PG_URL')
  }
  const adminDatabase = targetDatabase === 'postgres' ? 'template1' : 'postgres'
  adminUrl.pathname = `/${adminDatabase}`

  const adminClient = new Client({ connectionString: adminUrl.toString() })
  try {
    await adminClient.connect()
  } catch {
    fail(`could not connect to maintenance database "${adminDatabase}"`)
  }

  try {
    const exists = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [targetDatabase])
    if (exists.rowCount === 0) {
      await adminClient.query(`CREATE DATABASE ${quoteIdentifier(targetDatabase)}`)
      console.log(`Created Postgres database "${targetDatabase}".`)
    } else {
      console.log(`Postgres database "${targetDatabase}" already exists.`)
    }
  } catch {
    fail('could not create or inspect the target database')
  } finally {
    await adminClient.end().catch(() => {})
  }

  console.log('Applying Codorq database migrations...')
  const migration = spawnSync(process.execPath, ['dist/index.js', 'db-migrate'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      CODORQ_PG_URL: targetUrl
    }
  })
  if (migration.status !== 0) {
    process.exit(migration.status || 1)
  }
  console.log('Postgres is ready for Codorq.')
}

main().catch(() => fail('unexpected error'))
