import test from 'node:test'
import type Database from 'better-sqlite3'
import type pg from 'pg'
import assert from 'node:assert/strict'
import {
  FALLBACK_CAPABILITY_TIER,
  buildAgentScore,
  defaultHarnessTierForFamily,
  isExceptionalUseModel,
  listCapabilities,
  normalizeCapabilityModelId,
  resolveCapabilityTier,
  resolveCapabilityTierAsync,
  upsertCapability
} from '../src/db/capability.js'
import {
  CAPABILITY_FLOOR_REFUSAL,
  capabilityTierMapFrom,
  evaluateCapabilityFloor,
  resolveAgentRoutingScoreFromMap,
  resolveAgentTierFromMap
} from '../src/core/capability-router.js'
import { createTestMemoryDb } from './support/memory-db.js'

async function withSeededMatrix(run: (resolve: (family: string, model: string) => number, sqlite: Database.Database) => void) {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    run((family, model) => {
      const tier = resolveCapabilityTier(family, model, sqlite)
      const routingTier = resolveAgentTierFromMap({ family, model, metadata: {} } as never, capabilityTierMapFrom(listCapabilities(sqlite)))
      assert.equal(routingTier, buildAgentScore({ modelTier: tier, harnessTier: defaultHarnessTierForFamily(family) }).effectiveTier,
        `${family} ${model}: routing retains existing weighted score semantics`)
      return tier
    }, sqlite)
  } finally {
    await db.close()
  }
}

test('normalizeCapabilityModelId strips context, date and provider spellings only', () => {
  assert.equal(normalizeCapabilityModelId('claude-fable-5-2[1m]'), 'claude-fable-5-2')
  assert.equal(normalizeCapabilityModelId('claude-haiku-4-5-20251001'), 'claude-haiku-4-5')
  assert.equal(normalizeCapabilityModelId('anthropic/claude-opus-5-5'), 'claude-opus-5-5')
  assert.equal(normalizeCapabilityModelId('Anthropic/claude-opus-5-5[1m]'), 'claude-opus-5-5')
  assert.equal(normalizeCapabilityModelId('opencode-go/glm-5.3'), 'opencode-go/glm-5.3')
  assert.equal(normalizeCapabilityModelId('claude-opus-5-5'), 'claude-opus-5-5')
})

test('historical and unlisted versions use their variant tier in storage and routing', async () => {
  await withSeededMatrix((resolve, sqlite) => {
    const cases = [
      ['codex', 6, 'gpt-6-sol', 'gpt-5.6-sol', 'GPT-6.3 Sol (high)', 'openai/gpt-9.10-sol[1m]'],
      ['codex', 6, 'gpt-6-astra', 'GPT-6.3-Astra/ultracode', 'GPT-9 Astra[1m] (high)'],
      ['codex', 5, 'gpt-5.6-terra', 'GPT-6.1 Terra [ultra]', 'gpt-9-terra-high'],
      ['codex', 4, 'gpt-6-luna', 'gpt-9.11-luna[1m]:medium'],
      ['claude', 6, 'claude-fable-5-1[1m]', 'anthropic/claude-fable-5-3', 'Fable 9.1'],
      ['claude', 6, 'claude-opus-4-7', 'Opus 4.8', 'claude-opus-5-6-20261101[1m]', 'Opus 9'],
      ['claude', 4, 'claude-sonnet-4-6', 'Sonnet 5', 'Claude Sonnet 9.2 (Thinking)'],
      ['claude', 3, 'claude-haiku-4-5-20251001', 'Haiku 5.5', 'claude-haiku-9-1'],
      ['antigravity', 6, 'Claude Opus 4.8 (Thinking)', 'Claude Opus 5.5', 'Claude Opus 9.1 (Thinking) [1m]'],
      ['antigravity', 4, 'Claude Sonnet 5.5', 'Claude Sonnet 9.2 (Thinking)']
    ] as const
    const before = listCapabilities(sqlite)
    for (const [family, tier, ...models] of cases) {
      for (const model of models) assert.equal(resolve(family, model), tier, model)
    }
    assert.deepEqual(listCapabilities(sqlite), before, 'effective resolution retains the original catalog rows')
  })
})

test('context, date and provider spellings reach the bare row before the line fallback', async () => {
  await withSeededMatrix((resolve, sqlite) => {
    sqlite.prepare("UPDATE agent_capabilities SET capability_tier = 2 WHERE family = 'claude' AND model = 'claude-sonnet-4-6'").run()
    for (const model of ['claude-sonnet-4-6[1m]', 'claude-sonnet-4-6-20260101', 'anthropic/claude-sonnet-4-6', 'anthropic/claude-sonnet-4-6-20260101[1m]']) {
      assert.deepEqual(resolve('claude', model), 2, model)
    }
  })
})

test('exact rows win over the line, including an operator-lowered tier', async () => {
  await withSeededMatrix((resolve, sqlite) => {
    sqlite.prepare("UPDATE agent_capabilities SET capability_tier = 3 WHERE family = 'claude' AND model = 'claude-opus-5-5'").run()
    assert.deepEqual(resolve('claude', 'claude-opus-5-5'), 3)
    assert.deepEqual(resolve('claude', 'claude-opus-5-5[1m]'), 6, 'its own exact row stays')
    assert.deepEqual(resolve('claude', 'claude-opus-4-7'), 6)
  })
})

