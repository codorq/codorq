import test from 'node:test'
import assert from 'node:assert/strict'
import {
  backfillCapabilityMatrix,
  buildAgentScore,
  defaultHarnessTierForFamily,
  FALLBACK_CAPABILITY_TIER,
  listCapabilities,
  resolveCapabilityTier
} from '../src/db/capability.js'
import { capabilityTierMapFrom, resolveAgentTierFromMap } from '../src/core/capability-router.js'
import { createTestMemoryDb } from './support/memory-db.js'

const picker = [
  ['gemini-4-neon', 'Gemini 4 Neon (Extra)', 6, 'Gemini Models'],
  ['gemini-4-carbon', 'gemini-4-carbon-high', 6, 'Gemini Models'],
  ['gemini-4-argon', 'gemini-4-argon-high', 6, 'Argon weekly limit on Pro, Gemini Models on Ultra'],
  ['gemini-4-hydrogen', 'gemini-4-hydrogen-xhigh', 6, 'Gemini Models'],
  ['orchestrator', 'Orchestrator', 5, 'Gemini Models'],
  ['Gemini 3.8 Flash (Medium)', 'gemini-3.8-flash-medium', 4, 'Gemini Models'],
  ['claude-opus-5-5', 'Claude Opus 5.5 (Thinking)', 6, 'Claude and GPT models'],
  ['claude-sonnet-5-5', 'claude-sonnet-5-5-high', 4, 'Claude and GPT models'],
  ['GPT-OSS 120B (Medium)', 'gpt-oss-120b-medium', 2, 'Claude and GPT models']
] as const

test('Antigravity picker defaults resolve in the database and scheduler and backfill only missing rows', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    const family = 'antigravity'
    const routeScore = (model: string) => resolveAgentTierFromMap(
      { family, model, metadata: {} },
      capabilityTierMapFrom(listCapabilities(sqlite))
    )
    const expectedScore = (modelTier: number) => buildAgentScore({
      modelTier,
      harnessTier: defaultHarnessTierForFamily(family)
    }).effectiveTier

    const seeded = listCapabilities(sqlite)
    assert.match(seeded.find(row => row.family === family && row.model === 'gemini-4-carbon')?.notes ?? '', /operator account on 23 November 2026/)
    for (const [key, alias, tier, bucket] of picker) {
      const row = seeded.find(row => row.family === family && row.model === key)
      assert.equal(row?.capabilityTier, tier, key)
      assert.ok(row?.notes?.endsWith('quota bucket: ' + bucket + '.'), key)
      assert.equal(resolveCapabilityTier(family, alias, sqlite), tier, alias)
      assert.equal(routeScore(alias), expectedScore(tier), alias)
    }
    for (const [label, model, planner] of [
      ['Orchestrator (Neon)', 'gemini-pro-orchestrator-neon', 'gemini-4-neon'],
      ['Orchestrator (Carbon)', 'gemini-pro-orchestrator', 'gemini-4-carbon'],
      ['Orchestrator (Argon)', 'gemini-pro-orchestrator-g1-pro', 'gemini-4-argon']
    ]) {
      assert.ok(!seeded.some(row => row.family === family && row.model === model), model)
      assert.equal(resolveCapabilityTier(family, label, sqlite), resolveCapabilityTier(family, planner, sqlite), label)
      assert.equal(routeScore(model), routeScore(planner), model)
    }
    assert.equal(resolveCapabilityTier(family, 'Orchestrator (Hydrogen)', sqlite), FALLBACK_CAPABILITY_TIER)

    sqlite.prepare("UPDATE agent_capabilities SET capability_tier = 3, notes = 'Operator tier' WHERE family = ? AND model = ?")
      .run(family, 'gemini-4-neon')
    sqlite.prepare(`INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
      VALUES ('operator-neon-label', ?, 'Gemini 4 Neon (Extra)', 5, 'active', 'Operator alias', datetime('now'), datetime('now'))`)
      .run(family)
    const missing = new Set<string>(picker.map(([key]) => key))
    missing.delete('gemini-4-neon')
    const deleteRow = sqlite.prepare('DELETE FROM agent_capabilities WHERE family = ? AND model = ?')
    for (const key of missing) deleteRow.run(family, key)
    const retained = listCapabilities(sqlite)

    backfillCapabilityMatrix(sqlite)
    const backfilled = listCapabilities(sqlite)
    assert.deepEqual(backfilled.filter(row => row.family !== family || !missing.has(row.model)), retained)
    for (const [key, , tier, bucket] of picker) {
      if (!missing.has(key)) continue
      const rows = backfilled.filter(row => row.family === family && row.model === key)
      assert.equal(rows.length, 1, key)
      assert.equal(rows[0]?.capabilityTier, tier, key)
      assert.ok(rows[0]?.notes?.endsWith('quota bucket: ' + bucket + '.'), key)
    }
    backfillCapabilityMatrix(sqlite)
    assert.deepEqual(listCapabilities(sqlite), backfilled)
    assert.equal(resolveCapabilityTier(family, 'Gemini 4 Neon (Extra)', sqlite), 5)
    assert.equal(routeScore('Gemini 4 Neon (Extra)'), expectedScore(5))
    assert.equal(resolveCapabilityTier(family, 'gemini-4-neon-high', sqlite), 3)
    assert.equal(routeScore('gemini-4-neon-high'), expectedScore(3))
    assert.equal(resolveCapabilityTier(family, 'Orchestrator (Neon)', sqlite), 3)
    assert.equal(routeScore('gemini-pro-orchestrator-neon'), expectedScore(3))
  } finally {
    await db.close()
  }
})

