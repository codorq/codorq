import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MemoryService } from '../src/core/service.js'
import {
  backfillCapabilityMatrix,
  backfillCapabilityMatrixAsync,
  buildAgentScore,
  computeEffectiveCapabilityTier,
  defaultHarnessTierForFamily,
  effortModifierFor,
  isExceptionalUseModel,
  resolveCapabilityTier,
  resolveCapabilityTierAsync,
  listCapabilities,
  FALLBACK_CAPABILITY_TIER
} from '../src/db/capability.js'
import { capabilityTierMapFrom, resolveAgentTierFromMap } from '../src/core/capability-router.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

test('Sonnet 5.5 fresh seed and existing database backfill use operator tier 4 without overwriting edits', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-5-5', sqlite), 4)
    sqlite.prepare("DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-sonnet-5-5'").run()
    backfillCapabilityMatrix(sqlite)
    assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-5-5', sqlite), 4)
    sqlite.prepare("UPDATE agent_capabilities SET capability_tier = 5 WHERE family = 'claude' AND model = 'claude-sonnet-5-5'").run()
    backfillCapabilityMatrix(sqlite)
    assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-5-5', sqlite), 5)
    assert.equal(isExceptionalUseModel('claude', 'claude-sonnet-5-5'), false)
  } finally {
    await db.close()
  }
})

test('configuration docs advertise only supported Antigravity model update paths', () => {
  const docs = readFileSync(new URL('../docs/user/CONFIGURATION.md', import.meta.url), 'utf-8')
  const unsupportedCliModelUpdate = ['codorq', 'agent-update', '--model'].join(' ')

  assert.equal(
    docs.includes(unsupportedCliModelUpdate),
    false,
    'user-facing Antigravity docs must not advertise unsupported CLI model update command'
  )
  assert.ok(
    docs.includes('codorq agent-register --model <model>'),
    'user-facing Antigravity docs should document the supported CLI startup model argument'
  )
  assert.ok(
    docs.includes('agent_update'),
    'user-facing Antigravity docs should document MCP agent_update for running sessions'
  )
})

test('resolveCapabilityTier: unknown model returns fallback tier 3', async () => {
  const db = await createTestMemoryDb()
  const tier = resolveCapabilityTier('claude', 'claude-unknown-model', db.getAdapter().requireSqlite())
  assert.equal(tier, FALLBACK_CAPABILITY_TIER)
  assert.equal(FALLBACK_CAPABILITY_TIER, 3)
  await db.close()
})

test('computeEffectiveCapabilityTier: same model tier changes with harness tier and effort', () => {
  const lowHarnessLowEffort = computeEffectiveCapabilityTier({
    modelTier: 4,
    harnessTier: 2,
    effortLevel: 'low'
  })
  const highHarnessHighEffort = computeEffectiveCapabilityTier({
    modelTier: 4,
    harnessTier: 5,
    effortLevel: 'high'
  })

  assert.equal(lowHarnessLowEffort, 3)
  assert.equal(highHarnessHighEffort, 4)
})

test('buildAgentScore: same model and harness produce effort-sensitive routing scores', () => {
  const low = buildAgentScore({
    modelTier: 4,
    harnessTier: 4,
    effortLevel: 'low'
  })
  const high = buildAgentScore({
    modelTier: 4,
    harnessTier: 4,
    effortLevel: 'high'
  })
  const max = buildAgentScore({
    modelTier: 4,
    harnessTier: 4,
    effortLevel: 'max'
  })

  assert.equal(low.effectiveTier, 4)
  assert.equal(high.effectiveTier, 4)
  assert.equal(max.effectiveTier, 4)
  assert.ok(low.effectiveScore < high.effectiveScore)
  assert.ok(high.effectiveScore < max.effectiveScore)
})

test('buildAgentScore: preserves safety as a separate signal from capability', () => {
  const permissive = buildAgentScore({
    modelTier: 5,
    harnessTier: 5,
    effortLevel: 'xhigh',
    safetyScore: 1,
    costClass: 'high'
  })
  const conservative = buildAgentScore({
    modelTier: 5,
    harnessTier: 5,
    effortLevel: 'xhigh',
    safetyScore: 5,
    costClass: 'high'
  })

  assert.equal(permissive.effectiveTier, 5)
  assert.equal(conservative.effectiveTier, 5)
  assert.equal(permissive.safetyScore, 1)
  assert.equal(conservative.safetyScore, 5)
})

test('agent register and update persist effort separately from model', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  const wsId = 'ws-effort-persist'
  service.upsertWorkspace({ id: wsId, title: 'Effort Persist', paths: ['/tmp/ws-effort-persist'] })

  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    model: 'claude-sonnet-4-6',
    effortLevel: 'low'
  })
  assert.equal(agent.model, 'claude-sonnet-4-6')
  assert.equal(agent.metadata?.model, 'claude-sonnet-4-6')
  assert.equal(agent.metadata?.effortLevel, 'low')

  const updated = await service.updateAgentInstanceAsync({
    agentId: agent.id,
    effortLevel: 'high'
  })
  assert.equal(updated.model, 'claude-sonnet-4-6')
  assert.equal(updated.metadata?.model, 'claude-sonnet-4-6')
  assert.equal(updated.metadata?.effortLevel, 'high')
  await db.close()
})

test('effort and harness defaults: known families and unknown effort are conservative', () => {
  assert.equal(defaultHarnessTierForFamily('antigravity'), 5)
  assert.equal(defaultHarnessTierForFamily('codex'), 5)
  assert.equal(defaultHarnessTierForFamily('claude'), 4)
  assert.equal(defaultHarnessTierForFamily('opencode'), 4)
  assert.equal(defaultHarnessTierForFamily('unknown'), 3)
  assert.equal(effortModifierFor('low'), -1)
  assert.equal(effortModifierFor('xhigh'), 0.5)
  assert.equal(effortModifierFor('not-real'), 0)
})

