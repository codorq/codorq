import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Task 4b15c039. The approved fleet/restart brief (summary d972f619) states that a takeover request
// whose incumbent and target session ids are identical is invalid and must never authorize one.
// The authorization side already holds - resolveTakeoverTargetAsync returns null in that case - but
// CREATION did not, so the CLI raised approval 627c94d0 on 2026-09-09 for a self-targeted request
// and asked the operator to grant something that could authorize nothing.
//
// The fixture is seeded through the CLI against a temp CODORQ_DIR, because the guard reads the
// agent's live session from the store. An earlier version of this test ran against an empty store,
// where the agent lookup fails first and the assertion passes whether or not the guard exists.

const SESSION = 'sess-incumbent-4b15c039'

function cli(args: string[], dir: string) {
  return spawnSync('npx', ['tsx', 'src/index.ts', ...args], {
    encoding: 'utf-8',
    env: { ...process.env, CODORQ_DIR: dir, CODORQ_DB_ENGINE: 'sqlite', NODE_ENV: 'test' }
  })
}

function seed(dir: string): string {
  const ws = cli(['workspace-upsert', '--id', 'ws-takeover', '--title', 'WS', '--path', join(dir, 'proj')], dir)
  assert.equal(ws.status, 0, `workspace-upsert failed: ${ws.stdout}${ws.stderr}`)

  const reg = cli(['agent-register', '--workspace', 'ws-takeover', '--family', 'claude', '--roles', 'dev', '--session', SESSION], dir)
  assert.equal(reg.status, 0, `agent-register failed: ${reg.stdout}${reg.stderr}`)
  const agentId = (reg.stdout.match(/"(?:agentId|id)"\s*:\s*"([^"]+)"/) || [])[1]
  assert.ok(agentId, `could not read the agent id from: ${reg.stdout}`)
  return agentId
}

test('a takeover request targeting the session the agent already holds is refused and creates nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-takeover-self-'))
  try {
    const agentId = seed(dir)

    const selfTargeted = cli([
      'session-takeover-request',
      '--workspace', 'ws-takeover',
      '--agent-id', agentId,
      '--session-id', SESSION
    ], dir)

    assert.notEqual(selfTargeted.status, 0, 'a self-targeted request must fail')
    assert.match(`${selfTargeted.stdout}${selfTargeted.stderr}`, /displaces nothing|planned-restart recovery/)
    assert.doesNotMatch(selfTargeted.stdout, /"approvalId"/, 'no approval may be created')

    // The other half, without which this passes for any reason at all: a genuine displacement is
    // still allowed. If the guard were over-broad, or the fixture were failing for an unrelated
    // reason, this assertion would catch it.
    const legitimate = cli([
      'session-takeover-request',
      '--workspace', 'ws-takeover',
      '--agent-id', agentId,
      '--session-id', 'sess-a-genuinely-different-one'
    ], dir)

    assert.equal(legitimate.status, 0, `a real displacement must still be requestable: ${legitimate.stderr}`)
    assert.match(legitimate.stdout, /"approvalId"/, 'a real displacement must produce an approval')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