test('Antigravity planner backfill retires historical stock duplicates and keeps operator decisions', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    const family = 'antigravity'
    const oldCarbonNote = 'AA Intelligence Index 60 at high. Provisional operator calibration. Available on Ultra and Enterprise. Gemini group placement is operator inference because Carbon is absent from the observed Pro quota page. Reserved for complexity-5 work or explicit lead/operator selection. Antigravity Google AI quota bucket: Gemini Models.'
    const updateCarbonNote = sqlite.prepare("UPDATE agent_capabilities SET notes = ?, manual_override = ? WHERE family = ? AND model = 'gemini-4-carbon'")
    updateCarbonNote.run(oldCarbonNote, 0, family)
    const insert = sqlite.prepare(`
      INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at, manual_override)
      VALUES (?, ?, ?, ?, ?, ?, '2026-11-22', '2026-11-22', ?)
    `)
    const rows = [
      ['legacy-argon', 'gemini-pro-orchestrator-argon', 5, 'active', 'Argon planner with Hydrogen executor in the CLI. Provisional operator calibration. Separate Pro Argon-limit accounting for this pair is unverified. Antigravity Google AI quota bucket: Gemini Models.', 0],
      ['manual-carbon', 'gemini-pro-orchestrator', 2, 'active', 'Operator override', 1],
      ['retired-neon', 'gemini-pro-orchestrator-neon', 3, 'retired', 'Operator retired', 0]
    ] as const
    for (const [id, model, tier, status, notes, manual] of rows) insert.run(id, family, model, tier, status, notes, manual)
    const before = listCapabilities(sqlite)
    backfillCapabilityMatrix(sqlite)
    const after = listCapabilities(sqlite)
    const carbon = after.find(row => row.family === family && row.model === 'gemini-4-carbon')
    assert.match(carbon?.notes ?? '', /operator account on 23 November 2026/)
    assert.equal(carbon?.updatedAt, before.find(row => row.id === carbon?.id)?.updatedAt)
    assert.equal(after.find(row => row.id === 'legacy-argon')?.status, 'retired')
    for (const id of ['manual-carbon', 'retired-neon']) {
      assert.deepEqual(after.find(row => row.id === id), before.find(row => row.id === id))
    }
    assert.equal(resolveCapabilityTier(family, 'Orchestrator (Argon)', sqlite), 6)
    assert.equal(resolveCapabilityTier(family, 'Orchestrator (Carbon)', sqlite), 2)
    assert.equal(resolveCapabilityTier(family, 'Orchestrator (Neon)', sqlite), 6)
    backfillCapabilityMatrix(sqlite)
    assert.deepEqual(listCapabilities(sqlite), after)
    updateCarbonNote.run(oldCarbonNote, 1, family)
    backfillCapabilityMatrix(sqlite)
    assert.equal(listCapabilities(sqlite).find(row => row.id === carbon?.id)?.notes, oldCarbonNote)
  } finally {
    await db.close()
  }
})