test('resolveCapabilityTier: gpt-5.3-codex-spark is low-cost constrained tier 1', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()
  const tier = resolveCapabilityTier('codex', 'gpt-5.3-codex-spark', sqlite)
  assert.equal(tier, 1)

  const row = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
  ).get('codex', 'gpt-5.3-codex-spark') as { notes: string } | undefined
  assert.match(row?.notes || '', /Low-cost constrained Codex lane/)
  assert.match(row?.notes || '', /avoid lead, critical review, QA gatekeeping/)
  await db.close()
})

test('resolveCapabilityTier: Codex 5.6 lanes are seeded with provisional tiers', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-sol', sqlite), 6)
  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-terra', sqlite), 5)
  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-luna', sqlite), 4)
  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-lun', sqlite), FALLBACK_CAPABILITY_TIER)

  const stale = sqlite.prepare(
    `SELECT COUNT(*) as n FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-5.6-lun' AND status = 'active'`
  ).get() as { n: number }
  assert.equal(stale.n, 0)

  const sol = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
  ).get('codex', 'gpt-5.6-sol') as { notes: string } | undefined
  assert.match(sol?.notes || '', /Provisional Codex 5\.6 top lane/)
  assert.match(sol?.notes || '', /benchmark evidence pending/)
  await db.close()
})

test('resolveCapabilityTier: recognized Codex Sol effort variants stay in their lane and unrelated names fail closed', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    for (const model of ['gpt-5.6-sol', 'GPT-5.6-SOL (high)', 'gpt-5.6-sol/medium']) {
      assert.equal(resolveCapabilityTier('codex', model, sqlite), 6, model)
    }
    for (const model of ['gpt-6.1-sol', 'GPT-6.1-Sol medium', 'GPT-6.1-SOL (high)', 'gpt-6.1-sol/xhigh']) {
      assert.equal(resolveCapabilityTier('codex', model, sqlite), 6, model)
    }
    assert.equal(resolveCapabilityTier('codex', 'gpt-6-sol:high', sqlite), 6)
    for (const model of ['gpt-5', 'unknown-gpt-5.6-sol', 'gpt-5.6-sol-experimental', 'gpt-5.6-solar', 'unknown-gpt-6.1-sol', 'gpt-6.1-sol-preview']) {
      assert.equal(resolveCapabilityTier('codex', model, sqlite), FALLBACK_CAPABILITY_TIER, model)
    }
  } finally {
    await db.close()
  }
})

test('backfillCapabilityMatrix: migrates the misspelled Luna row without losing an operator tier', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-5.6-luna'`).run()
  sqlite.prepare(`INSERT INTO agent_capabilities
    (id, family, model, capability_tier, status, notes, added_at, updated_at)
    VALUES ('legacy-luna', 'codex', 'gpt-5.6-lun', 2, 'active', 'Operator customized Luna tier', datetime('now'), datetime('now'))`).run()

  backfillCapabilityMatrix(sqlite)

  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-luna', sqlite), 2)
  const rows = sqlite.prepare(
    `SELECT model, capability_tier as capabilityTier, status, notes FROM agent_capabilities
     WHERE family = 'codex' AND model IN ('gpt-5.6-lun', 'gpt-5.6-luna') ORDER BY model`
  ).all() as Array<{ model: string; capabilityTier: number; status: string; notes: string }>
  assert.deepEqual(rows, [
    { model: 'gpt-5.6-lun', capabilityTier: 2, status: 'retired', notes: 'Operator customized Luna tier' },
    { model: 'gpt-5.6-luna', capabilityTier: 2, status: 'active', notes: 'Operator customized Luna tier' }
  ])

  backfillCapabilityMatrix(sqlite)
  const count = sqlite.prepare(
    `SELECT COUNT(*) as n FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-5.6-luna'`
  ).get() as { n: number }
  assert.equal(count.n, 1)
  await db.close()
})

test('resolveCapabilityTier: null model returns fallback tier 3', async () => {
  const db = await createTestMemoryDb()
  const tier = resolveCapabilityTier('claude', null, db.getAdapter().requireSqlite())
  assert.equal(tier, FALLBACK_CAPABILITY_TIER)
  await db.close()
})

test('claude-sonnet-5-5 starts at operator tier 4 and is backfilled idempotently', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-4-6', sqlite), 4)
  assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-5-5', sqlite), 4)
  sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-sonnet-5-5'`).run()
  backfillCapabilityMatrix(sqlite)
  backfillCapabilityMatrix(sqlite)

  const rows = sqlite.prepare(
    `SELECT capability_tier as capabilityTier, notes FROM agent_capabilities
     WHERE family = 'claude' AND model = 'claude-sonnet-5-5' AND status = 'active'`
  ).all() as Array<{ capabilityTier: number; notes: string }>
  assert.equal(rows.length, 1)
  assert.equal(rows[0].capabilityTier, 4)
  assert.match(rows[0].notes, /operator-selected tier 4/)
  await db.close()
})

