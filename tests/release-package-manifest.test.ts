import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { allowedEntries, extractRelativeLinks, findPathViolation, forbiddenContentPatterns, optionalEntries, rewriteRelativeLink } from '../scripts/lib/release-manifest.mjs'
import { findRecipientContractViolation } from '../scripts/lib/release-recipient-contract.mjs'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', 'someone')

// What ships to people outside this repository, asserted directly rather than inferred from a
// build script. Task f64acd51; the manifest is docs/operations/RELEASE_AUDIT_2026-09-04.md § 4.

const rootDir = join(import.meta.dirname, '..')

test('every required release input exists, so packaging cannot fail late', () => {
  const missing = (allowedEntries as string[]).filter((entry) => !existsSync(join(rootDir, entry)))
  assert.deepEqual(missing, [], 'a required entry is missing from the repository')
})

test('release inputs are listed once in each manifest section', () => {
  assert.equal(new Set(allowedEntries).size, allowedEntries.length, 'required entries must be unique')
  assert.equal(new Set(optionalEntries).size, optionalEntries.length, 'optional entries must be unique')
})

test('the approved documentation set is in the manifest', () => {
  // The archive used to carry exactly one document, so a README link was dead on arrival.
  const required = [
    'README.md', 'LICENSE', 'SECURITY.md', 'CHANGELOG.md', 'CONTRIBUTING.md',
    'docs/user/GETTING_STARTED.md', 'docs/user/CONFIGURATION.md', 'docs/user/UI_GLOSSARY.md',
    'docs/user/TOOLS_REFERENCE.md',
    'docs/user/USER_MANUAL.md', 'docs/user/BACKUP_AND_RESTORE.md',
    'docs/agents/AGENT_GUIDELINES.md', 'docs/agents/ROLE_GUIDES.md',
    'docs/architecture/ARCHITECTURE.md', 'docs/architecture/STORAGE_BOUNDARY.md',
    'docs/memory/MEMORY_VNEXT.md', 'docs/memory/MEMORY_LOOP.md'
  ]
  for (const entry of required) {
    assert.ok((allowedEntries as string[]).includes(entry), `${entry} must ship`)
  }
})

test('documents the 0.4.0 recut ruled out stay out of the archive', () => {
  // AUTOMATION.md documents launchd and automation scripts that are on the forbidden-path list, so
  // it shipped with three dead links; the threat model marks controls this archive ships as missing.
  for (const entry of ['docs/operations/AUTOMATION.md', 'docs/security/THREAT_MODEL_2026-09-03.md']) {
    assert.ok(!(allowedEntries as string[]).includes(entry), `${entry} must not be required`)
    assert.ok(!(optionalEntries as string[]).includes(entry), `${entry} must not be optional either`)
  }
})

test('internal-only directories stay excluded except the approved model catalogs', () => {
  const catalogs = [
    'docs/research/MODEL_CATALOG_2026-11-14.md',
    'docs/research/MODEL_CATALOG_2026-11-21.md'
  ]
  const forbiddenPrefixes = ['src/', 'tests/', 'docs/reviews/', 'docs/plans/', 'docs/ots-2026/', 'docs/branding/', 'docs/research/', 'docs/archive/']
  for (const entry of allowedEntries as string[]) {
    for (const prefix of forbiddenPrefixes) {
      assert.ok(!entry.startsWith(prefix) || catalogs.includes(entry), `${entry} must not be in the include list`)
    }
  }
  assert.deepEqual((allowedEntries as string[]).filter((entry) => entry === 'docs/research' || entry.startsWith('docs/research/')), catalogs)
  for (const catalog of catalogs) {
    assert.equal(findPathViolation(catalog), null, 'the exact linked catalog can be staged')
    for (const path of [`${catalog}.bak`, `${catalog}/notes.md`]) {
      assert.ok(findPathViolation(path), `${path} remains excluded`)
    }
    assert.ok(findRecipientContractViolation(catalog), 'engineering inclusion does not extend the recipient contract')
  }
  for (const path of ['docs/research', 'docs/research/OTHER.md']) {
    assert.ok(findPathViolation(path), `${path} remains excluded`)
  }
})

