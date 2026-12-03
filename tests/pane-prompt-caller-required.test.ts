import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// sendCheckInPromptAsync treats a missing `caller` as internal system authority, which skips the
// identity, lead-or-self and authorship checks. That default is safe only while every production
// call site states who is asking; a new one that forgets the field would silently restore the
// pre-authorization behaviour without failing a single test (finding e28d0467).

function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) sourceFiles(path, found)
    else if (path.endsWith('.ts')) found.push(path)
  }
  return found
}

function callArguments(source: string, index: number): string {
  const open = source.indexOf('(', index)
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1
    else if (source[i] === ')') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, i)
    }
  }
  return ''
}

test('every production caller of sendCheckInPromptAsync states who is asking', () => {
  const offenders: string[] = []
  for (const file of sourceFiles('src')) {
    const source = readFileSync(file, 'utf8')
    for (let at = source.indexOf('sendCheckInPromptAsync('); at !== -1; at = source.indexOf('sendCheckInPromptAsync(', at + 1)) {
      // The declaration itself, not a call.
      if (/(async\s+|\*\s*)$/.test(source.slice(Math.max(0, at - 12), at))) continue
      if (!/\bcaller\b/.test(callArguments(source, at))) {
        offenders.push(`${file}:${source.slice(0, at).split('\n').length}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `these call sites would run with implicit system authority: ${offenders.join(', ')}`)
})