test('postgres: claude-sonnet-5-5 is seeded and backfilled at operator tier 4', async () => {
  const db = await createTestMemoryDb({ dbEngine: 'postgres' })
  const pool = db.getAdapter().requirePostgres()

  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-sonnet-4-6', pool), 4)
  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-sonnet-5-5', pool), 4)
  await pool.query(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-sonnet-5-5'`)
  await backfillCapabilityMatrixAsync(pool)
  await backfillCapabilityMatrixAsync(pool)

  const rows = await pool.query<{ capabilityTier: number; notes: string }>(
    `SELECT capability_tier as "capabilityTier", notes FROM agent_capabilities
     WHERE family = 'claude' AND model = 'claude-sonnet-5-5' AND status = 'active'`
  )
  assert.equal(rows.rows.length, 1)
  assert.equal(rows.rows[0].capabilityTier, 4)
  assert.match(rows.rows[0].notes, /operator-selected tier 4/)
  await db.close()
})



test('resolveCapabilityTier: Antigravity rows are seeded with new choices', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.5 Flash (High)', sqlite), 5)
  assert.equal(resolveCapabilityTier('antigravity', 'Claude Opus 4.8 (Thinking)', sqlite), 6)
  assert.equal(resolveCapabilityTier('antigravity', 'Claude Opus 4.7 (Thinking)', sqlite), 6)
  assert.equal(resolveCapabilityTier('antigravity', 'Claude Opus 4.6 (Thinking)', sqlite), 6)
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.8 Flash (Medium)', sqlite), 4)
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.5 Flash (Medium)', sqlite), 4)
  assert.equal(resolveCapabilityTier('antigravity', 'Claude Sonnet 4.6 (Thinking)', sqlite), 4)
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.1 Pro (High)', sqlite), 4)
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.1 Pro (Low)', sqlite), 3)
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.5 Flash (Low)', sqlite), 3)
  assert.equal(resolveCapabilityTier('antigravity', 'GPT-OSS 120B (Medium)', sqlite), 2)
  const g38 = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
  ).get('antigravity', 'Gemini 3.8 Flash (Medium)') as { notes: string } | undefined
  assert.match(g38?.notes || '', /Provisional Antigravity daily lane/)
  assert.match(g38?.notes || '', /AA Intelligence Index 30 at medium/)
  const stale = sqlite.prepare(
    `SELECT COUNT(*) as n FROM agent_capabilities WHERE family = ? AND status = 'active'`
  ).get('gemini') as { n: number }
  assert.equal(stale.n, 0)
  await db.close()
})

test('backfillCapabilityMatrix: Gemini 3.8 Flash (Medium) is backfilled idempotently on existing databases without overwriting manual edits', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  // Verify it exists from initial seed/backfill
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.8 Flash (Medium)', sqlite), 4)

  // Simulate an operator customized tier and notes
  sqlite.prepare(
    `UPDATE agent_capabilities SET capability_tier = 5, notes = 'Operator customized tier' WHERE family = 'antigravity' AND model = 'Gemini 3.8 Flash (Medium)'`
  ).run()

  // Run backfill again
  backfillCapabilityMatrix(sqlite)

  // Verify custom tier and notes are preserved (not overwritten)
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.8 Flash (Medium)', sqlite), 5)
  const row = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ?`
  ).get('antigravity', 'Gemini 3.8 Flash (Medium)') as { notes: string }
  assert.equal(row.notes, 'Operator customized tier')

  // Now delete the row and run backfill to verify idempotent insertion
  sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'antigravity' AND model = 'Gemini 3.8 Flash (Medium)'`).run()
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.8 Flash (Medium)', sqlite), FALLBACK_CAPABILITY_TIER)

  backfillCapabilityMatrix(sqlite)
  assert.equal(resolveCapabilityTier('antigravity', 'Gemini 3.8 Flash (Medium)', sqlite), 4)

  await db.close()
})

test('resolveCapabilityTier: older Opus versions share the Opus variant tier', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-4-8', sqlite), 6)
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-4-7', sqlite), 6)
  await db.close()
})

test('resolveCapabilityTier: Fable and Opus share tier 6 but only Fable is fenced', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()
  assert.equal(resolveCapabilityTier('claude', 'claude-fable-5', sqlite), 6)
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-4-8', sqlite), 6)
  assert.equal(isExceptionalUseModel('claude', 'claude-fable-5'), true)
  assert.equal(isExceptionalUseModel('claude', 'claude-opus-4-8'), false)
  await db.close()
})

test('capability tier 6: a tier-6 model is not clamped to 5 and outranks tier 5 in routing score', () => {
  const fable = buildAgentScore({ modelTier: 6, harnessTier: 4 })
  const opus = buildAgentScore({ modelTier: 5, harnessTier: 4 })
  assert.equal(fable.modelTier, 6)
  assert.ok(fable.effectiveScore > opus.effectiveScore, 'tier-6 routing score must exceed tier-5')
})

test('resolveCapabilityTier: OpenCode Ollama Qwen3-Coder rows are seeded as provisional', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()
  assert.equal(resolveCapabilityTier('opencode', 'ollama/qwen3-coder:30b-a3b', sqlite), 3)
  assert.equal(resolveCapabilityTier('opencode', 'ollama/qwen3-coder:32b', sqlite), 3)
  assert.equal(resolveCapabilityTier('opencode', 'ollama/qwen3-coder:14b', sqlite), 2)
  const row = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
  ).get('opencode', 'ollama/qwen3-coder:30b-a3b') as { notes: string } | undefined
  assert.match(row?.notes || '', /Provisional local OpenCode smoke lane/)
  assert.match(row?.notes || '', /benchmark evidence pending/)
  await db.close()
})

