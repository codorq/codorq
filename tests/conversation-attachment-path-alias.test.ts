import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeOsPathAlias } from '../src/core/conversation-attachments.js'
import { fixtureHome } from './support/fixture-home.js'

const linuxHome = fixtureHome('linux', 'u')
const macHome = fixtureHome('mac', 'u')

test('Linux keeps /tmp and /var paths as they are', () => {
  for (const path of ['/tmp/cq-images/source/photo.png', '/var/tmp/cq/photo.png', '/var/folders/x/photo.png']) {
    assert.equal(normalizeOsPathAlias(path, 'linux'), path)
  }
})

test('macOS maps only the /tmp and /var symlink aliases to /private', () => {
  assert.equal(normalizeOsPathAlias('/tmp/cq/photo.png', 'darwin'), '/private/tmp/cq/photo.png')
  assert.equal(normalizeOsPathAlias('/var/folders/x/photo.png', 'darwin'), '/private/var/folders/x/photo.png')
})

test('only a leading whole-segment alias is rewritten on macOS', () => {
  for (const path of ['/tmpfoo/photo.png', '/varnish/photo.png', `${linuxHome}/tmp/photo.png`, '/private/tmp/photo.png', `${macHome}/var/photo.png`]) {
    assert.equal(normalizeOsPathAlias(path, 'darwin'), path)
  }
})

test('other platforms never rewrite', () => {
  for (const platform of ['win32', 'freebsd'] as const) assert.equal(normalizeOsPathAlias('/tmp/x.png', platform), '/tmp/x.png')
})
