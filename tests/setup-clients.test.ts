import test from 'node:test'
import assert from 'node:assert/strict'
import { validClientReport } from '../src/setup/clients.js'

function report() { return { ok: true, family: 'codex', dryRun: true,
  hookReport: { ok: true, agents: [{ agent: 'codex', changed: false, checks: [{ configured: true }] }] },
  skillReport: { ok: true, clean: false, families: [{ family: 'codex', missing: [] }] },
  mcpReport: { ok: true, changed: false }, guidanceReport: { ok: true, changed: false } } }
test('client readback requires configured hooks, selected family and unchanged MCP/guidance', () => {
  assert.equal(validClientReport(report(), 'codex', true), true)
  assert.equal(validClientReport({ ok: true }, 'codex', true), false)
  assert.equal(validClientReport(report(), 'claude', true), false)
  const hooks = report(); hooks.hookReport.agents[0].checks[0].configured = false
  assert.equal(validClientReport(hooks, 'codex', true), false)
  for (const key of ['mcpReport', 'guidanceReport'] as const) {
    const changed = report(); changed[key].changed = true
    assert.equal(validClientReport(changed, 'codex', false), true)
    assert.equal(validClientReport(changed, 'codex', true), false)
  }
  const changed = report(); changed.hookReport.agents[0].changed = true
  assert.equal(validClientReport(changed, 'codex', true), false)
})