test('resolveCapabilityTier: nine operator-approved OpenCode models are seeded with exact canonical identifiers and provisional tiers', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  const expectedTiers: Record<string, number> = {
    'opencode-go/glm-5.3': 5,
    'opencode-go/deepseek-v4-pro': 4,
    'opencode-go/qwen3.8-max': 4,
    'opencode-go/minimax-m3': 4,
    'opencode-go/kimi-k2.7-code': 3,
    'opencode-go/mimo-v2.5': 3,
    'opencode-go/glm-5.3-flash': 3,
    'opencode-go/hy3': 3,
    'opencode-go/deepseek-v4-flash': 3
  }

  for (const [model, tier] of Object.entries(expectedTiers)) {
    assert.equal(resolveCapabilityTier('opencode', model, sqlite), tier, `${model} should resolve to tier ${tier}`)
    // Strict exact matching: bare name without provider prefix must NOT resolve via fuzzy matching
    const bare = model.split('/').pop()!
    assert.equal(resolveCapabilityTier('opencode', bare, sqlite), FALLBACK_CAPABILITY_TIER, `bare ${bare} without prefix must not resolve via fuzzy matching`)

    const row = sqlite.prepare(
      `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
    ).get('opencode', model) as { notes: string } | undefined
    assert.ok(row, `${model} should have an active row`)
    assert.match(row.notes, /Provisional OpenCode calibration/)
    assert.match(row.notes, /benchmark evidence pending/)
  }

  assert.equal(Object.keys(expectedTiers).length, 9)

  const seededGoModels = sqlite.prepare(
    `SELECT model FROM agent_capabilities WHERE family = 'opencode' AND model LIKE 'opencode-go/%' ORDER BY model`
  ).all() as Array<{ model: string }>
  assert.deepEqual(
    seededGoModels.map((row) => row.model),
    Object.keys(expectedTiers).sort(),
    'exactly the nine approved opencode-go rows are seeded'
  )

  await db.close()
})

test('resolveCapabilityTier: gpt-6-astra is seeded at tier 6 and marked exceptional-use only', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  assert.equal(resolveCapabilityTier('codex', 'gpt-6-astra', sqlite), 6)
  assert.equal(resolveCapabilityTier('codex', 'astra', sqlite), FALLBACK_CAPABILITY_TIER)

  const row = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
  ).get('codex', 'gpt-6-astra') as { notes: string } | undefined
  assert.ok(row, 'gpt-6-astra should have an active row')
  assert.match(row.notes, /2\.5x the cost of gpt-5\.6-sol/)
  assert.match(row.notes, /Exceptional use only/)
  assert.match(row.notes, /complexity-5 work or explicit lead\/operator selection/)

  assert.equal(isExceptionalUseModel('codex', 'gpt-6-astra'), true)
  assert.equal(isExceptionalUseModel('codex', 'gpt-5.6-sol'), false)
  assert.equal(isExceptionalUseModel('codex', 'gpt-6.1-sol'), false)

  await db.close()
})

test('fresh capability seed includes GPT-6.1 Sol tier 6 and Claude Sonnet 5.5 at operator-selected tier 4', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    assert.equal(resolveCapabilityTier('codex', 'gpt-6.1-sol', sqlite), 6)
    assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-5-5', sqlite), 4)
  } finally {
    await db.close()
  }
})

test('frontier backfill adds GPT-6.1 Sol and Claude Sonnet 5.5 to an existing database without overwriting operator rows', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6.1-sol'`).run()
    sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-sonnet-5-5'`).run()
    sqlite.prepare(`UPDATE agent_capabilities SET capability_tier = 2, notes = 'operator override' WHERE family = 'claude' AND model = 'claude-sonnet-4-6'`).run()

    backfillCapabilityMatrix(sqlite)
    backfillCapabilityMatrix(sqlite)

    assert.equal(resolveCapabilityTier('codex', 'gpt-6.1-sol', sqlite), 6)
    assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-5-5', sqlite), 4)
    assert.equal(resolveCapabilityTier('claude', 'claude-sonnet-4-6', sqlite), 2)
    const rows = sqlite.prepare(
      `SELECT family, model, COUNT(*) as n FROM agent_capabilities
       WHERE (family = 'codex' AND model = 'gpt-6.1-sol') OR (family = 'claude' AND model = 'claude-sonnet-5-5')
       GROUP BY family, model ORDER BY family, model`
    ).all() as Array<{ family: string; model: string; n: number }>
    assert.deepEqual(rows.map((row) => row.n), [1, 1])
  } finally {
    await db.close()
  }
})

test('GPT-6.1 Sol medium can claim a complexity-5 review with model and effort stored separately', async () => {
  const db = await createTestMemoryDb()
  try {
    const service = new MemoryService(db, { namespace: 'work' } as any)
    const workspaceId = 'ws-gpt-6-1-review'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/tmp'] })
    const implementer = await service.registerAgentInstance({
      workspaceId,
      family: 'human',
      roles: ['dev'],
      metadata: { nonTerminal: true }
    })
    const reviewer = await service.registerAgentInstance({
      workspaceId,
      family: 'codex',
      roles: ['reviewer'],
      model: 'gpt-6.1-sol',
      effortLevel: 'medium',
      metadata: { nonTerminal: true }
    })
    assert.equal(reviewer.model, 'gpt-6.1-sol')
    assert.equal(reviewer.metadata?.model, 'gpt-6.1-sol')
    assert.equal(reviewer.metadata?.effortLevel, 'medium')

    const task = await service.createTaskAsync({
      listId: `work::workspace-${workspaceId}`,
      title: 'Complex review',
      status: 'ready',
      priority: 0,
      complexity: 5,
      actorAgent: 'human',
      metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: implementer.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: implementer.id })
    const claimed = await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    assert.equal(claimed.status, 'review_in_progress')
    assert.equal(claimed.metadata?.assignedAgentId, reviewer.id)
  } finally {
    await db.close()
  }
})

test('backfillCapabilityMatrix: gpt-6-astra reaches an already-seeded database without re-tiering a sibling row', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6-astra'`).run()
  sqlite.prepare(
    `UPDATE agent_capabilities SET capability_tier = 4 WHERE family = 'codex' AND model = 'gpt-5.6-sol'`
  ).run()
  const exactRow = sqlite.prepare(`SELECT COUNT(*) as n FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6-astra'`)
  assert.deepEqual(exactRow.get(), { n: 0 })
  assert.equal(resolveCapabilityTier('codex', 'gpt-6-astra', sqlite), 6, 'the newer Astra row supplies the model-line fallback')

  backfillCapabilityMatrix(sqlite)
  backfillCapabilityMatrix(sqlite)

  assert.equal(resolveCapabilityTier('codex', 'gpt-6-astra', sqlite), 6)
  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-sol', sqlite), 4, 'an operator tier on a sibling row survives the backfill')

  assert.deepEqual(exactRow.get(), { n: 1 })

  await db.close()
})

const CODEX_PICKER_MODELS = [
  'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra',
  'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5'
]

