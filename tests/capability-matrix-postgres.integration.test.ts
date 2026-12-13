import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'
import { backfillCapabilityMatrixAsync, resolveCapabilityTierAsync, FALLBACK_CAPABILITY_TIER } from '../src/db/capability.js'
import { createTestMemoryDb } from './support/memory-db.js'

const postgres = { host: 'localhost', port: 5432, database: 'codorq-test', ssl: false }
const CODEX_PICKER_MODELS = [
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra',
  'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5'
]

test('postgres: Hydrogen and Haiku backfill keep exact overrides, retired rows and all existing catalog data', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const pool = db.getAdapter().requirePostgres()
    const newRows = [['antigravity', 'gemini-4-hydrogen', 6], ['claude', 'claude-haiku-5-5', 3]] as const
    for (const [family, model, tier] of newRows) {
      assert.equal(await resolveCapabilityTierAsync(family, model, pool), tier)
    }
    const snapshot = async () => (await pool.query('SELECT * FROM agent_capabilities ORDER BY family, model')).rows
    const unrelated = (rows: Array<{ family: string; model: string }>) =>
      rows.filter(row => !newRows.some(([family, model]) => row.family === family && row.model === model))
    const original = unrelated(await snapshot())
    for (const [family, model] of newRows) {
      await pool.query('DELETE FROM agent_capabilities WHERE family = $1 AND model = $2', [family, model])
    }
    await backfillCapabilityMatrixAsync(pool)
    await backfillCapabilityMatrixAsync(pool)
    assert.deepEqual(unrelated(await snapshot()), original)
    for (const [family, model, tier] of newRows) {
      assert.equal(await resolveCapabilityTierAsync(family, model, pool), tier)
      const count = await pool.query('SELECT COUNT(*) AS n FROM agent_capabilities WHERE family = $1 AND model = $2', [family, model])
      assert.equal(Number(count.rows[0].n), 1)
    }
    for (const model of ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (Medium)']) {
      assert.equal(await resolveCapabilityTierAsync('antigravity', model, pool), 6, model)
    }
    for (const model of ['gemini-4-hydrogen-preview', 'gemini-4-hydrogenic', 'gemini-5-hydrogen']) {
      assert.equal(await resolveCapabilityTierAsync('antigravity', model, pool), FALLBACK_CAPABILITY_TIER, model)
    }
    await pool.query("UPDATE agent_capabilities SET capability_tier = 2, notes = 'operator base' WHERE family = 'antigravity' AND model = 'gemini-4-hydrogen'")
    await pool.query(`INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
      VALUES ('operator-hydrogen-medium', 'antigravity', 'gemini-4-hydrogen-medium', 4, 'active', 'operator exact', NOW(), NOW())`)
    const edited = await snapshot()
    await backfillCapabilityMatrixAsync(pool)
    assert.deepEqual(await snapshot(), edited)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'gemini-4-hydrogen-medium', pool), 4)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'Gemini 4 Hydrogen (High)', pool), 2)
    for (const [family, model] of newRows) {
      await pool.query("UPDATE agent_capabilities SET status = 'retired', retired_at = NOW(), notes = 'operator retired' WHERE family = $1 AND model = $2", [family, model])
    }
    const retired = await snapshot()
    await backfillCapabilityMatrixAsync(pool)
    await backfillCapabilityMatrixAsync(pool)
    assert.deepEqual(await snapshot(), retired)
  } finally {
    await db.close()
  }
})

