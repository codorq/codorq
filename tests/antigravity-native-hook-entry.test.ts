import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDirectHookInvocation } from '../scripts/antigravity-native-hook.mjs'

// Task 0a498e51: agy can start the hook through a symlinked install path (macOS /var is
// /private/var). Node resolves import.meta.url to the real path while argv[1] keeps the alias, and
// the old URL comparison silently skipped the hook.

const scriptsDir = realpathSync(fileURLToPath(new URL('../scripts/', import.meta.url)))
const hookPath = join(scriptsDir, 'antigravity-native-hook.mjs')

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-agy-entry-')))
  const aliasScripts = join(root, 'alias-scripts')
  symlinkSync(scriptsDir, aliasScripts, 'dir')
  for (const dir of ['logs', 'data', 'tmux']) mkdirSync(join(root, dir))
  const env: NodeJS.ProcessEnv = { ...process.env, CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'), CODORQ_DIR: join(root, 'data'), TMUX_TMPDIR: join(root, 'tmux') }
  for (const key of Object.keys(env)) {
    if (key === 'TMUX' || key === 'TMUX_PANE' || key === 'WEZTERM_PANE' || key.startsWith('CODORQ_AGENT') || key === 'CODORQ_SESSION_ID' || key === 'CODORQ_WORKSPACE_ID') delete env[key]
  }
  const run = (args: string[]) => spawnSync(process.execPath, args, { env, input: '{}', encoding: 'utf8', timeout: 30000 })
  const receipts = () => readdirSync(join(root, 'logs'))
  return { root, aliasScripts, run, receipts, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('entry check accepts the canonical path and a symlinked parent path, and nothing else', () => {
  const f = fixture()
  try {
    const moduleUrl = pathToFileURL(hookPath).href
    assert.equal(isDirectHookInvocation(hookPath, moduleUrl), true)
    assert.equal(isDirectHookInvocation(join(f.aliasScripts, 'antigravity-native-hook.mjs'), moduleUrl), true)
    assert.equal(isDirectHookInvocation(join(scriptsDir, 'codex-notify.mjs'), moduleUrl), false)
    assert.equal(isDirectHookInvocation(join(f.root, 'missing.mjs'), moduleUrl), false)
    assert.equal(isDirectHookInvocation(undefined, moduleUrl), false)
    assert.equal(isDirectHookInvocation('', moduleUrl), false)
  } finally { f.cleanup() }
})

for (const [label, entry] of [['canonical path', () => hookPath], ['symlinked parent path', (f: ReturnType<typeof fixture>) => join(f.aliasScripts, 'antigravity-native-hook.mjs')]] as const) {
  test(`direct invocation through the ${label} reaches the hook and answers`, () => {
    const f = fixture()
    try {
      const result = f.run([entry(f), '--mode', 'start'])
      assert.equal(result.status, 0, result.stderr)
      const output = JSON.parse(result.stdout.trim())
      assert.ok(Array.isArray(output.injectSteps), `start mode answers with injected steps: ${result.stdout}`)
      assert.equal(f.receipts().length, 1, 'the hook wrote its receipt')
    } finally { f.cleanup() }
  })
}

test('importing the hook through either path runs nothing', () => {
  const f = fixture()
  try {
    const importer = join(f.root, 'importer.mjs')
    writeFileSync(importer, [
      `await import(${JSON.stringify(pathToFileURL(hookPath).href)})`,
      `await import(${JSON.stringify(pathToFileURL(join(f.aliasScripts, 'antigravity-native-hook.mjs')).href)})`,
      "console.log('imported')"
    ].join('\n'))
    const result = f.run([importer])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'imported\n')
    assert.deepEqual(f.receipts(), [], 'no receipt means the hook did not run on import')
  } finally { f.cleanup() }
})