test('the staged-path check rejects the things the audit excluded', () => {
  const rejected = [
    'src/core/service.ts',
    'tests/foo.test.ts',
    'docs/reviews/notes.md',
    'docs/ots-2026/talk/talk.html',
    'docs/ots-2026/talk/OTS-CODORQ-demo-draft.mp4',
    'memory.db',
    'data/runtime.sqlite',
    'logs/session.jsonl',
    'runtime.log',
    'CLAUDE.md',
    'AGENTS.md',
    'LEAD_HANDOVER_2026-09-01.md',
    'CODORQ_SESSION_RECOVERY.md',
    '.env.local',
    'release/codorq-0.2.0.zip',
    'node_modules/pkg/index.js'
  ]
  for (const path of rejected) {
    assert.ok(findPathViolation(path), `${path} must be rejected by the stager`)
  }
})

test('the staged-path check does not reject the documentation set', () => {
  const allowed = [
    'README.md',
    'CHANGELOG.md',
    'docs/user/GETTING_STARTED.md',
    'docs/agents/AGENT_GUIDELINES.md',
    'docs/architecture/ARCHITECTURE.md',
    'docs/security/THREAT_MODEL_2026-09-03.md',
    'dist/index.js',
    'web/dist/assets/index.css',
    'scripts/lib/release-manifest.mjs'
  ]
  for (const path of allowed) {
    assert.equal(findPathViolation(path), null, `${path} must be allowed through`)
  }
})

test('the content scan still catches a private path; operator identifiers come from the external inventory', () => {
  assert.ok(
    (forbiddenContentPatterns as RegExp[]).some((pattern) => pattern.test(`${macHome}/.codorq/memory.db`)),
    'the sanitizer must still reject a home path'
  )
  assert.equal((forbiddenContentPatterns as RegExp[]).length, 1, 'operator-specific terms are never spelled out here')
})

test('link extraction ignores anchors and external URLs, and keeps relative targets', () => {
  const markdown = [
    'see [guide](docs/user/GETTING_STARTED.md)',
    'and [section](#local-anchor)',
    'and [site](https://example.com/page.md)',
    'and [mail](mailto:someone@example.com)',
    'and [deep](docs/user/TMUX_OPERATOR_CHEATSHEET.md#recover-after-a-crash)',
    'and [titled](SECURITY.md "Security policy")'
  ].join('\n')

  assert.deepEqual(extractRelativeLinks(markdown), [
    'docs/user/GETTING_STARTED.md',
    'docs/user/TMUX_OPERATOR_CHEATSHEET.md',
    'SECURITY.md'
  ])
})

test('staged recovery-guide redirects retain section anchors and leave other links intact', () => {
  const text = '[Guide](RECIPIENT_GUIDE.md) [Codex](RECIPIENT_GUIDE.md#codex-cli-and-notify) [Other](OTHER.md#keep)'
  assert.equal(rewriteRelativeLink(text, 'RECIPIENT_GUIDE.md', '../codorq/RECIPIENT_GUIDE.md'),
    '[Guide](../codorq/RECIPIENT_GUIDE.md) [Codex](../codorq/RECIPIENT_GUIDE.md#codex-cli-and-notify) [Other](OTHER.md#keep)')
})

test('every optional entry is genuinely optional, not a silent omission', () => {
  for (const entry of optionalEntries as string[]) {
    assert.ok(!(allowedEntries as string[]).includes(entry), `${entry} must not also be required`)
  }
})

