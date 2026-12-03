import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

// Native window.confirm() is invoked with a string/template-literal message argument.
// The in-app useConfirm hook is invoked with an options object: confirm({ ... }).
// Matching `confirm(` immediately followed by a quote/backtick catches the blocking
// browser dialog without flagging the in-app hook call.
const NATIVE_CONFIRM = /\bconfirm\(\s*[`'"]/
const WINDOW_CONFIRM = /\bwindow\.confirm\b/

for (const file of ['web/src/AdminTab.tsx', 'web/src/WorkspacesTab.tsx', 'web/src/tasks/ReleasePage.tsx']) {
  test(`${file} uses the in-app confirmation hook instead of blocking browser confirm()`, () => {
    const src = readFileSync(join(repoRoot, file), 'utf-8')
    assert.equal(NATIVE_CONFIRM.test(src), false, `${file} must not call blocking browser confirm() with a string/template argument`)
    assert.equal(WINDOW_CONFIRM.test(src), false, `${file} must not call window.confirm()`)
    assert.match(src, /useConfirm/, `${file} should use the in-app useConfirm hook for confirmations`)
  })
}

test('no web source calls the blocking browser confirm()', () => {
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(path)
      else if (/\.tsx?$/.test(entry.name)) {
        const src = readFileSync(join(repoRoot, path), 'utf-8')
        if (NATIVE_CONFIRM.test(src) || WINDOW_CONFIRM.test(src)) offenders.push(path)
      }
    }
  }
  walk('web/src')
  assert.deepEqual(offenders, [])
})

test('useConfirm hook exists and renders an accessible confirmation dialog', () => {
  const src = readFileSync(join(repoRoot, 'web/src/components.tsx'), 'utf-8')
  assert.match(src, /export function useConfirm\(/, 'components.tsx should export useConfirm')
  assert.match(src, /role="alertdialog"/, 'confirmation dialog should use role="alertdialog"')
})
