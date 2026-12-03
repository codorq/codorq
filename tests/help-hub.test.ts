import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { allowedEntries } from '../scripts/lib/release-manifest.mjs'
import { resolveShippedDoc, SHIPPED_DOC_ROUTES } from '../src/web/docs-route.js'
import { HELP_SECTIONS, HelpTab } from '../web/src/HelpTab.js'
import { PRIMARY_SECTIONS, resolveHashLocation, VALID_TABS } from '../web/src/shared/navigation.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

// Task eff64805: the Help hub links only documents the installation actually ships, and the
// server serves only an explicit allowlist of them.

const rootDir = join(import.meta.dirname, '..')
const RELEASE_ROOT_FILES = ['START_HERE.md', 'START_HERE.html', 'RELEASE_NOTES.md', 'RELEASE_HISTORY.md']

test('every allowlisted document exists in a source checkout and ships in the release package', () => {
  for (const [route, candidates] of SHIPPED_DOC_ROUTES) {
    assert.ok(resolveShippedDoc(rootDir, route), `${route} resolves in the source checkout`)
    // Release documents live at the archive root; everything else must be a manifest entry.
    const shipped = candidates.some((file) => allowedEntries.includes(file) || RELEASE_ROOT_FILES.includes(file))
    assert.ok(shipped, `${route} ships in the release package`)
  }
})

test('a packaged layout serves release documents from the archive root', () => {
  const pkg = mkdtempSync(join(tmpdir(), 'codorq-help-pkg-'))
  try {
    writeFileSync(join(pkg, 'RELEASE_NOTES.md'), '# Release notes\n')
    writeFileSync(join(pkg, 'START_HERE.html'), '<!doctype html><title>Start</title>')
    assert.deepEqual(resolveShippedDoc(pkg, '/docs/release/RELEASE_NOTES.md'), { path: join(pkg, 'RELEASE_NOTES.md'), contentType: 'text/plain; charset=utf-8' })
    assert.equal(resolveShippedDoc(pkg, '/docs/release/START_HERE.html')?.contentType, 'text/html; charset=utf-8')
    assert.equal(resolveShippedDoc(pkg, '/docs/user/USER_MANUAL.md'), null, 'a missing document is not served')
  } finally {
    rmSync(pkg, { recursive: true, force: true })
  }
})

test('nothing outside the allowlist is served, however the path is written', () => {
  for (const path of [
    '/docs/../package.json', '/docs/user/../../.env', '/docs/user/%2e%2e/%2e%2e/package.json', '/docs/package.json',
    '/docs/user/SCREEN_DRIVEN_USER_MANUAL_DRAFT.md', '/docs/user/', '/docs/user/USER_MANUAL.md/', '/docs//user/USER_MANUAL.md',
    '/docs/architecture/ARCHITECTURE.md', '/docs/user/user_manual.md'
  ]) {
    assert.equal(resolveShippedDoc(rootDir, path), null, path)
  }
})

test('every Help link is an allowlisted document or an in-app route', () => {
  const links = HELP_SECTIONS.flatMap((section) => section.links)
  assert.ok(links.length >= 15)
  for (const link of links) {
    if (link.inApp) assert.ok(VALID_TABS.includes(resolveHashLocation(link.href).tab), link.href)
    else {
      const [path, anchor] = link.href.split('#')
      assert.ok(SHIPPED_DOC_ROUTES.has(path), link.href)
      if (anchor) assert.ok(readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8').includes(`id="${anchor}"`), link.href)
    }
  }
  const titles = HELP_SECTIONS.map((section) => section.title)
  for (const expected of ['Getting started', 'Using Codorq', 'Agents and wakes', 'Troubleshooting']) assert.ok(titles.includes(expected))
  assert.ok(titles.some((title) => title.startsWith('Release notes')))
  const hrefs = links.map((link) => link.href)
  for (const required of ['/docs/README.md', '/docs/user/QUICK_START.html', '/docs/user/USER_MANUAL.md', '/docs/user/CONFIGURATION.md',
    '/docs/agents/AGENT_GUIDELINES.md', '/docs/user/GETTING_STARTED.md', '/docs/CHANGELOG.md']) {
    assert.ok(hrefs.includes(required), required)
  }
  assert.ok(!hrefs.includes('/docs/release/RELEASE_NOTES.md'), 'source release help does not advertise the historical ZIP notes')
})

test('Help is a navigation destination of its own and its documents open in a new tab', () => {
  assert.ok(PRIMARY_SECTIONS.some((section) => section.id === 'help' && section.tabs.some((entry) => entry.tab === 'help')))
  assert.equal(resolveHashLocation('#help').tab, 'help')
  const html = renderToStaticMarkup(React.createElement(HelpTab))
  assert.match(html, /<h2[^>]*>Help<\/h2>/)
  assert.match(html, /href="\/docs\/user\/USER_MANUAL.md" target="_blank" rel="noopener noreferrer"/)
  assert.match(html, /href="#admin\/execution-environment">/, 'in-app links stay in the app')
})