test('resolveCapabilityTier: every model in the current Codex picker has an explicit active row', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()
  const active = sqlite.prepare(
    `SELECT model, capability_tier as tier, notes FROM agent_capabilities WHERE family = 'codex' AND status = 'active'`
  ).all() as Array<{ model: string; tier: number; notes: string }>
  const byModel = new Map(active.map((row) => [row.model, row]))

  assert.deepEqual(CODEX_PICKER_MODELS.filter((model) => !byModel.has(model)), [])
  assert.equal(byModel.has('gpt-5.6-lun'), false, 'the misspelled id is no longer seeded')
  assert.equal(byModel.get('gpt-6.2-sol')?.tier, 6)
  assert.equal(byModel.get('gpt-6.2-astra')?.tier, 6)
  assert.equal(byModel.get('gpt-6.3-astra')?.tier, 6)
  assert.equal(resolveCapabilityTier('codex', 'GPT-6.3-Astra medium', sqlite), 6)
  assert.equal(isExceptionalUseModel('codex', 'GPT-6.3-Astra medium'), true)
  assert.equal(resolveCapabilityTier('codex', 'GPT-6.2-Sol high', sqlite), 6)
  assert.equal(resolveCapabilityTier('codex', 'GPT-6.2-Astra (ultra)', sqlite), 6)
  assert.equal(isExceptionalUseModel('codex', 'GPT-6.2-Sol high'), false)
  assert.equal(isExceptionalUseModel('codex', 'GPT-6.2-Astra (ultra)'), true)
  assert.equal(isExceptionalUseModel('codex', 'gpt-6.2-astra-preview'), false)
  assert.equal(byModel.get('gpt-6-sol')?.tier, 5)
  assert.equal(byModel.get('gpt-6-luna')?.tier, 4)
  assert.equal(byModel.get('gpt-5.6-luna')?.tier, 4)
  for (const model of ['gpt-6-sol', 'gpt-6-luna']) {
    assert.match(byModel.get(model)?.notes || '', /Provisional/)
    assert.match(byModel.get(model)?.notes || '', /picker order is not a ranking; benchmark evidence pending/)
    assert.equal(isExceptionalUseModel('codex', model), false)
  }
  assert.equal(isExceptionalUseModel('codex', 'gpt-6-astra'), true)
  await db.close()
})

test('backfillCapabilityMatrix: an existing database gains the GPT-6 lanes and gpt-5.6-luna without losing operator edits', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  sqlite.prepare(
    `DELETE FROM agent_capabilities WHERE family = 'codex' AND model IN ('gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna')`
  ).run()
  sqlite.prepare(
    `INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
     VALUES ('legacy-lun', 'codex', 'gpt-5.6-lun', 2, 'active', 'operator note', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`
  ).run()
  sqlite.prepare(
    `UPDATE agent_capabilities SET capability_tier = 5, notes = 'operator override' WHERE family = 'codex' AND model = 'gpt-6-astra'`
  ).run()
  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-luna', sqlite), 4, 'the variant default applies before backfill')

  backfillCapabilityMatrix(sqlite)
  backfillCapabilityMatrix(sqlite)

  assert.equal(resolveCapabilityTier('codex', 'gpt-6-sol', sqlite), 6)
  assert.equal(resolveCapabilityTier('codex', 'gpt-6-luna', sqlite), 4)
  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-luna', sqlite), 2, 'the operator tier on the misspelled row carries over')
  assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-lun', sqlite), FALLBACK_CAPABILITY_TIER, 'the misspelled row is retired')
  const astra = sqlite.prepare(
    `SELECT capability_tier as tier, notes FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6-astra'`
  ).get() as { tier: number; notes: string }
  assert.deepEqual(astra, { tier: 5, notes: 'operator override' })
  const counts = sqlite.prepare(
    `SELECT model, COUNT(*) as n FROM agent_capabilities WHERE family = 'codex' AND model IN ('gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna') GROUP BY model`
  ).all() as Array<{ model: string; n: number }>
  assert.deepEqual(counts.map((row) => row.n), [1, 1, 1])
  const newRows = sqlite.prepare(
    `SELECT model, capability_tier as tier FROM agent_capabilities
     WHERE family = 'codex' AND model IN ('gpt-6.2-sol', 'gpt-6.2-astra') AND status = 'active' ORDER BY model`
  )
  assert.deepEqual(newRows.all(), [{ model: 'gpt-6.2-astra', tier: 6 }, { model: 'gpt-6.2-sol', tier: 6 }])
  sqlite.prepare(`UPDATE agent_capabilities SET capability_tier = 5, notes = 'operator override' WHERE family = 'codex' AND model = 'gpt-6.2-sol'`).run()
  backfillCapabilityMatrix(sqlite)
  assert.deepEqual(newRows.all(), [{ model: 'gpt-6.2-astra', tier: 6 }, { model: 'gpt-6.2-sol', tier: 5 }])
  assert.equal(sqlite.prepare(`SELECT notes FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6.2-sol'`).pluck().get(), 'operator override')

  const astra63 = sqlite.prepare(
    `SELECT capability_tier as tier FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6.3-astra' AND status = 'active'`
  )
  assert.deepEqual(astra63.get(), { tier: 6 })
  sqlite.prepare(`UPDATE agent_capabilities SET capability_tier = 5 WHERE family = 'codex' AND model = 'gpt-6.3-astra'`).run()
  backfillCapabilityMatrix(sqlite)
  assert.deepEqual(astra63.get(), { tier: 5 })

  await db.close()
})

test('SQLite backfill keeps an operator row inserted after the absence check', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    sqlite.exec(`
      DELETE FROM agent_capabilities WHERE family = 'codex' AND model = 'gpt-6.2-sol';
      CREATE TRIGGER operator_wins_before_seed BEFORE INSERT ON agent_capabilities
      WHEN NEW.family = 'codex' AND NEW.model = 'gpt-6.2-sol' AND NEW.status = 'active'
      BEGIN
        INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at, retired_at)
        VALUES ('operator-sol', 'codex', 'gpt-6.2-sol', 4, 'retired', 'operator note', '2026-11-17', '2026-11-17', '2026-11-17');
      END;
    `)

    backfillCapabilityMatrix(sqlite)

    const row = sqlite.prepare(`SELECT id, capability_tier as tier, status, notes, retired_at FROM agent_capabilities
      WHERE family = 'codex' AND model = 'gpt-6.2-sol'`).get()
    assert.deepEqual(row, { id: 'operator-sol', tier: 4, status: 'retired', notes: 'operator note', retired_at: '2026-11-17' })
  } finally {
    await db.close()
  }
})

