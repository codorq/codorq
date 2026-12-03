import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultPaneProcessLister, paneRunsBoundAgentFamilyCli, processRunsInsidePane, type TmuxRunResult } from '../src/terminal/tmux-orchestrator.js'
import { withHarness, mint, PANE, OTHER_PANE, PANE_ROOT_PID, IN_PANE_PID, paneRunner, processTable, runSql } from './support/identity-adopt-harness.js'

const readFailure = (code: string) => Object.assign(new Error('PRIVATE_PROCESS_ARGUMENTS_AND_STDERR'), { code })

for (const code of ['EPERM', 'EACCES', 'ETIMEDOUT']) {
  test(`identity mint diagnoses ${code} process inspection and preserves all identity state`, async () => {
    await withHarness(async (h) => {
      const id = await h.hookRegister('diagnostic-session', PANE)
      const before = await h.service.getAgentInstanceByIdAsync(id)
      const session = await h.service.getRuntimeSessionByIdAsync('diagnostic-session')
      ;(h.service as any).options.processLister = () => { throw readFailure(code) }
      const result = await mint(h, id, PANE, 'diagnostic-session')
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.reason, 'caller_ancestry_unverifiable')
      assert.deepEqual(result.diagnostic, {
        source: 'process_table', failure: code === 'ETIMEDOUT' ? 'timeout' : 'read_failed', errorCode: code
      })
      assert.equal(result.recovery?.action, 'restore_ancestry_evidence')
      assert.match(result.recovery?.message ?? '', /Do not register/)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROCESS|proof"|registerExactlyOnce/)
      assert.deepEqual(await h.service.getAgentInstanceByIdAsync(id), before)
      assert.deepEqual(await h.service.getRuntimeSessionByIdAsync('diagnostic-session'), session)
      const proofCount = h.service.getAdapter().requireSqlite().prepare('SELECT COUNT(*) AS n FROM identity_proofs').get() as { n: number }
      assert.equal(proofCount.n, 0)
    })
  })
}

test('identity mint distinguishes unreadable pane PID evidence from a readable outside-pane chain', async () => {
  await withHarness(async (h) => {
    const id = await h.hookRegister('pane-read-session', PANE)
    const normal = paneRunner([PANE, OTHER_PANE])
    ;(h.service as any).options.tmuxRunner = (args: readonly string[]) => args.includes('#{pane_pid}')
      ? { status: 1, stdout: '', stderr: 'PRIVATE_TMUX_STDERR' }
      : normal(args)
    const unknown = await mint(h, id, PANE, 'pane-read-session')
    assert.equal(unknown.ok, false)
    if (unknown.ok) return
    assert.equal(unknown.reason, 'caller_ancestry_unverifiable')
    assert.deepEqual(unknown.diagnostic, { source: 'tmux_pane_pid', failure: 'read_failed', exitStatus: 1 })
    assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE_TMUX/)
    ;(h.service as any).options.tmuxRunner = normal
    assert.deepEqual(await mint(h, id, PANE, 'pane-read-session', IN_PANE_PID[OTHER_PANE]),
      { ok: false, reason: 'caller_not_in_pane' })
    assert.equal((await mint(h, id, PANE, 'pane-read-session')).ok, true)
  })
})

test('identity mint refuses empty and incomplete process tables as unverifiable evidence', async () => {
  await withHarness(async (h) => {
    const id = await h.hookRegister('incomplete-session', PANE)
    for (const rows of [[], [{ pid: IN_PANE_PID[PANE], ppid: 999999, command: 'node' }]]) {
      ;(h.service as any).options.processLister = () => rows
      const result = await mint(h, id, PANE, 'incomplete-session')
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(result.reason, 'caller_ancestry_unverifiable')
      assert.equal(result.diagnostic?.source, 'process_table')
      assert.equal(result.diagnostic?.failure, rows.length ? 'ancestry_incomplete' : 'empty_process_table')
    }
  })
})

test('new-session continuity diagnoses failed ancestry instead of asserting a session mismatch', async () => {
  await withHarness(async (h) => {
    const id = await h.hookRegister('recorded-session', PANE)
    await runSql(h, 'UPDATE sessions SET pid = ? WHERE id = ?', [IN_PANE_PID[PANE], 'recorded-session'])
    ;(h.service as any).options.processLister = () => { throw readFailure('EPERM') }
    const unknown = await mint(h, id, PANE, 'new-conversation')
    assert.equal(unknown.ok, false)
    if (unknown.ok) return
    assert.equal(unknown.reason, 'caller_ancestry_unverifiable')
    ;(h.service as any).options.processLister = processTable
    assert.deepEqual(await mint(h, id, PANE, 'new-conversation', IN_PANE_PID[OTHER_PANE]),
      { ok: false, reason: 'hook_session_mismatch' })
    assert.equal((await mint(h, id, PANE, 'new-conversation')).ok, true)
  })
})

