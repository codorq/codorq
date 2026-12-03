import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { MemoryDb } from '../src/db/index.js'
import { startWebServer } from '../src/web/server.js'
import { partialMemoryConfig } from './support/memory-db.js'

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, () => {
      const port = (srv.address() as any).port
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function withServer(run: (base: string) => Promise<void>) {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const port = await getFreePort()
  const runtime = await startWebServer({
    host: '127.0.0.1',
    port,
    db
  })
  try {
    await run(`http://127.0.0.1:${port}`)
  } finally {
    await runtime.close()
    await db.close()
  }
}

test('GET /api/admin/agent-capabilities returns seeded capabilities including OpenCode models', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/admin/agent-capabilities`)
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; capabilities: Array<{ family: string; model: string; capabilityTier: number }> }
    assert.equal(body.ok, true)
    assert.ok(Array.isArray(body.capabilities))
    assert.ok(body.capabilities.length > 0)

    const glm = body.capabilities.find((c) => c.family === 'opencode' && c.model === 'opencode-go/glm-5.3')
    assert.ok(glm, 'opencode-go/glm-5.3 should be listed in capabilities')
    assert.equal(glm.capabilityTier, 5)

    const fable = body.capabilities.find((c) => c.family === 'claude' && c.model === 'claude-fable-5')
    assert.ok(fable, 'claude-fable-5 should be listed in capabilities')
    assert.equal(fable.capabilityTier, 6)
  })
})

test('POST /api/admin/agent-capabilities accepts tier 6 and rejects tiers outside 1..6', async () => {
  await withServer(async (base) => {
    // Valid tier 6
    const res6 = await fetch(`${base}/api/admin/agent-capabilities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        family: 'opencode',
        model: 'opencode-go/glm-5.3',
        capabilityTier: 6,
        notes: 'Operator upgraded to tier 6'
      })
    })
    assert.equal(res6.status, 200)
    const body6 = await res6.json() as { ok: boolean; capability: { capabilityTier: number } }
    assert.equal(body6.ok, true)
    assert.equal(body6.capability.capabilityTier, 6)

    // Invalid tier 7
    const res7 = await fetch(`${base}/api/admin/agent-capabilities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        family: 'opencode',
        model: 'opencode-go/glm-5.3',
        capabilityTier: 7
      })
    })
    assert.equal(res7.status, 400)
    const body7 = await res7.json() as { ok: boolean; error: string }
    assert.equal(body7.ok, false)
    assert.equal(body7.error, 'capabilityTier must be a number between 1 and 6.')

    // Invalid tier 0
    const res0 = await fetch(`${base}/api/admin/agent-capabilities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        family: 'opencode',
        model: 'opencode-go/glm-5.3',
        capabilityTier: 0
      })
    })
    assert.equal(res0.status, 400)
    const body0 = await res0.json() as { ok: boolean; error: string }
    assert.equal(body0.ok, false)
    assert.equal(body0.error, 'capabilityTier must be a number between 1 and 6.')
  })
})

test('AdminTab UI consistently supports capability tiers 1 through 6', () => {
  const repoRoot = new URL('..', import.meta.url).pathname
  const adminTab = readFileSync(join(repoRoot, 'web/src/AdminTab.tsx'), 'utf-8')

  assert.ok(
    adminTab.includes('capability tier 1–6'),
    'AdminTab description should mention capability tier 1–6'
  )
  assert.ok(
    adminTab.includes('Tier (1–6):'),
    'AdminTab form label should specify Tier (1–6):'
  )
  assert.ok(
    adminTab.includes('min={1} max={6}'),
    'AdminTab input bounds should be min={1} max={6}'
  )
  assert.equal(
    adminTab.includes('min={1} max={5}'),
    false,
    'AdminTab must not cap tier input at max={5}'
  )
})

test('AdminTab refresh uses Promise.allSettled to isolate sibling failures and preserve capability visibility', () => {
  const repoRoot = new URL('..', import.meta.url).pathname
  const adminTab = readFileSync(join(repoRoot, 'web/src/AdminTab.tsx'), 'utf-8')

  assert.ok(
    adminTab.includes('Promise.allSettled'),
    'AdminTab refresh must use Promise.allSettled instead of Promise.all to avoid all-or-nothing failures'
  )
  assert.ok(
    adminTab.includes('capRes.status === \'fulfilled\''),
    'AdminTab refresh must check capRes status independently'
  )
})
