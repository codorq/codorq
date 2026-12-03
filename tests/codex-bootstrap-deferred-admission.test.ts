import test from 'node:test'
import assert from 'node:assert/strict'
import { identityProcesses } from './support/identity-process-fixture.js'
import { bootstrapCodexIdentity, type CodexBootstrapRuntime } from '../src/core/codex-bootstrap.js'

// codex-bootstrap opens its app context, and with it the PostgreSQL admission lease, only through
// the service provider. A local refusal must never reach that provider; a verified pane must reach
// it before its first database read, and an admission failure there must surface, not be skipped.

const PANE = '%7101'
const ids = identityProcesses.ids
const processTable = `${ids.caller} ${ids.helper}\n${ids.helper} ${ids.paneRoot}\n${ids.paneRoot} 1\n`
const tmuxPanes = `${PANE}\t${ids.paneRoot}\ttns-deferred\t1\t0\n`

function runtime(probe: CodexBootstrapRuntime['probe']): CodexBootstrapRuntime {
  return { env: { CODEX_THREAD_ID: 'fresh-thread' }, pid: ids.caller, ppid: ids.helper, cwd: '/tmp/deferred-admission', probe }
}
const verified = runtime((command) => command === 'tmux' ? { status: 0, stdout: tmuxPanes } : { status: 0, stdout: processTable })

type BootstrapService = Exclude<Parameters<typeof bootstrapCodexIdentity>[0], () => unknown>

function provider(open: (calls: string[]) => Promise<BootstrapService>) {
  const calls: string[] = []
  return { calls, source: async () => { calls.push('admit'); return open(calls) } }
}

test('a local pane or ancestry refusal prints its structured recovery without opening the database', async () => {
  const shapes: [string, CodexBootstrapRuntime][] = [
    ['tmux_unavailable', runtime(() => ({ status: 1, stdout: '' }))],
    ['process_table_unavailable', runtime((command) => command === 'tmux' ? { status: 0, stdout: tmuxPanes } : { status: 1, stdout: '' })]
  ]
  for (const [reason, own] of shapes) {
    const admission = provider(async () => { throw new Error('core_auth_maintenance_in_progress') })
    const result = await bootstrapCodexIdentity(admission.source, { roles: ['dev'] }, own)
    assert.equal(result.ok, false)
    assert.equal(result.ok === false && 'reason' in result ? result.reason : undefined, reason)
    assert.ok(result.ok === false && 'recovery' in result && result.recovery?.action, `${reason} keeps its recovery instruction`)
    assert.deepEqual(admission.calls, [], `${reason} never requests admission`)
  }
})

test('a verified pane requests admission before its first database read, and an admission failure surfaces', async () => {
  const refused = provider(async () => { throw new Error('core_auth_maintenance_in_progress') })
  await assert.rejects(bootstrapCodexIdentity(refused.source, { roles: ['dev'] }, verified), /core_auth_maintenance_in_progress/)
  assert.deepEqual(refused.calls, ['admit'])

  const admitted = provider(async (calls) => {
    const record = (name: string) => { calls.push(name) }
    return {
      workspaceResolutionByPathAsync: async () => { record('workspaceResolutionByPathAsync'); return { workspaceId: 'ws-deferred', ambiguousWorkspaceIds: [] } },
      listTerminalBindings: async () => { record('listTerminalBindings'); return [] },
      listWorkspacesAsync: async () => { record('listWorkspacesAsync'); return [] },
      hasRecordedConversationIdentityAsync: async () => { record('hasRecordedConversationIdentityAsync'); return false },
      getAgentInstanceByIdAsync: async () => { record('getAgentInstanceByIdAsync'); return null },
      mintIdentityProofAsync: async () => { record('mintIdentityProofAsync'); throw new Error('not reached') }
    } as unknown as BootstrapService
  })
  const result = await bootstrapCodexIdentity(admitted.source, { roles: ['dev'] }, verified)
  assert.equal(result.ok, true)
  assert.equal(admitted.calls[0], 'admit')
  assert.equal(admitted.calls.filter(call => call === 'admit').length, 1)
  assert.ok(admitted.calls.length > 1, 'the verified path reads the database after admission')
})