test('backfillCapabilityMatrix: OpenCode models are backfilled idempotently on existing databases without overwriting manual edits', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  // Verify initial tier
  assert.equal(resolveCapabilityTier('opencode', 'opencode-go/glm-5.3', sqlite), 5)

  // Simulate an operator customized tier and notes
  sqlite.prepare(
    `UPDATE agent_capabilities SET capability_tier = 6, notes = 'Operator customized tier 6' WHERE family = 'opencode' AND model = 'opencode-go/glm-5.3'`
  ).run()

  // Run backfill again
  backfillCapabilityMatrix(sqlite)

  // Verify custom tier and notes are preserved (not overwritten)
  assert.equal(resolveCapabilityTier('opencode', 'opencode-go/glm-5.3', sqlite), 6)
  const row = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ?`
  ).get('opencode', 'opencode-go/glm-5.3') as { notes: string }
  assert.equal(row.notes, 'Operator customized tier 6')

  // Now delete the row and run backfill to verify idempotent insertion
  sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'opencode' AND model = 'opencode-go/glm-5.3'`).run()
  assert.equal(resolveCapabilityTier('opencode', 'opencode-go/glm-5.3', sqlite), FALLBACK_CAPABILITY_TIER)

  backfillCapabilityMatrix(sqlite)
  assert.equal(resolveCapabilityTier('opencode', 'opencode-go/glm-5.3', sqlite), 5)

  // Running backfill twice should not create duplicates or error
  backfillCapabilityMatrix(sqlite)
  const count = sqlite.prepare(
    `SELECT COUNT(*) as n FROM agent_capabilities WHERE family = 'opencode' AND model = 'opencode-go/glm-5.3'`
  ).get() as { n: number }
  assert.equal(count.n, 1)

  await db.close()
})

test('executionHint: invalid value throws on createTask', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  const wsId = 'ws-exec-hint'
  service.upsertWorkspace({ id: wsId, title: 'Execution Hint Test', paths: ['/tmp/ws-exec-hint'] })

  assert.throws(
    () => service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Bad hint task',
      status: 'draft',
      metadata: { namespace: 'work', workspaceId: wsId, executionHint: 'turbo' }
    }),
    /Invalid executionHint/
  )
  await db.close()
})

test('executionHint: valid values "deep" and "quick" are accepted', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    agentHeartbeatTtlMs: 60_000
  })

  const wsId = 'ws-exec-hint-valid'
  service.upsertWorkspace({ id: wsId, title: 'Execution Hint Valid', paths: ['/tmp/ws-exec-hint-valid'] })

  const listId = `work::workspace-${wsId}`
  assert.doesNotThrow(() => service.createTask({
    listId,
    title: 'Deep task',
    status: 'draft',
    metadata: { namespace: 'work', workspaceId: wsId, executionHint: 'deep' }
  }))
  assert.doesNotThrow(() => service.createTask({
    listId,
    title: 'Quick task',
    status: 'draft',
    metadata: { namespace: 'work', workspaceId: wsId, executionHint: 'quick' }
  }))
  await db.close()
})

test('isExceptionalUseModel: Claude Fable is fenced under every shipped spelling, and siblings are not', async () => {
  // Task 83afe3a9: the catalogue already described Fable as token-heavy special-case-only, but
  // the fence listed Astra alone, so a live Claude agent switched to Fable stayed in routine
  // rotation. Fable ships under several ids at once, and a missed spelling fails open - the
  // expensive model keeps taking ordinary work - so every shipped form is asserted here.
  for (const model of [
    'claude-fable-5',
    'claude-fable-5-1',
    'claude-fable-5-1[1m]',
    'claude-fable-6',
    '  Claude-Fable-5-1  '
  ]) {
    assert.equal(isExceptionalUseModel('claude', model), true, `${model} must be exceptional-use`)
  }

  // Sibling Claude models must keep taking routine work.
  // Opus 5.5 included: it is routed by the general cheapest-capable rule, not fenced (task c920f735).
  for (const model of ['claude-opus-5', 'claude-opus-5[1m]', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'claude-sonnet-5', 'claude-haiku-4-5']) {
    assert.equal(isExceptionalUseModel('claude', model), false, `${model} must stay routinely routable`)
  }

  // The prefix is family-scoped: a same-named model under another family is not fenced by it.
  assert.equal(isExceptionalUseModel('codex', 'claude-fable-5'), false)
  // Astra regression: the exact-id set still works and is unaffected by the prefix branch.
  assert.equal(isExceptionalUseModel('codex', 'gpt-6-astra'), true)
  assert.equal(isExceptionalUseModel('codex', 'gpt-5.6-sol'), false)
  assert.equal(isExceptionalUseModel('codex', 'gpt-6.1-sol'), false)
  assert.equal(isExceptionalUseModel(null, 'claude-fable-5'), false)
  assert.equal(isExceptionalUseModel('claude', null), false)
})

test('resolveCapabilityTier: claude-opus-5-5 is seeded at tier 6 with provisional notes and preserves legacy Opus rows', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  assert.equal(resolveCapabilityTier('claude', 'claude-opus-5-5', sqlite), 6)
  assert.equal(resolveCapabilityTier('claude', 'opus-5-5', sqlite), FALLBACK_CAPABILITY_TIER)

  // Historical Opus entries use the current variant tier
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-4-8', sqlite), 6)
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-4-7', sqlite), 6)

  const row = sqlite.prepare(
    `SELECT notes FROM agent_capabilities WHERE family = ? AND model = ? AND status = 'active' LIMIT 1`
  ).get('claude', 'claude-opus-5-5') as { notes: string } | undefined
  assert.ok(row, 'claude-opus-5-5 should have an active row')
  assert.match(row.notes, /Provisional Claude top lane/)
  assert.match(row.notes, /Astra\/Fable-level capability/)
  assert.match(row.notes, /only when no cheaper capable agent is idle/)
  assert.equal(isExceptionalUseModel('claude', 'claude-opus-5-5'), false)
  assert.match(row.notes, /benchmark evidence pending/)

  await db.close()
})

