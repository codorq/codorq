import test from 'node:test'
import assert from 'node:assert/strict'
import { backfillCapabilityMatrix, resolveCapabilityTier, listCapabilities, buildAgentScore,
  defaultHarnessTierForFamily, FALLBACK_CAPABILITY_TIER } from '../src/db/capability.js'
import { capabilityTierMapFrom, resolveAgentTierFromMap } from '../src/core/capability-router.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('Hydrogen and Haiku seed, backfill and routing preserve overrides, retired rows and unrelated catalog entries', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    const resolve = (family: string, model: string) => resolveCapabilityTier(family, model, sqlite)
    const newRows = [['antigravity', 'gemini-4-hydrogen', 6], ['claude', 'claude-haiku-5-5', 3]] as const
    for (const [family, model, tier] of newRows) assert.equal(resolve(family, model), tier)
    const unrelated = () => listCapabilities(sqlite).filter(row =>
      !newRows.some(([family, model]) => row.family === family && row.model === model))
    const original = unrelated()
    for (const [family, model] of newRows) {
      sqlite.prepare('DELETE FROM agent_capabilities WHERE family = ? AND model = ?').run(family, model)
    }
    backfillCapabilityMatrix(sqlite)
    backfillCapabilityMatrix(sqlite)
    for (const [family, model, tier] of newRows) {
      assert.equal(resolve(family, model), tier)
      assert.equal(listCapabilities(sqlite).filter(row => row.family === family && row.model === model).length, 1)
    }
    assert.deepEqual(unrelated(), original, 'existing catalog tiers, notes, status and timestamps are untouched')
    assert.equal(resolve('claude', 'claude-sonnet-5-5'), 4)
    assert.equal(resolve('claude', 'claude-opus-5-5'), 6)
    for (const model of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol',
      'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
      assert.ok(listCapabilities(sqlite).some(row => row.family === 'codex' && row.model === model))
    }
    for (const model of ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (Medium)', 'Gemini 4 Hydrogen']) {
      assert.equal(resolve('antigravity', model), 6, model)
      const tier = resolveAgentTierFromMap({ family: 'antigravity', model, metadata: {} } as never,
        capabilityTierMapFrom(listCapabilities(sqlite)))
      assert.equal(tier, buildAgentScore({ modelTier: 6, harnessTier: defaultHarnessTierForFamily('antigravity') }).effectiveTier)
    }
    for (const model of ['gemini-4-hydrogen-preview', 'gemini-4-hydrogenic', 'gemini-4-hydrogen-ultra',
      'gemini-4-hydrogen-high-extra', 'gemini-5-hydrogen', 'Gemini 4 Hydrogen Pro']) {
      assert.equal(resolve('antigravity', model), FALLBACK_CAPABILITY_TIER, model)
    }
    sqlite.prepare("UPDATE agent_capabilities SET capability_tier = 2, notes = 'operator base' WHERE family = 'antigravity' AND model = 'gemini-4-hydrogen'").run()
    sqlite.prepare(`INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
      VALUES ('operator-hydrogen-medium', 'antigravity', 'gemini-4-hydrogen-medium', 4, 'active', 'operator exact', datetime('now'), datetime('now'))`).run()
    const edited = listCapabilities(sqlite)
    backfillCapabilityMatrix(sqlite)
    assert.deepEqual(listCapabilities(sqlite), edited)
    assert.equal(resolve('antigravity', 'gemini-4-hydrogen-medium'), 4, 'exact compatibility row wins')
    assert.equal(resolve('antigravity', 'gemini-4-hydrogen-high'), 2, 'canonical operator override wins for other spellings')
    const tiers = capabilityTierMapFrom(listCapabilities(sqlite))
    assert.equal(resolveAgentTierFromMap({ family: 'antigravity', model: 'gemini-4-hydrogen-medium', metadata: {} } as never, tiers),
      buildAgentScore({ modelTier: 4, harnessTier: defaultHarnessTierForFamily('antigravity') }).effectiveTier)
    for (const [family, model] of newRows) {
      sqlite.prepare("UPDATE agent_capabilities SET status = 'retired', retired_at = '2026-11-14', notes = 'operator retired' WHERE family = ? AND model = ?").run(family, model)
    }
    const retired = listCapabilities(sqlite)
    backfillCapabilityMatrix(sqlite)
    backfillCapabilityMatrix(sqlite)
    assert.deepEqual(listCapabilities(sqlite), retired, 'neither retired row is revived or rewritten')
  } finally {
    await db.close()
  }
})
