import test from 'node:test'
import assert from 'node:assert/strict'
import { selectProviderProcessPid } from '../scripts/lib/provider-process.mjs'
import { resolveTerminalEvidence } from '../src/core/terminal-evidence.js'
import { createIdentityProcessFixture } from './support/identity-process-fixture.js'

// Force every former reserved role, including the observed bootstrap process PID71013.
// These are input data, not native process IDs or attempts to get a luckier test process.
for (const providerPid of [71010, 71011, 71012, 71013, 71020, 71021, 71014, 71015, 42]) {
  test(`identity process graph preserves provenance with provider PID ${providerPid}`, () => {
    for (const parentPid of [71010, 71011, 71012, 71013, 71020, 71021, 71014, 71015]) {
      const graph = createIdentityProcessFixture(providerPid, parentPid)
      assert.ok(Object.values(graph.ids).every(pid => pid !== providerPid && pid !== parentPid && pid > 1))
      assert.equal(new Set(graph.processTable().map(row => row.pid)).size, 7)
      assert.equal(selectProviderProcessPid(graph.ids.paneRoot, graph.processTable(undefined, 'codex'), { family: 'codex' }), providerPid)
    }
    const fixture = createIdentityProcessFixture(providerPid, providerPid + 1)
    const { ids } = fixture
    const rows = fixture.processTable(ids.paneRoot, 'codex resume fixture-thread')
    assert.equal(new Set(rows.map(row => row.pid)).size, rows.length)
    assert.equal(new Set(Object.values(ids)).size, 6)
    assert.ok(Object.values(ids).every(pid => pid !== providerPid && pid !== providerPid + 1 && pid > 1))
    const byPid = new Map(rows.map(row => [row.pid, row]))
    assert.equal(byPid.get(providerPid)?.command, 'codex resume fixture-thread')
    assert.equal(byPid.get(providerPid)?.ppid, ids.paneRoot)
    assert.equal(byPid.get(ids.helper)?.ppid, providerPid)
    assert.equal(byPid.get(ids.caller)?.ppid, ids.helper)
    assert.equal(byPid.get(ids.inPane)?.ppid, ids.paneRoot)
    assert.equal(byPid.get(ids.otherInPane)?.ppid, ids.otherPaneRoot)
    assert.equal(byPid.get(ids.paneRoot)?.ppid, 1)
    assert.equal(byPid.get(ids.otherPaneRoot)?.ppid, 1)
    const expected = { family: 'codex', nativeSessionId: 'fixture-thread' }
    assert.equal(selectProviderProcessPid(ids.paneRoot, rows, expected), providerPid)
    assert.equal(selectProviderProcessPid(ids.otherPaneRoot, rows, expected), undefined)
    assert.equal(selectProviderProcessPid(ids.paneRoot, rows, { family: 'claude' }), undefined)
    assert.equal(selectProviderProcessPid(ids.paneRoot, rows, { ...expected, nativeSessionId: 'foreign-thread' }), undefined)
    assert.equal(selectProviderProcessPid(ids.paneRoot, rows.map(row => row.pid === providerPid ? { ...row, command: 'node' } : row), expected), undefined)
    assert.equal(selectProviderProcessPid(ids.paneRoot, rows.map(row => row.pid === ids.otherInPane ? { ...row, ppid: ids.paneRoot, command: 'codex' } : row), expected), undefined)

    const resolve = (processes: typeof rows) => resolveTerminalEvidence({
      env: { TMUX_PANE: '%7102' }, pid: ids.caller, ppid: ids.helper,
      probe: command => command === 'tmux'
        ? { status: 0, stdout: `%7101\t${ids.paneRoot}\tfixture\t1\t0\n%7102\t${ids.otherPaneRoot}\tfixture\t1\t1\n` }
        : { status: 0, stdout: processes.map(row => `${row.pid} ${row.ppid}`).join('\n') }
    })
    const own = resolve(rows)
    assert.equal(own.ok, true)
    if (own.ok) assert.equal(own.primaryPaneId, '%7101')
    const detached = resolve(rows.map(row => row.pid === ids.helper ? { ...row, ppid: 1 } : row))
    assert.equal(detached.ok, false)
    if (!detached.ok) assert.equal(detached.reason, 'no_owned_pane')
  })
}