test('legacy boolean pane and family probes remain fail-closed when process inspection throws', () => {
  const runner = (args: readonly string[]) => ({ status: 0, stdout: args.includes('#{pane_pid}') ? `${PANE_ROOT_PID[PANE]}\n` : 'node\n', stderr: '' })
  const unavailable = () => { throw readFailure('EPERM') }
  assert.equal(processRunsInsidePane(IN_PANE_PID[PANE], PANE, runner, unavailable), false)
  assert.equal(paneRunsBoundAgentFamilyCli(PANE, 'codex', runner, unavailable), false)
})

for (const result of [
  { status: 1, stdout: '', stderr: 'PRIVATE_PS_STDERR', error: readFailure('EPERM') },
  { status: null, stdout: '', stderr: '', error: readFailure('ETIMEDOUT') },
  { status: 1, stdout: '71011 71010 node PRIVATE_ARGUMENTS', stderr: 'PRIVATE_PS_STDERR' }
] satisfies TmuxRunResult[]) {
  test(`default process reader surfaces bounded failure (${result.error?.code ?? 'exit'})`, () => {
    assert.throws(() => defaultPaneProcessLister(PANE_ROOT_PID[PANE], () => result), (error: any) => {
      assert.equal(error.code, 'PANE_PROCESS_EVIDENCE_UNAVAILABLE')
      assert.equal(error.diagnostic.source, 'process_table')
      assert.doesNotMatch(JSON.stringify(error), /PRIVATE_/)
      return true
    })
  })
}

test('a process reader retains valid in-pane process rows on a successful snapshot', () => {
  const rows = defaultPaneProcessLister(PANE_ROOT_PID[PANE], () => ({
    status: 0,
    stdout: `${PANE_ROOT_PID[PANE]} 1 ZSH\n${IN_PANE_PID[PANE]} ${PANE_ROOT_PID[PANE]} NODE\n`,
    stderr: ''
  }))
  assert.deepEqual(rows, [
    { pid: PANE_ROOT_PID[PANE], ppid: 1, command: 'ZSH' },
    { pid: IN_PANE_PID[PANE], ppid: PANE_ROOT_PID[PANE], command: 'NODE' }
  ])
})

test('malformed tmux PID and a cyclic caller chain remain unverifiable rather than minting', async () => {
  await withHarness(async (h) => {
    const id = await h.hookRegister('malformed-session', PANE)
    const normal = paneRunner([PANE, OTHER_PANE])
    ;(h.service as any).options.tmuxRunner = (args: readonly string[]) => args.includes('#{pane_pid}')
      ? { status: 0, stdout: 'not-a-pid PRIVATE_DATA', stderr: '' } : normal(args)
    const malformed = await mint(h, id, PANE, 'malformed-session')
    assert.equal(malformed.ok, false)
    if (malformed.ok) return
    assert.deepEqual(malformed.diagnostic, { source: 'tmux_pane_pid', failure: 'invalid_pane_pid' })
    assert.doesNotMatch(JSON.stringify(malformed), /PRIVATE_DATA/)
    ;(h.service as any).options.tmuxRunner = normal
    ;(h.service as any).options.processLister = () => [
      { pid: IN_PANE_PID[PANE], ppid: 777777, command: 'node' },
      { pid: 777777, ppid: IN_PANE_PID[PANE], command: 'node' }
    ]
    const cycle = await mint(h, id, PANE, 'malformed-session')
    assert.equal(cycle.ok, false)
    if (cycle.ok) return
    assert.deepEqual(cycle.diagnostic, { source: 'process_table', failure: 'ancestry_cycle' })
    const proofCount = h.service.getAdapter().requireSqlite().prepare('SELECT COUNT(*) AS n FROM identity_proofs').get() as { n: number }
    assert.equal(proofCount.n, 0)
  })
})

test('unknown OS codes and stderr never enter the returned mint diagnostic', async () => {
  await withHarness(async (h) => {
    const id = await h.hookRegister('sanitized-session', PANE)
    ;(h.service as any).options.processLister = () => { throw readFailure('PRIVATE_OS_CODE') }
    const result = await mint(h, id, PANE, 'sanitized-session')
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.deepEqual(result.diagnostic, { source: 'process_table', failure: 'read_failed' })
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/)
  })
})