test('unrecognized models fall back and retired rows cannot override variant policy', async () => {
  await withSeededMatrix((resolve, sqlite) => {
    for (const [family, model] of [
      ['claude', 'claude-unknown-model'],
      ['claude', 'claude-opus-6-mini'],
      ['claude', 'claude-opus-6[mini]'],
      ['claude', 'claude-sonnet-6-flash'],
      ['claude', 'claude-fable-6-preview'],
      ['codex', 'gpt-6.2-sol-spark'],
      ['codex', 'gpt-6.2-sol-mini'],
      ['codex', 'gpt-7'],
      ['codex', 'claude-opus-6'],
      ['antigravity', 'Gemini 9 Flash (Medium)']
    ]) {
      assert.deepEqual(resolve(family, model), FALLBACK_CAPABILITY_TIER, `${family} ${model}`)
    }
    sqlite.prepare("UPDATE agent_capabilities SET status = 'retired' WHERE family = 'claude' AND model LIKE 'claude-haiku%'").run()
    assert.deepEqual(resolve('claude', 'claude-haiku-5'), 3)
  })
})

test('Astra and Fable fences apply across recognized versions and picker spellings', () => {
  for (const [family, model] of [
    ['codex', 'gpt-9-astra'], ['codex', 'GPT-6.3 Astra [ultra]'],
    ['claude', 'claude-fable-5-2[1m]'], ['claude', 'anthropic/claude-fable-7'], ['claude', 'Fable 5.3'],
    ['antigravity', 'Claude Fable 9 (Thinking)']
  ]) {
    assert.equal(isExceptionalUseModel(family, model), true, model)
  }
  for (const [family, model] of [['codex', 'GPT-9 Sol'], ['claude', 'Opus 9'], ['claude', 'Claude Fableish 5']]) {
    assert.equal(isExceptionalUseModel(family, model), false, model)
  }
})

test('an explicit same-as-historical override stays scoped to its release and keeps the fence', async () => {
  await withSeededMatrix((resolve, sqlite) => {
    const existing = listCapabilities(sqlite).find(row => row.family === 'codex' && row.model === 'gpt-6-sol')
    assert.equal(existing?.capabilityTier, 5, 'historical catalog tier')
    assert.equal(resolve('codex', 'gpt-6-sol'), 6)
    upsertCapability(sqlite, { family: 'codex', model: 'gpt-6-sol', capabilityTier: 5, notes: existing?.notes ?? undefined })
    upsertCapability(sqlite, { family: 'codex', model: 'gpt-9-astra', capabilityTier: 2 })
    assert.equal(resolve('codex', 'GPT-6 Sol high'), 5)
    assert.equal(resolve('codex', 'gpt-6.3-sol'), 6)
    assert.equal(resolve('codex', 'gpt-9-astra'), 2)
    assert.equal(isExceptionalUseModel('codex', 'gpt-9-astra'), true)
    upsertCapability(sqlite, { family: 'codex', model: 'gpt-6-sol', capabilityTier: 5, status: 'retired' })
    assert.equal(resolve('codex', 'gpt-6-sol'), 6)
  })
})

test('the claim floor admits a claude-fable-5-2 agent on a complexity-5 task', async () => {
  await withSeededMatrix((_resolve, sqlite) => {
    const tiers = capabilityTierMapFrom(listCapabilities(sqlite))
    const floor = (model: string) => evaluateCapabilityFloor({
      agentId: 'agent-1',
      agentFamily: 'claude',
      agentScore: resolveAgentRoutingScoreFromMap({ family: 'claude', model, metadata: {} } as never, tiers),
      taskComplexity: 5,
      taskMetadata: {}
    })
    assert.deepEqual(floor('claude-fable-5-2'), { eligible: true })
    const unknown = floor('claude-unknown-model')
    assert.equal(unknown.eligible, false)
    assert.equal(unknown.eligible === false && unknown.reason, CAPABILITY_FLOOR_REFUSAL)
  })
})

// Injected SQL transport only: no PostgreSQL server or provider is contacted.
test('PostgreSQL resolver applies same-release overrides before the variant default', async () => {
  const queries: string[] = []
  const pool = {
    query: async (sql: string, params: string[]) => {
      queries.push(sql)
      assert.match(sql, /status = 'active'/)
      assert.equal(params[0], 'claude')
      if (sql.includes('model = $2')) {
        return { rows: params[1] === 'claude-fable-5-1' ? [{ capabilityTier: 2, manualOverride: 1 }] : [] }
      }
      throw new Error('resolver must only query exact or same-release keys')
    }
  } as unknown as pg.Pool
  assert.equal(await resolveCapabilityTierAsync('claude', 'anthropic/claude-fable-5-1[1m]', pool), 2)
  assert.equal(queries.length, 2, 'look up the reported spelling, then its bare release')
  queries.length = 0
  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-fable-5-2', pool), 6)
  assert.equal(queries.length, 1, 'the variant policy needs no catalog scan')
  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-fable-5-2-mini', pool), FALLBACK_CAPABILITY_TIER)
})