test('postgres: named Antigravity Orchestrator uses the planner tier and retains explicit overrides', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const pool = db.getAdapter().requirePostgres()
    const stockNotes = 'Argon planner with Hydrogen executor in the CLI. Provisional operator calibration. Separate Pro Argon-limit accounting for this pair is unverified. Antigravity Google AI quota bucket: Gemini Models.'
    const oldCarbonNote = 'AA Intelligence Index 60 at high. Provisional operator calibration. Available on Ultra and Enterprise. Gemini group placement is operator inference because Carbon is absent from the observed Pro quota page. Reserved for complexity-5 work or explicit lead/operator selection. Antigravity Google AI quota bucket: Gemini Models.'
    const carbonNote = () => pool.query("SELECT notes FROM agent_capabilities WHERE family = 'antigravity' AND model = 'gemini-4-carbon'").then(result => result.rows[0]?.notes)
    const setCarbonNote = (manual: number) => pool.query(
      "UPDATE agent_capabilities SET notes = $1, manual_override = $2 WHERE family = 'antigravity' AND model = 'gemini-4-carbon'",
      [oldCarbonNote, manual]
    )
    await setCarbonNote(0)
    await pool.query(`
      INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at, manual_override)
      VALUES ('legacy-argon', 'antigravity', 'gemini-pro-orchestrator-argon', 5, 'active', $1, NOW(), NOW(), 0),
             ('operator-carbon', 'antigravity', 'gemini-pro-orchestrator', 2, 'active', 'Operator override', NOW(), NOW(), 1)
    `, [stockNotes])
    await backfillCapabilityMatrixAsync(pool)
    assert.match(await carbonNote(), /operator account on 23 November 2026/)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'Orchestrator (Argon)', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'Orchestrator (Carbon)', pool), 2)
    await pool.query("UPDATE agent_capabilities SET capability_tier = 4 WHERE family = 'antigravity' AND model = 'gemini-4-argon'")
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'gemini-pro-orchestrator-g1-pro', pool), 4)
    const getLegacyRow = async () => (await pool.query("SELECT status, retired_at FROM agent_capabilities WHERE id = 'legacy-argon'")).rows[0]
    const retired = await getLegacyRow()
    assert.equal(retired?.status, 'retired')
    await setCarbonNote(1)
    await backfillCapabilityMatrixAsync(pool)
    assert.deepEqual(await getLegacyRow(), retired)
    assert.equal(await carbonNote(), oldCarbonNote)
  } finally {
    await db.close()
  }
})

async function postgresDb(t: TestContext) {
  const probe = new pg.Pool({ ...postgres, connectionTimeoutMillis: 2000 })
  try {
    await probe.query('SELECT 1')
  } catch (error) {
    const errors = error instanceof AggregateError ? error.errors : [error]
    if (errors.length > 0 && errors.every((entry) => ['ECONNREFUSED', 'ENOTFOUND', '3D000'].includes(entry?.code))) {
      t.skip('requires reachable localhost:5432 PostgreSQL with a codorq-test database')
      return null
    }
    throw error
  } finally {
    await probe.end()
  }
  return createTestMemoryDb({ dbEngine: 'postgres', postgres })
}

test('postgres: a fresh database seeds every model in the current Codex picker', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const pool = db.getAdapter().requirePostgres()
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-sonnet-5-5', pool), 4)
    await pool.query("DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-sonnet-5-5'")
    await backfillCapabilityMatrixAsync(pool)
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-sonnet-5-5', pool), 4)
    await pool.query("UPDATE agent_capabilities SET capability_tier = 5 WHERE family = 'claude' AND model = 'claude-sonnet-5-5'")
    await backfillCapabilityMatrixAsync(pool)
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-sonnet-5-5', pool), 5)
    const result = await pool.query<{ model: string }>(
      `SELECT model FROM agent_capabilities WHERE family = 'codex' AND status = 'active'`
    )
    const models = new Set(result.rows.map((row) => row.model))
    assert.deepEqual(CODEX_PICKER_MODELS.filter((model) => !models.has(model)), [])
    assert.equal(models.has('gpt-5.6-lun'), false)
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-6-sol', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('codex', 'GPT-6-SOL/high', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('codex', 'GPT-5.6-SOL (ultracode)', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('codex', 'GPT-6.1-Sol medium', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-5.6-sol-unrelated', pool), FALLBACK_CAPABILITY_TIER)
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-6.1-sol-preview', pool), FALLBACK_CAPABILITY_TIER)
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-6-luna', pool), 4)
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-5.6-luna', pool), 4)
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-sonnet-5-5', pool), 5, 'the operator override established above must survive picker checks')
  } finally {
    await db.close()
  }
})

