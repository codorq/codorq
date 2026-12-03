import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const root = new URL('../', import.meta.url).pathname
const helper = join(root, 'scripts/wezterm-title-setup.mjs')
test('setup assistance detects an existing formatter without executing or changing config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wezterm-setup-'))
  try {
    const config = join(dir, 'wezterm.lua')
    const sentinel = join(dir, 'EXECUTED')
    const source = `os.execute('touch ${sentinel}')\nwezterm.on('format-window-title', function(tab) return 'personal' end)\nreturn {}`
    writeFileSync(config, source)
    const result = spawnSync(process.execPath, [helper, '--config-file', config], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Existing format-window-title reference detected/)
    assert.match(result.stdout, /FIRST existing handler/)
    assert.match(result.stdout, /codorq_titles.format\(tab\)/)
    assert.match(result.stdout, /NOT performed/)
    assert.equal(readFileSync(config, 'utf8'), source)
    assert.equal(existsSync(sentinel), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('no local handler reference still discloses imported handler uncertainty and preserves fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wezterm-setup-'))
  try {
    const config = join(dir, 'wezterm.lua')
    writeFileSync(config, "return require('personal-settings')")
    const result = spawnSync(process.execPath, [helper, '--config-file', config], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /No format-window-title reference found/)
    assert.match(result.stdout, /Imported or dynamically registered handlers cannot be ruled out/)
    assert.match(result.stdout, /only the first registered handler runs/)
    assert.match(result.stdout, /Keep the existing non-Codorq title logic/)
    assert.match(result.stdout, /Roll back/)
    assert.equal(readFileSync(config, 'utf8'), "return require('personal-settings')")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an extracted installation prints its own module path and refuses missing formatter assets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wezterm-package-'))
  try {
    for (const file of ['scripts/wezterm-title-setup.mjs', 'templates/wezterm/codorq-window-title.lua', 'docs/user/WEZTERM_WINDOW_TITLES.md']) {
      mkdirSync(join(dir, file, '..'), { recursive: true })
      cpSync(join(root, file), join(dir, file))
    }
    const installedHelper = join(dir, 'scripts/wezterm-title-setup.mjs')
    const result = spawnSync(process.execPath, [installedHelper, '--config-file', join(dir, 'absent.lua')], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes(join(dir, 'templates/wezterm/codorq-window-title.lua')))
    assert.match(result.stdout, /No format-window-title reference found/)
    assert.equal(existsSync(join(dir, 'absent.lua')), false)
    rmSync(join(dir, 'templates/wezterm/codorq-window-title.lua'))
    const missing = spawnSync(process.execPath, [installedHelper], { encoding: 'utf8' })
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /Activation is unavailable/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
