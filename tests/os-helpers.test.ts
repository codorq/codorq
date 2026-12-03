import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getPlatformExecutableCommand,
  getCodexConfigPath,
  getClaudeMcpConfigPath,
  getAntigravityConfigPath,
  getAntigravityCliSettingsPath,
  getAntigravitySkillsDir,
  getAntigravityGuidancePath,
  getOpenCodeConfigPath
} from '../src/execution/os-helpers.js'
import { fixtureHome } from './support/fixture-home.js'

const linuxHome = fixtureHome('linux', 'user')

test('getPlatformExecutableCommand returns where for win32', () => {
  assert.equal(getPlatformExecutableCommand('win32'), 'where')
})

test('getPlatformExecutableCommand returns which for linux and darwin', () => {
  assert.equal(getPlatformExecutableCommand('linux'), 'which')
  assert.equal(getPlatformExecutableCommand('darwin'), 'which')
})

test('getCodexConfigPath resolves correctly', () => {
  const home = `${linuxHome}`
  assert.equal(getCodexConfigPath(home), `${linuxHome}/.codex/config.toml`)
})

test('getClaudeMcpConfigPath resolves correctly', () => {
  const home = `${linuxHome}`
  assert.equal(getClaudeMcpConfigPath(home), `${linuxHome}/.mcp.json`)
})

test('getAntigravityConfigPath resolves correctly', () => {
  const home = `${linuxHome}`
  assert.equal(getAntigravityConfigPath(home), `${linuxHome}/.gemini/config/mcp_config.json`)
})

test('getAntigravityCliSettingsPath resolves correctly', () => {
  const home = `${linuxHome}`
  assert.equal(getAntigravityCliSettingsPath(home), `${linuxHome}/.gemini/antigravity-cli/settings.json`)
})

test('getAntigravitySkillsDir resolves correctly', () => {
  const home = `${linuxHome}`
  assert.equal(getAntigravitySkillsDir(home), `${linuxHome}/.gemini/antigravity/skills`)
})

test('getAntigravityGuidancePath resolves correctly', () => {
  const home = `${linuxHome}`
  assert.equal(getAntigravityGuidancePath(home), `${linuxHome}/.gemini/GEMINI.md`)
})

test('getOpenCodeConfigPath resolves correctly', () => {
  const home = `${linuxHome}`
  assert.equal(getOpenCodeConfigPath(home), `${linuxHome}/.config/opencode/opencode.json`)
})