test('postgres: backfill adds the missing Codex rows, keeps operator edits and carries the misspelled Luna row onto gpt-5.6-luna', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const pool = db.getAdapter().requirePostgres()
    await pool.query(
      `DELETE FROM agent_capabilities WHERE family = 'codex' AND model IN ('gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna')`
    )
    await pool.query(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-sonnet-5-5'`)
    await pool.query(
      `INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
       VALUES ('legacy-lun', 'codex', 'gpt-5.6-lun', 2, 'active', 'operator note', NOW(), NOW())
       ON CONFLICT (family, model) DO UPDATE SET capability_tier = 2, notes = 'operator note'`
    )
    await pool.query(
      `UPDATE agent_capabilities SET capability_tier = 5, notes = 'operator override' WHERE family = 'codex' AND model = 'gpt-6-astra'`
    )

    await backfillCapabilityMatrixAsync(pool)
    await backfillCapabilityMatrixAsync(pool)

    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-6-sol', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-6.1-sol', pool), 6)
    const gpt62 = await pool.query<{ model: string; tier: number }>(
      `SELECT model, capability_tier as tier FROM agent_capabilities
       WHERE family = 'codex' AND model IN ('gpt-6.2-sol', 'gpt-6.2-astra') AND status = 'active' ORDER BY model`
    )
    assert.deepEqual(gpt62.rows, [{ model: 'gpt-6.2-astra', tier: 6 }, { model: 'gpt-6.2-sol', tier: 6 }])
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-6-luna', pool), 4)
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-5.6-luna', pool), 2, 'the operator tier on the misspelled row carries over')
    assert.equal(await resolveCapabilityTierAsync('codex', 'gpt-5.6-lun', pool), FALLBACK_CAPABILITY_TIER, 'the misspelled row is retired')
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-sonnet-5-5', pool), 4)
    const astra = await pool.query<{ tier: number; notes: string }>(
      `SELECT capability_tier as tier, notes FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6-astra'`
    )
    assert.deepEqual(astra.rows[0], { tier: 5, notes: 'operator override' })
    const astra63Row = `SELECT capability_tier as tier FROM agent_capabilities
       WHERE family = 'codex' AND model = 'gpt-6.3-astra' AND status = 'active'`
    assert.deepEqual((await pool.query(astra63Row)).rows, [{ tier: 6 }])
    assert.equal(await resolveCapabilityTierAsync('codex', 'GPT-6.3-Astra medium', pool), 6)
    await pool.query(`UPDATE agent_capabilities SET capability_tier = 5 WHERE family = 'codex' AND model = 'gpt-6.3-astra'`)
    await backfillCapabilityMatrixAsync(pool)
    assert.deepEqual((await pool.query(astra63Row)).rows, [{ tier: 5 }])
    const counts = await pool.query<{ n: string }>(
      `SELECT COUNT(*) as n FROM agent_capabilities
       WHERE (family = 'codex' AND model IN ('gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'))
          OR (family = 'claude' AND model = 'claude-sonnet-5-5')
       GROUP BY family, model`
    )
    assert.deepEqual(counts.rows.map((row) => Number(row.n)), [1, 1, 1, 1, 1])
  } finally {
    await db.close()
  }
})

test('postgres: a startup backfill preserves operator inserts during both conflict windows', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const pool = db.getAdapter().requirePostgres()
    const originalQuery = pool.query
    const query = originalQuery.bind(pool)
    const models = ['gpt-6.2-astra', 'gpt-6.2-sol']
    await pool.query("DELETE FROM agent_capabilities WHERE family = 'codex' AND model = ANY($1)", [models])
    const insertOperator = (model: string) => query(
      `INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at, retired_at)
       VALUES ($1, 'codex', $1, 4, 'retired', 'operator note', NOW(), NOW(), NOW())`, [model]
    )

    pool.query = (async (sql: string, values?: unknown[]) => {
      if (sql.startsWith('SELECT id FROM agent_capabilities') && values?.[1] === 'gpt-6.2-sol') {
        const empty = await query(sql, values)
        if (empty.rows.length === 0) await insertOperator('gpt-6.2-sol')
        return empty
      }
      if (sql.trimStart().startsWith('INSERT INTO agent_capabilities') && values?.[2] === 'gpt-6.2-astra') {
        await insertOperator('gpt-6.2-astra')
      }
      return query(sql, values)
    }) as typeof pool.query
    try {
      await backfillCapabilityMatrixAsync(pool)
    } finally {
      pool.query = originalQuery
    }

    const rows = await pool.query(`SELECT id, model, capability_tier as tier, status, notes, retired_at IS NOT NULL AS retired
      FROM agent_capabilities WHERE family = 'codex' AND model = ANY($1) ORDER BY model`, [models])
    assert.deepEqual(rows.rows, models.map(model => ({ id: model, model, tier: 4, status: 'retired', notes: 'operator note', retired: true })))
  } finally {
    await db.close()
  }
})