test('backfillCapabilityMatrix: claude-opus-5-5 reaches an already-seeded database without overwriting manual operator tier edits', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()

  sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-opus-5-5'`).run()
  sqlite.prepare(
    `UPDATE agent_capabilities SET capability_tier = 4 WHERE family = 'claude' AND model = 'claude-opus-4-8'`
  ).run()
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-5-5', sqlite), 6, 'the variant policy supplies tier 6 before backfill')

  backfillCapabilityMatrix(sqlite)
  backfillCapabilityMatrix(sqlite)

  assert.equal(resolveCapabilityTier('claude', 'claude-opus-5-5', sqlite), 6)
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-4-8', sqlite), 4, 'an operator tier on a sibling row survives the backfill')

  const count = sqlite.prepare(
    `SELECT COUNT(*) as n FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-opus-5-5'`
  ).get() as { n: number }
  assert.equal(count.n, 1)

  await db.close()
})

test('postgres: resolveCapabilityTierAsync seeds claude-opus-5-5 at tier 6 and backfills idempotently', async () => {
  const db = await createTestMemoryDb({ dbEngine: 'postgres' })
  const pool = db.getAdapter().requirePostgres()

  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-5-5', pool), 6)
  assert.equal(await resolveCapabilityTierAsync('claude', 'opus-5-5', pool), FALLBACK_CAPABILITY_TIER)

  // Older Opus rows resolve to the current variant tier
  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-4-8', pool), 6)
  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-4-7', pool), 6)

  // Test backfill idempotence and preserving manual edits
  await pool.query(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-opus-5-5'`)
  await pool.query(`UPDATE agent_capabilities SET capability_tier = 4 WHERE family = 'claude' AND model = 'claude-opus-4-8'`)
  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-5-5', pool), 6, 'the variant policy supplies tier 6 before backfill')

  await backfillCapabilityMatrixAsync(pool)
  await backfillCapabilityMatrixAsync(pool)

  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-5-5', pool), 6)
  assert.equal(await resolveCapabilityTierAsync('claude', 'claude-opus-4-8', pool), 4, 'operator tier survives backfill')

  await db.close()
})

test('claude-opus-5-5 resolves at tier 6 under both live spellings, and an operator edit survives backfill', async () => {
  const db = await createTestMemoryDb()
  const sqlite = db.getAdapter().requireSqlite()
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-5-5', sqlite), 6)
  assert.equal(resolveCapabilityTier('claude', 'claude-opus-5-5[1m]', sqlite), 6)

  sqlite.prepare(`DELETE FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-opus-5-5[1m]'`).run()
  sqlite.prepare(
    `UPDATE agent_capabilities SET capability_tier = 4, notes = 'operator override' WHERE family = 'claude' AND model = 'claude-opus-5-5'`
  ).run()
  backfillCapabilityMatrix(sqlite)

  assert.equal(resolveCapabilityTier('claude', 'claude-opus-5-5[1m]', sqlite), 6, 'the missing spelling is backfilled')
  const edited = sqlite.prepare(
    `SELECT capability_tier as tier, notes FROM agent_capabilities WHERE family = 'claude' AND model = 'claude-opus-5-5'`
  ).get() as { tier: number; notes: string }
  assert.deepEqual(edited, { tier: 4, notes: 'operator override' })
  await db.close()
})

test('resolveCapabilityTier: GPT-6.1 Terra and Gemini 4 Argon resolve every observed spelling to their own row', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    for (const model of ['gpt-6.1-terra', 'GPT-6.1 Terra', 'GPT-6.1-Terra high', 'GPT-6.1 Terra (ultra)']) {
      assert.equal(resolveCapabilityTier('codex', model, sqlite), 5, model)
    }
    assert.equal(resolveCapabilityTier('codex', 'gpt-5.6-terra', sqlite), 5, 'the 5.6 Terra lane keeps its own row')
    for (const model of ['gemini-4-argon', 'gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high', 'Gemini 4 Argon', 'Gemini 4 Argon (High)']) {
      assert.equal(resolveCapabilityTier('antigravity', model, sqlite), 6, model)
    }
    // An unlisted numeric Terra release now inherits its explicit model line.
    assert.equal(resolveCapabilityTier('codex', 'gpt-6-terra', sqlite), 5)
    for (const [family, model] of [
      ['codex', 'gpt-6.1-terra-preview'], ['antigravity', 'gemini-4-argon-xhigh'],
      ['antigravity', 'gemini-4-flash'], ['codex', 'gemini-4-argon'], ['antigravity', 'gpt-6.1-terra']
    ]) {
      assert.equal(resolveCapabilityTier(family, model, sqlite), FALLBACK_CAPABILITY_TIER, `${family} ${model}`)
    }
    const notes = sqlite.prepare(
      `SELECT model, notes FROM agent_capabilities WHERE (family = 'codex' AND model = 'gpt-6.1-terra') OR (family = 'antigravity' AND model = 'gemini-4-argon') ORDER BY model`
    ).all() as Array<{ model: string; notes: string }>
    assert.equal(notes.length, 2)
    const notesByModel = new Map(notes.map(row => [row.model, row.notes]))
    assert.match(notesByModel.get('gpt-6.1-terra') ?? '', /Provisional .*operator calibration .*benchmark evidence pending/)
    assert.match(notesByModel.get('gemini-4-argon') ?? '', /Operator calibration .*AA Intelligence Index 50 at high/)
    assert.equal(isExceptionalUseModel('codex', 'gpt-6.1-terra'), false)
    assert.equal(isExceptionalUseModel('antigravity', 'gemini-4-argon'), false)
  } finally {
    await db.close()
  }
})

test('effort: the GPT-6.1 ultra label scores as the top ultracode effort instead of unknown', () => {
  assert.equal(effortModifierFor('ultra'), effortModifierFor('ultracode'))
  assert.equal(buildAgentScore({ modelTier: 4, harnessTier: 5, effortLevel: 'ultra' }).effortLevel, 'ultracode')
  assert.notEqual(effortModifierFor('ultra'), effortModifierFor('unknown'))
})

