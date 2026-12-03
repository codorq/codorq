import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CODORQ_VERSION } from '../src/version.js'
import { APP_VERSION } from '../web/src/version.js'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const packageLock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))

test('backend, web, and lockfile surfaces report the package release version', () => {
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/)
  assert.equal(CODORQ_VERSION, packageJson.version)
  assert.equal(APP_VERSION, packageJson.version)
  assert.equal(packageLock.version, packageJson.version)
  assert.equal(packageLock.packages[''].version, packageJson.version)
})

test('the target version has a dated or explicitly unreleased CHANGELOG heading', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  assert.match(changelog, new RegExp(`^## \\[${packageJson.version.replace(/\./g, '\\.')}\\] - (?:\\d{4}-\\d{2}-\\d{2}|Unreleased)$`, 'm'))
})
