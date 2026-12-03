import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import type { TestContext } from 'node:test'

export function withWorktreeOpenFileProbe<T>(
  t: TestContext,
  expectedPaths: readonly string[],
  output: { status: 0 | 1; stdout?: string; stderr?: string },
  run: () => T
): T {
  const spawnSync = childProcess.spawnSync
  const probedPaths: string[] = []
  const probe = t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], options: object) => {
    if (command !== 'lsof') return Reflect.apply(spawnSync, childProcess, [command, args, options])

    const path = args[2]
    assert.deepEqual(args, ['-nP', '+D', path, '-Fn'])
    probedPaths.push(path)
    const { status, stdout = '', stderr = '' } = output
    return { status, stdout, stderr }
  })
  syncBuiltinESMExports()
  try {
    const result = run()
    assert.deepEqual(probedPaths.sort(), [...expectedPaths].sort())
    return result
  } finally {
    probe.mock.restore()
    syncBuiltinESMExports()
  }
}