test('backfillCapabilityMatrix: an existing database gains Terra 6.1 and Argon without overriding operator rows', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    sqlite.prepare(`DELETE FROM agent_capabilities WHERE (family = 'codex' AND model = 'gpt-6.1-terra') OR (family = 'antigravity' AND model = 'gemini-4-argon')`).run()
    assert.equal(resolveCapabilityTier('codex', 'GPT-6.1 Terra', sqlite), 5)
    assert.equal(resolveCapabilityTier('antigravity', 'gemini-4-argon-high', sqlite), FALLBACK_CAPABILITY_TIER)

    backfillCapabilityMatrix(sqlite)
    assert.equal(resolveCapabilityTier('codex', 'GPT-6.1 Terra', sqlite), 5)
    assert.equal(resolveCapabilityTier('antigravity', 'gemini-4-argon-high', sqlite), 6)

    sqlite.prepare(`UPDATE agent_capabilities SET capability_tier = 3, notes = 'operator Terra' WHERE family = 'codex' AND model = 'gpt-6.1-terra'`).run()
    sqlite.prepare(`UPDATE agent_capabilities SET capability_tier = 5, notes = 'operator Argon' WHERE family = 'antigravity' AND model = 'gemini-4-argon'`).run()
    // An operator row under an exact reported label wins over the shared canonical row.
    sqlite.prepare(`INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
      VALUES ('operator-argon-low', 'antigravity', 'gemini-4-argon-low', 3, 'active', 'operator low lane', datetime('now'), datetime('now'))`).run()
    backfillCapabilityMatrix(sqlite)
    backfillCapabilityMatrix(sqlite)

    assert.equal(resolveCapabilityTier('codex', 'gpt-6.1-terra', sqlite), 3)
    assert.equal(resolveCapabilityTier('antigravity', 'Gemini 4 Argon', sqlite), 5)
    assert.equal(resolveCapabilityTier('antigravity', 'gemini-4-argon-low', sqlite), 3)
    const rows = sqlite.prepare(
      `SELECT family, model, capability_tier as tier, notes, COUNT(*) OVER (PARTITION BY family, model) as n FROM agent_capabilities
       WHERE (family = 'codex' AND model = 'gpt-6.1-terra') OR (family = 'antigravity' AND model = 'gemini-4-argon') ORDER BY family, model`
    ).all() as Array<{ family: string; model: string; tier: number; notes: string; n: number }>
    assert.deepEqual(rows, [
      { family: 'antigravity', model: 'gemini-4-argon', tier: 5, notes: 'operator Argon', n: 1 },
      { family: 'codex', model: 'gpt-6.1-terra', tier: 3, notes: 'operator Terra', n: 1 }
    ])
  } finally {
    await db.close()
  }
})

// Routing reads the capability rows through an in-memory map rather than the DB resolver, and an
// agent may be registered under any supported spelling (finding 2495ba83), so routing must use the
// same exact-first, canonical-fallback lookup and keep an exact operator row in force (7212debb).
test('capability routing resolves registered Terra 6.1 and Argon labels like the DB resolver, exact operator rows first', async () => {
  const db = await createTestMemoryDb()
  try {
    const sqlite = db.getAdapter().requireSqlite()
    const agent = (family: string, model: string, effortLevel?: string) =>
      ({ family, model, metadata: effortLevel ? { effortLevel } : {} }) as any
    const routedTier = (family: string, model: string, effortLevel?: string) =>
      resolveAgentTierFromMap(agent(family, model, effortLevel), capabilityTierMapFrom(listCapabilities(sqlite)))
    const fallbackTier = routedTier('antigravity', 'unrecognized-model')

    for (const model of ['gpt-6.1-terra', 'GPT-6.1 Terra', 'GPT-6.1-Terra high']) {
      assert.equal(routedTier('codex', model), routedTier('codex', 'gpt-6.1-terra'), model)
    }
    for (const model of ['gemini-4-argon-high', 'Gemini 4 Argon (High)', 'Gemini 4 Argon']) {
      assert.equal(routedTier('antigravity', model, 'high'), routedTier('antigravity', 'gemini-4-argon', 'high'), model)
    }
    assert.ok(routedTier('antigravity', 'gemini-4-argon') > fallbackTier, 'the canonical Argon row is in force')
    assert.equal(routedTier('antigravity', 'gemini-4-argon-xhigh'), fallbackTier, 'an unsupported variant is not upgraded')
    assert.equal(routedTier('codex', 'gpt-6.1-terra-preview'), routedTier('codex', 'unrecognized-model'))

    sqlite.prepare(`INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
      VALUES ('operator-argon-low', 'antigravity', 'gemini-4-argon-low', 1, 'active', 'operator low lane', datetime('now'), datetime('now'))`).run()
    assert.equal(resolveCapabilityTier('antigravity', 'gemini-4-argon-low', sqlite), 1)
    assert.ok(routedTier('antigravity', 'gemini-4-argon-low', 'low') < routedTier('antigravity', 'gemini-4-argon', 'low'),
      'routing keeps the exact operator row for a registered variant label')

    // The same holds for Codex display labels an operator already tiered (finding 50cfa0d0).
    for (const [model, canonical] of [['GPT-6.1 Terra', 'gpt-6.1-terra'], ['GPT-6.1-Sol medium', 'gpt-6.1-sol']]) {
      sqlite.prepare(`INSERT INTO agent_capabilities (id, family, model, capability_tier, status, notes, added_at, updated_at)
        VALUES (?, 'codex', ?, 1, 'active', 'operator display-label row', datetime('now'), datetime('now'))`).run(`operator-${canonical}`, model)
      assert.equal(resolveCapabilityTier('codex', model, sqlite), 1, model)
      assert.ok(routedTier('codex', model) < routedTier('codex', canonical), `routing keeps the exact operator row for ${model}`)
      assert.equal(resolveCapabilityTier('codex', canonical, sqlite) > 1, true, `${canonical} keeps its own row`)
    }
  } finally {
    await db.close()
  }
})