test('every relative link in every shipped markdown document resolves, is rewritten, or is declared source-only', async () => {
  const { readFileSync, statSync, readdirSync } = await import('node:fs')
  const { relative, resolve, dirname } = await import('node:path')
  const { stagedLinkRewrites, sourceOnlyLinks, isLinkCheckedDocument } = await import('../scripts/lib/release-manifest.mjs')
  const shipped = new Set<string>(['QUICK_START.md', 'RELEASE_CONTENTS.txt', 'START_HERE.md', 'START_HERE.html', 'RELEASE_NOTES.md', 'RELEASE_HISTORY.md'])
  const addEntry = (entry: string) => {
    const full = join(rootDir, entry)
    if (!existsSync(full)) return
    if (statSync(full).isDirectory()) {
      for (const child of readdirSync(full, { recursive: true }) as string[]) {
        const path = join(full, child)
        if (statSync(path).isFile()) shipped.add(relative(rootDir, path).split('\\').join('/'))
      }
    } else shipped.add(entry)
  }
  for (const entry of [...(allowedEntries as string[]), ...(optionalEntries as string[])]) addEntry(entry)
  for (const member of ['MEMORY_SYSTEM_GUIDE.md', 'MEMORY_SCOPE_CONTRACT.md', 'MEMORY_DISTILLATION_PLAN.md', 'codorq-compact-resume-session-example.md']) {
    shipped.add(`product-presentation/${member}`)
  }
  const rewritten = new Set((stagedLinkRewrites as Array<{ file: string; from: string }>).map((r) => `${r.file} -> ${r.from}`))
  const sourceOnly = new Set((sourceOnlyLinks as Array<{ file: string; targets: string[] }>).flatMap((e) => e.targets.map((t) => `${e.file} -> ${t}`)))

  const unresolved: string[] = []
  for (const doc of [...shipped].filter((p) => (isLinkCheckedDocument as (p: string) => boolean)(p) && existsSync(join(rootDir, p)))) {
    for (const target of extractRelativeLinks(readFileSync(join(rootDir, doc), 'utf8')) as string[]) {
      if (!/^[\w./-]+$/.test(target) || /^[./]+$/.test(target)) continue
      const resolved = relative(rootDir, resolve(join(rootDir, dirname(doc)), target)).split('\\').join('/')
      if (shipped.has(resolved)) continue
      const key = `${doc} -> ${target}`
      if (rewritten.has(key) || sourceOnly.has(key)) continue
      unresolved.push(key)
    }
  }
  assert.deepEqual(unresolved, [], 'a shipped document link would be dead inside the archive and is not declared')
})

test('every packaged CLI command the docs are rewritten to actually exists in the CLI', async () => {
  const { readFileSync } = await import('node:fs')
  const { packagedCliCommands } = await import('../scripts/lib/release-manifest.mjs')
  const cli = readFileSync(join(rootDir, 'src', 'index.ts'), 'utf8')
  for (const command of packagedCliCommands as string[]) {
    assert.ok(cli.includes(`.command('${command}`), `${command} is not a CLI command; the archive would instruct something that does not exist`)
  }
})

test("README's own relative links are all covered by the manifest or a rewrite", async () => {
  const { readFileSync } = await import('node:fs')
  const { stagedLinkRewrites, sourceOnlyLinks } = await import('../scripts/lib/release-manifest.mjs')
  const rewritten = new Set((stagedLinkRewrites as Array<{ from: string }>).map((rule) => rule.from))
  const sourceOnly = new Set((sourceOnlyLinks as Array<{ file: string; targets: string[] }>).filter((entry) => entry.file === 'README.md').flatMap((entry) => entry.targets))
  const shipped = new Set([...(allowedEntries as string[]), ...(optionalEntries as string[]), 'QUICK_START.md', 'RELEASE_CONTENTS.txt'])

  const links = extractRelativeLinks(readFileSync(join(rootDir, 'README.md'), 'utf8')) as string[]
  const unresolved = links.filter((target) => !shipped.has(target) && !rewritten.has(target) && !sourceOnly.has(target))
  assert.deepEqual(unresolved, [], 'a README link would be dead inside the archive')
})

test('the recipient-facing contents guide names every shipped document and the separate talk', async () => {
  const { readFileSync, existsSync } = await import('node:fs')
  const guidePath = join(rootDir, 'release', `codorq-${JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version}`, 'RELEASE_CONTENTS.txt')
  if (!existsSync(guidePath)) return // packaging has not been run in this checkout; the stager asserts the same thing

  const guide = readFileSync(guidePath, 'utf8')
  const shippedDocs = (allowedEntries as string[]).filter((entry) => entry.startsWith('docs/') && entry.endsWith('.md'))
  for (const entry of shippedDocs) {
    assert.ok(guide.includes(entry.slice(entry.lastIndexOf('/') + 1)), `${entry} must be named in RELEASE_CONTENTS.txt`)
  }
  assert.match(guide, /OTS 2026 talk/, 'the guide must say the talk is a separate attachment')
  assert.match(guide, /never part of the product ZIP/)
  assert.ok(!/only shipped documentation/i.test(guide))
})
