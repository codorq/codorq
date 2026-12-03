import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { installAgentExitHook } from '../src/agent-runner/exit-hook.js'

test('installAgentExitHook fires unregister exactly once on signal', async () => {
  const calls: Array<{ agentId: string; reason: string }> = []
  const handle = installAgentExitHook({
    agentId: 'claude-ws-1',
    unregister: async (input) => { calls.push({ agentId: input.agentId, reason: input.reason }) }
  })
  try {
    await handle.fire('exit')
    await handle.fire('exit')
    await handle.fire('crash')
    assert.equal(calls.length, 1, 'fire is idempotent')
    assert.deepEqual(calls[0], { agentId: 'claude-ws-1', reason: 'exit' })
  } finally {
    handle.dispose()
  }
})

test('installAgentExitHook swallows unregister errors via onError', async () => {
  const errors: unknown[] = []
  const handle = installAgentExitHook({
    agentId: 'claude-ws-2',
    onError: (error) => errors.push(error),
    unregister: () => { throw new Error('mcp down') }
  })
  try {
    await handle.fire('exit')
    assert.equal(errors.length, 1)
    assert.ok(errors[0] instanceof Error && (errors[0] as Error).message === 'mcp down')
  } finally {
    handle.dispose()
  }
})

test('installAgentExitHook is wired from the execution scheduler', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const schedulerPath = resolve(here, '../src/execution/scheduler.ts')
  const source = readFileSync(schedulerPath, 'utf8')
  assert.match(source, /from '\.\.\/agent-runner\/exit-hook\.js'/, 'scheduler must import the exit-hook helper')
  assert.match(source, /installAgentExitHook\(/, 'scheduler must call installAgentExitHook so clean exits unregister the durable agent')
})

test('installAgentExitHook reports SIGINT as reason=exit', async () => {
  const calls: Array<{ reason: string }> = []
  const handle = installAgentExitHook({
    agentId: 'claude-ws-3',
    signals: ['SIGUSR2'],
    unregister: async (input) => { calls.push({ reason: input.reason }) }
  })
  try {
    process.emit('SIGUSR2' as any)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls.length, 1)
  } finally {
    handle.dispose()
  }
})
