import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSelection } from '../src/setup/contracts.js'
import { setupSnapshot } from '../src/setup/state.js'
import { inspectSetupPrerequisites } from '../src/setup/probes.js'

test('selection accepts only fixed clients, rejects arbitrary fields and normalizes duplicates', () => {
  assert.deepEqual(parseSelection({ families: [] }), [])
  assert.deepEqual(parseSelection({ families: ['codex', 'codex'] }), ['codex'])
  for (const value of [null, [], {}, { command: 'true' }, { families: ['shell'] },
    { families: [], path: '/private' }, { families: 'codex' }, { families: [1] },
    { families: ['codex', 'codex', 'codex', 'codex', 'codex'] }]) assert.equal(parseSelection(value), null)
})

test('absent, corrupt or unreachable storage is never classified fresh', () => {
  for (const readable of [true, false]) {
    const value = setupSnapshot({ record: null, readable }, '0.5.0')
    assert.equal(value.mode, 'unknown')
    assert.equal(value.installAvailable, false)
    assert.equal(value.checkedAt, null)
    assert.deepEqual(value.checks, [])
  }
})

test('existing record always routes to status and preserves only safe version metadata', () => {
  const value = setupSnapshot({ record: { version: '0.4.1', recordedAt: '2026-10-01T00:00:00Z' }, readable: true }, '0.5.0')
  assert.equal(value.mode, 'existing')
  assert.equal(value.installedVersion, '0.4.1')
  assert.equal(value.installAvailable, false)
  assert.deepEqual(Object.keys(value).sort(), ['checkedAt', 'checks', 'installAvailable', 'installedVersion', 'mode', 'stage', 'targetVersion'])
})

for (const platform of ['darwin', 'linux', 'win32'] as const) {
  test(`${platform}: required Node/PG, optional terminal and only selected clients`, () => {
    const checks = inspectSetupPrerequisites(['codex'], 'v22.21.1', platform)
    assert.deepEqual(checks.map(check => [check.id, check.required, check.status]), [
      ['node', true, platform === 'win32' ? 'unknown' : 'pass'], ['postgres', true, 'unknown'], ['terminal', false, 'optional'], ['codex', true, 'unknown']
    ])
    assert.equal(checks.some(check => check.id === 'psql'), false)
    assert.match(checks[1].remediation, platform === 'darwin' ? /macOS/ : platform === 'win32' ? /WSL/ : /distribution/)
    assert.deepEqual(inspectSetupPrerequisites([], 'v20.1.0', platform).map(check => check.id), ['node', 'postgres', 'terminal'])
    assert.equal(inspectSetupPrerequisites([], 'v20.1.0', platform)[0].status, 'unknown')
  })
}
