import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const wezterm = process.env.CODORQ_TEST_WEZTERM || '/Applications/WezTerm.app/Contents/MacOS/wezterm'
test('shipped Lua formatter isolates active tabs and composes without global window state', { skip: !existsSync(wezterm) }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-window-title-lua-'))
  try {
    const root = new URL('../', import.meta.url).pathname
    const config = join(dir, 'test.lua')
    writeFileSync(config, `arg = { [1] = ${JSON.stringify(root + 'templates/wezterm/codorq-window-title.lua')} }\ndofile(${JSON.stringify(root + 'tests/wezterm-window-title.lua')})\nreturn {}\n`)
    const result = spawnSync(wezterm, ['--config-file', config, 'ls-fonts'], { encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, 0, result.stderr || String(result.error))
    assert.doesNotMatch(result.stderr, /runtime error|assertion failed/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
