import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// A test that POSTs twice to its own spawned MCP runtime can spend longer between the two calls
// than the server's 5s keep-alive idle timeout — seeding fixtures, awaiting a scheduler tick, or
// simply being starved of CPU while the rest of the suite runs in parallel. Node's fetch reuses the
// pooled socket the server has meanwhile closed, and the second POST fails with a bare
// `TypeError: fetch failed` that reads like a product defect and is not reproducible in isolation.
//
// `Connection: close` costs one socket per call and removes the race entirely.
//
// This guard exists because the fix was first applied to one file while thirteen siblings carried
// the same copy-pasted helper (finding 8f4ea69f): two full-suite runs looked green and the third
// went red on `workspace-bootstrap-default-compact`. The helper is duplicated because the files
// need different return contracts — some throw on `json.error`, some assert the status, one returns
// only `result` — so a single shared helper was deliberately not forced on them. The invariant that
// matters is narrow enough to check on the source text instead.
const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url))
// This file names the pattern it looks for, so it would otherwise flag itself.
const SELF = path.basename(fileURLToPath(import.meta.url))
const HELPER = /async function mcpCall[\s\S]*?\n\}/g
const CONNECTION_CLOSE = /['"]?[Cc]onnection['"]?\s*:\s*['"]close['"]/

test('every local mcpCall helper closes its connection instead of reusing a keep-alive socket', () => {
  const offenders: string[] = []
  let helpersChecked = 0

  for (const entry of readdirSync(TESTS_DIR)) {
    if (!entry.endsWith('.test.ts') || entry === SELF) continue
    const source = readFileSync(path.join(TESTS_DIR, entry), 'utf-8')
    for (const [helper] of source.matchAll(HELPER)) {
      // Only helpers that actually open a socket are in scope.
      if (!helper.includes('fetch(')) continue
      helpersChecked += 1
      if (!CONNECTION_CLOSE.test(helper)) offenders.push(entry)
    }
  }

  assert.ok(helpersChecked >= 14, `expected to find the known mcpCall helpers, saw ${helpersChecked}`)
  assert.deepEqual(
    offenders,
    [],
    'these mcpCall helpers reuse a keep-alive socket and will flake under full-suite load; ' +
      "add `Connection: close` to the request headers:\n" + offenders.join('\n')
  )
})
