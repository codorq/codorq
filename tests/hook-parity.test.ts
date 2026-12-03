import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const agents = ['codex', 'claude', 'antigravity'] as const
const hookKinds = ['session-start', 'session-end', 'precompact', 'post-response'] as const

for (const agent of agents) {
  for (const hookKind of hookKinds) {
    test(`${agent} has ${hookKind} hook script`, () => {
      const path = join(root, 'scripts', 'hooks', `${agent}-${hookKind}.sh`)
      assert.equal(existsSync(path), true, `Missing hook script: ${path}`)
      const content = readFileSync(path, 'utf-8')
      assert.match(content, /node /, `Hook script should execute node command: ${path}`)
      assert.match(content, new RegExp(`--agent\\s+${agent}`), `Hook script should target agent ${agent}: ${path}`)
    })
  }
}
