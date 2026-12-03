import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildPresentationSuite,
  PRESENTATION_SNAPSHOT_COMMIT,
  PRESENTATION_SNAPSHOT_LABEL,
  PRESENTATION_SUITE_DIR,
  PRESENTATION_SUITE_ENTRY,
  PRESENTATION_SUITE_MEMBERS,
  PRESENTATION_SUITE_SOURCE_INDEX
} from '../scripts/lib/release-presentation-suite.mjs'
import { readPrivateIdentifierPatterns } from '../scripts/lib/release-manifest.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

function stageSuite(): { dir: string; cleanup: () => void } {
  const stagingRoot = mkdtempSync(join(tmpdir(), 'codorq-presentation-'))
  buildPresentationSuite({ rootDir: repoRoot, stagingRoot })
  return {
    dir: join(stagingRoot, PRESENTATION_SUITE_DIR),
    cleanup: () => rmSync(stagingRoot, { recursive: true, force: true })
  }
}

test('the packaged suite has one conventional entry point and a visible date boundary', () => {
  const { dir, cleanup } = stageSuite()
  try {
    assert.equal(PRESENTATION_SUITE_ENTRY, 'product-presentation/index.html')
    const index = readFileSync(join(dir, 'index.html'), 'utf8')

    assert.match(index, /<title>Codorq Product Presentation Suite<\/title>/)
    assert.match(index, /<h1>Codorq Product Presentation Suite<\/h1>/)

    // "Without scrolling" is what the acceptance criterion asks for, so the marker has to be in
    // the header rather than merely present somewhere in the page.
    const header = index.split('</header>')[0]
    assert.ok(header.includes(PRESENTATION_SNAPSHOT_LABEL), 'the header must carry the snapshot date')
    assert.ok(header.includes(PRESENTATION_SNAPSHOT_COMMIT), 'the header must carry the snapshot commit')
    assert.match(header, /dated snapshot, not live runtime state/)

    // The entry page is generated, so the source name must not survive into the bundle.
    assert.ok(!index.includes(PRESENTATION_SUITE_SOURCE_INDEX))
  } finally {
    cleanup()
  }
})

test('the packaged suite contains exactly the curated membership', () => {
  const { dir, cleanup } = stageSuite()
  try {
    const expected = ['index.html', ...PRESENTATION_SUITE_MEMBERS].sort()
    assert.deepEqual(readdirSync(dir).sort(), expected)

    // English-only current material: the product deck plus the maintained deep dives the index
    // exposes, and the three memory documents its viewer opens.
    for (const required of [
      'codorq-product-presentation.html',
      'codorq-technical-architecture-quality-overview.html',
      'codorq-agent-lifecycle-explainer.html',
      'codorq-code-derived-architecture-playground.html',
      'codorq-memory-distillation-explainer.html',
      'codorq-evolution-timeline.html',
      'codorq-compact-resume-session-example.html',
      'MEMORY_SYSTEM_GUIDE.md'
    ]) {
      assert.ok(PRESENTATION_SUITE_MEMBERS.includes(required), required)
    }
  } finally {
    cleanup()
  }
})

test('the packaged suite excludes the archive, the demo game, and anything machine-specific', () => {
  const { dir, cleanup } = stageSuite()
  try {
    const files = readdirSync(dir)
    for (const name of files) {
      assert.doesNotMatch(name, /archive|demo|ots/i, `unexpected member: ${name}`)
    }

    const forbidden = [
      /archive\/index\.html/,
      /demo game/i,
      // The timeline may name the OTS 2026 talk as history; the conference material itself stays out.
      /ots-2026\//i,
      /talk\.html/i,
      /\/Users\//,
      ...readPrivateIdentifierPatterns()
    ]
    for (const name of files) {
      const content = readFileSync(join(dir, name), 'utf8')
      for (const pattern of forbidden) {
        assert.doesNotMatch(content, pattern, `${name} must not contain ${pattern}`)
      }
    }
  } finally {
    cleanup()
  }
})

test('every local reference in the packaged suite resolves inside the bundle', () => {
  const { dir, cleanup } = stageSuite()
  try {
    const present = new Set(readdirSync(dir))
    let checked = 0

    for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.html'))) {
      const content = readFileSync(join(dir, name), 'utf8')
      const refs = [
        ...[...content.matchAll(/(?:href|src)="([^"]+)"/g)].map((match) => match[1]),
        // The evolution timeline builds viewer links in script, e.g. doc-viewer.html?file=X.md.
        ...[...content.matchAll(/'(doc-viewer\.html\?file=[^']+)'/g)].map((match) => match[1])
      ]
      for (const ref of refs) {
        if (/^(?:https?:|mailto:|data:|javascript:|#)/.test(ref)) continue
        // Skip the one script-built href placeholder in the timeline's link helper.
        if (ref.includes('+') || ref.includes('$')) continue
        const target = ref.split('#')[0].split('?')[0]
        if (!target) continue
        const resolved = posix.normalize(posix.join('.', target))
        assert.ok(
          present.has(resolved),
          `${name} references ${ref}, which the bundle does not contain`
        )
        checked += 1
      }
      // The bundle is flat, so no reference may climb out of it.
      assert.ok(!content.includes('href="../'), `${name} must not link outside the bundle`)
      assert.ok(!content.includes('src="../'), `${name} must not load assets from outside the bundle`)
    }

    assert.ok(checked >= 15, `expected the suite to cross-link its members, only saw ${checked}`)
    assert.equal(normalize('.'), '.')
  } finally {
    cleanup()
  }
})

test('packaging still ships the suite by membership, not by including docs/presentation', () => {
  const release = readFileSync(join(repoRoot, 'scripts', 'package-release.mjs'), 'utf8')

  // docs/presentation holds the dated archive bundles and the demo-game material; it stays on the
  // forbidden-path list, and the suite reaches the archive only through the curated copy.
  const manifest = readFileSync(join(repoRoot, 'scripts', 'lib', 'release-manifest.mjs'), 'utf8')
  assert.match(manifest, /forbiddenPathParts = new Set\(\[[\s\S]*'docs\/presentation'/)
  const allowlist = manifest.split('const allowedEntries = [')[1]?.split(']')[0] || ''
  assert.doesNotMatch(allowlist, /docs\/presentation/)
  assert.match(release, /buildPresentationSuite\(\{ rootDir, stagingRoot \}\)/)

  // RELEASE_CONTENTS.txt and the archive-level Quick Start both name the entry page and say it is
  // a dated snapshot rather than a description of the reader's own runtime.
  assert.match(release, /\$\{PRESENTATION_SUITE_ENTRY\}: entry point of the Codorq Product Presentation Suite/)
  assert.match(release, /Open \\`\$\{PRESENTATION_SUITE_ENTRY\}\\`/)
  assert.match(release, /dated product snapshot of the/)
})