test('postgres: claude-opus-5-5 resolves under both spellings and a backfill keeps an operator edit', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const pool = db.getAdapter().requirePostgres()
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-5-5', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-5-5[1m]', pool), 6)
    await pool.query(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-opus-5-5[1m]'`)
    await pool.query(
      `UPDATE agent_capabilities SET capability_tier = 4, notes = 'operator override' WHERE family = 'claude' AND model = 'claude-opus-5-5'`
    )
    await backfillCapabilityMatrixAsync(pool)
    assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-5-5[1m]', pool), 6)
    const edited = await pool.query<{ tier: number; notes: string }>(
      `SELECT capability_tier as tier, notes FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-opus-5-5'`
    )
    assert.deepEqual(edited.rows[0], { tier: 4, notes: 'operator override' })
  } finally {
    await db.close()
  }
})

test('postgres: GPT-6.1 Terra and Gemini 4 Argon are backfilled once, resolve every spelling and keep operator rows', async (t) => {
  const db = await postgresDb(t)
  if (!db) return
  try {
    const pool = db.getAdapter().requirePostgres()
    await pool.query(`DELETE FROM agent_capabilities WHERE (family = 'codex' AND model = 'gpt-6.1-terra') OR (family = 'antigravity' AND model IN ('gemini-4-argon', 'gemini-4-argon-low'))`)
    await backfillCapabilityMatrixAsync(pool)
    assert.equal(await resolveCapabilityTierAsync('codex', 'GPT-6.1 Terra ultra', pool), 5)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'Gemini 4 Argon (High)', pool), 6)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'gemini-4-argon-xhigh', pool), FALLBACK_CAPABILITY_TIER)

    await pool.query(`UPDATE agent_capabilities SET capability_tier = 5, notes = 'operator Argon' WHERE family = 'antigravity' AND model = 'gemini-4-argon'`)
    await pool.query(
      `INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
       VALUES ('operator-argon-low', 'antigravity', 'gemini-4-argon-low', 3, 'active', 'operator low lane', NOW(), NOW())`
    )
    await backfillCapabilityMatrixAsync(pool)
    await backfillCapabilityMatrixAsync(pool)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'gemini-4-argon', pool), 5)
    assert.equal(await resolveCapabilityTierAsync('antigravity', 'gemini-4-argon-low', pool), 3, 'an exact operator row wins over the canonical row')
    await pool.query(`DELETE FROM agent_capabilities WHERE family = 'codex' AND model = 'GPT-6.1 Terra'`)
    await pool.query(
      `INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
       VALUES ('operator-terra-label', 'codex', 'GPT-6.1 Terra', 3, 'active', 'operator display-label row', NOW(), NOW())`
    )
    assert.equal(await resolveCapabilityTierAsync('codex', 'GPT-6.1 Terra', pool), 3, 'an exact Codex display-label row wins too')
    assert.equal(await resolveCapabilityTierAsync('codex', 'GPT-6.1-Terra', pool), 5)
    const counts = await pool.query<{ n: string }>(
      `SELECT COUNT(*) as n FROM agent_capabilities
       WHERE (family = 'codex' AND model = 'gpt-6.1-terra') OR (family = 'antigravity' AND model = 'gemini-4-argon')
       GROUP BY family, model`
    )
    assert.deepEqual(counts.rows.map((row) => Number(row.n)), [1, 1])
  } finally {
    await db.close()
  }
})
