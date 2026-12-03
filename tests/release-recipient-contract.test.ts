import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { findRecipientContractViolation } from '../scripts/lib/release-recipient-contract.mjs'
import { collectRuntimeScripts, referencedScripts } from '../scripts/lib/release-runtime-scripts.mjs'
import { contentsGuideEntries, overlayBaselineRelease, redirectSkillDocumentLinks, writeContentsGuide } from '../scripts/lib/release-overlay.mjs'

// The recipient contract is maintainer-skills/codorq-internal-release/references/recipient-contract.md.
// These tests pin it as code: what the builder may ship, which runtime helpers must travel with the
// hooks, and that a baseline overlay cannot keep a stale copy of anything the candidate owns.

const rootDir = join(import.meta.dirname, '..')

function walkFiles(root: string, relativeDir = ''): string[] {
  const directory = relativeDir ? join(root, relativeDir) : root
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = relativeDir ? posix.join(relativeDir, entry.name) : entry.name
    if (entry.isDirectory()) files.push(...walkFiles(root, relative))
    else if (entry.isFile()) files.push(relative)
  }
  return files
}

const runtime = collectRuntimeScripts(rootDir) as { files: string[]; unresolved: string[]; excluded: string[] }
const runtimeScripts = new Set(runtime.files)

test('the contract rejects what the audit and the distributed archive keep out', () => {
  const rejected = [
    'CHANGELOG.md', 'CONTRIBUTING.md', 'START_HERE.md', 'RELEASE_CONTENTS.txt',
    'docs/agents/ROLE_GUIDES.md', 'docs/architecture/ARCHITECTURE.md', 'docs/memory/MEMORY_VNEXT.md',
    'docs/user/GETTING_STARTED.md', 'docs/reviews/finding.md', 'src/index.ts', 'tests/a.test.ts',
    'release/codorq-0.4.2.zip', 'nested/inner.zip', 'dist/index.d.ts', 'dist/index.js.map', 'web/dist/app.ts',
    'templates/wezterm/unapproved.lua', 'templates/wezterm/nested/helper.lua', 'docs/user/UNAPPROVED.md',
    'product-presentation/deep-dive.html', 'scripts/package-release.mjs', 'scripts/lib/release-manifest.mjs',
    'scripts/launchd/job.plist', 'scripts/lib/claude-model.d.mts', 'scripts/run-tests.mjs',
    'templates/skills/codorq-internal-release/SKILL.md', 'templates/skills/codorq/references/example.md',
    'maintainer-skills/codorq-internal-release/SKILL.md', 'node_modules/pkg/index.js'
  ]
  for (const path of rejected) {
    assert.ok(findRecipientContractViolation(path, { runtimeScripts }), `${path} must be rejected`)
  }
})

test('the contract admits the shape the distributed archive established', () => {
  const allowed = [
    '.nvmrc', 'BACKUP_AND_RESTORE.md', 'CONFIGURATION.md', 'CONTENTS.md', 'LICENSE', 'QUICK_START.md', 'README.md',
    'RELEASE_HISTORY.md', 'RELEASE_NOTES.md', 'SECURITY.md', 'START_HERE.html', 'THIRD_PARTY_NOTICES.txt',
    'USER_MANUAL.md', 'USER_MANUAL.html', 'mcp.example.json', 'mcp.example.remote.json', 'package.json', 'package-lock.json',
    'dist/index.js', 'dist/chunk-ABC123.js', 'web/dist/assets/index-ABC.css', 'docs/user/QUICK_START.md',
    'templates/wezterm/codorq-window-title.lua', 'docs/user/WEZTERM_WINDOW_TITLES.md', 'scripts/wezterm-title-setup.mjs',
    'docs/user/QUICK_START.html', 'licenses/react.txt', 'product-presentation/index.html',
    'templates/skills/codorq/SKILL.md', 'templates/skills/codorq/RECIPIENT_GUIDE.md',
    'scripts/hooks/claude-user-prompt-submit.sh', 'scripts/checkin-role-sync.mjs'
  ]
  for (const path of allowed) {
    assert.equal(findRecipientContractViolation(path, { runtimeScripts }), null, `${path} must be allowed`)
  }
})

test('the contract judges the path the archive would contain, not the spelling it was given', () => {
  const sneaky = [
    'dist/../CHANGELOG.md', 'licenses/../src/index.ts', 'docs/user/../agents/ROLE_GUIDES.md', './CHANGELOG.md',
    'templates/skills/codorq/../codorq-internal-release/SKILL.md', '/etc/passwd', 'C:/Windows/system.ini',
    '../outside.md', 'dist/../../outside.js', '.', 'dist//../CONTRIBUTING.md'
  ]
  for (const path of sneaky) assert.ok(findRecipientContractViolation(path, { runtimeScripts }), `${path} must be rejected`)
  assert.equal(findRecipientContractViolation('dist/../README.md', { runtimeScripts }), null, 'it normalizes to an allowed top-level file')
  assert.equal(findRecipientContractViolation('./dist/index.js', { runtimeScripts }), null)
})

test('a script outside the computed runtime set is not allowed even when it is a harmless .mjs', () => {
  assert.ok(findRecipientContractViolation('scripts/theme-browser-audit.mjs', { runtimeScripts }))
  assert.equal(findRecipientContractViolation('scripts/theme-browser-audit.mjs', { runtimeScripts: new Set(['scripts/theme-browser-audit.mjs']) }), null)
})

test('the runtime script set reaches every helper the hooks name and needs none the contract excludes', () => {
  assert.deepEqual(runtime.unresolved, [], 'the shipped runtime refers to a script that does not exist')
  assert.deepEqual(runtime.excluded, [], 'the shipped runtime needs a packaging or test helper')
  for (const helper of [
    'scripts/checkin-role-sync.mjs', 'scripts/claude-model-sync.mjs', 'scripts/context-measurement-heartbeat.mjs',
    'scripts/conversation-capture-hook.mjs', 'scripts/hooks/claude-user-prompt-submit.sh', 'scripts/lib/claude-model.mjs', 'scripts/lib/codex-model.mjs'
  ]) assert.ok(runtimeScripts.has(helper), `${helper} must travel with the hooks that call it`)
  for (const hook of readdirSync(join(rootDir, 'scripts/hooks'))) assert.ok(runtimeScripts.has(`scripts/hooks/${hook}`), `hook ${hook} ships`)
  for (const forbidden of ['scripts/package-release.mjs', 'scripts/package-handoff.mjs', 'scripts/lib/release-manifest.mjs', 'scripts/lib/release-overlay.mjs', 'scripts/run-tests.mjs']) {
    assert.ok(!runtimeScripts.has(forbidden), `${forbidden} must not ship`)
  }
})

test('every reference from a shipped script resolves inside the shipped set', () => {
  const dangling: string[] = []
  for (const file of runtime.files) {
    if (!/\.(?:mjs|js|cjs|sh)$/.test(file)) continue
    for (const target of referencedScripts(file, readFileSync(join(rootDir, file), 'utf8')) as string[]) {
      if (target.startsWith('scripts/') && !runtimeScripts.has(target)) dangling.push(`${file} -> ${target}`)
    }
  }
  assert.deepEqual(dangling, [])
})

test('the reference scanner reads relative imports, hook helpers and scripts/ literals', () => {
  assert.deepEqual(
    (referencedScripts('scripts/hooks/a.sh', 'node "$SCRIPT_DIR/../x.mjs" "${SCRIPT_DIR}/y.sh" ') as string[]).sort(),
    ['scripts/hooks/y.sh', 'scripts/x.mjs']
  )
  assert.deepEqual(
    (referencedScripts('scripts/lib/a.mjs', "import { b } from './b.mjs'\nconst c = await import('../c.mjs')") as string[]).sort(),
    ['scripts/c.mjs', 'scripts/lib/b.mjs']
  )
  assert.deepEqual(referencedScripts('scripts/z.mjs', "spawn('node', ['scripts/q.mjs'])"), ['scripts/q.mjs'])
})

test('limited early-access qualification retains client limits without promising this hotfix in a future version', () => {
  const packager = readFileSync(join(rootDir, 'scripts/package-release.mjs'), 'utf8')
  const appendix = packager.split('if (limitedEarlyAccess) {')[1]?.split('assertRecipientReleaseDocs()')[0] || ''
  assert.match(appendix, /Fresh registration and warm-resume onboarding.*are unverified on this exact build/)
  assert.match(appendix, /Package creation alone does not establish successful installation/)
  assert.match(appendix, /For current known limitations, read the release notes above/)
  assert.doesNotMatch(appendix, /Corrections are planned for \d+\.\d+\.\d+/)
})

function stageBaselineFixture() {
  const sandbox = mkdtempSync(join(tmpdir(), 'codorq-overlay-'))
  const candidate = join(sandbox, 'candidate')
  const staging = join(sandbox, 'staging')
  mkdirSync(join(candidate, 'dist'), { recursive: true })
  mkdirSync(join(candidate, 'web/dist'), { recursive: true })
  writeFileSync(join(candidate, 'dist/index.js'), '// candidate build\n')
  writeFileSync(join(candidate, 'web/dist/index.html'), '<!doctype html>\n')
  for (const entry of ['package.json', 'package-lock.json']) cpSync(join(rootDir, entry), join(candidate, entry))
  for (const entry of ['scripts', 'templates/skills', 'templates/wezterm', 'docs/release', 'docs/user']) cpSync(join(rootDir, entry), join(candidate, entry), { recursive: true })

  const write = (relative: string, text: string) => {
    mkdirSync(dirname(join(staging, relative)), { recursive: true })
    writeFileSync(join(staging, relative), text)
  }
  write('package.json', JSON.stringify({ name: 'codorq', version: '0.4.2' }))
  write('package-lock.json', '{}')
  write('dist/index.js', '// stale build\n')
  write('web/dist/index.html', 'stale\n')
  write('scripts/hooks/claude-session-start.sh', '# stale baseline hook\n')
  write('scripts/stale-only-helper.mjs', '// retired helper\n')
  write('templates/wezterm/codorq-window-title.lua', '-- stale formatter\n')
  write('templates/wezterm/stale-only.lua', '-- retired asset\n')
  write('docs/user/WEZTERM_WINDOW_TITLES.md', 'stale setup\n')
  write('templates/skills/codorq/SKILL.md', 'stale skill\n')
  write('templates/skills/codorq/RECIPIENT_GUIDE.md', 'distributed recipient guide\n')
  write('templates/skills/codorq/references/old.md', 'stale reference\n')
  write('templates/skills/retired-skill/SKILL.md', 'retired\n')
  write('templates/skills/codorq-internal-release/SKILL.md', 'maintainer skill\n')
  write('QUICK_START.md', '# Archive guide\n\n## First installation\nunzip codorq-0.4.2.zip\ncd codorq-0.4.2\n\n## Upgrade\nStale upgrade without rollback.\n\n## Long local state paths\nKeep this archive-specific advice.\n')
  write('docs/user/QUICK_START.md', '# Archive guide\n\n## First installation\ncd codorq-0.4.1\n\n## Upgrade\nStale nested upgrade.\n\n## Long local state paths\nKeep this nested archive-specific advice.\n')
  write('docs/user/QUICK_START.html', '<main><section><h2>First installation</h2><p>The ZIP creates a codorq-0.4.1 folder; this is 0.4.2.</p></section><section><h2>Upgrading an existing installation</h2><p>Stale HTML upgrade.</p></section><section><h2>Learn more</h2><p>Keep this offline archive advice.</p></section></main>\n')
  write('CONFIGURATION.md', 'Carried 0.4.1 configuration\n')
  write('BACKUP_AND_RESTORE.md', 'Carried 0.4.1 backup instructions\n')
  write('README.md', 'Codorq 0.4.2 overview\n')
  write('SECURITY.md', 'Codorq 0.4.1 early access\n')
  write('RELEASE_NOTES.md', 'old\n')
  write('RELEASE_HISTORY.md', '# History\n\n## 0.4.2 \u2014 candidate\n\n## 0.4.1 \u2014 distributed\n')
  write('START_HERE.html', 'old\n')
  return { sandbox, candidate, staging }
}

test('a baseline overlay replaces stale hooks, helpers and skills from the candidate and reports what it carries', () => {
  const { sandbox, candidate, staging } = stageBaselineFixture()
  try {
    const report = overlayBaselineRelease({ rootDir: candidate, stagingRoot: staging, version: '0.5.0' }) as {
      baselineVersion: string; priorVersions: string[]; scripts: string[]; carriedRecipientGuides: string[]; sharedRecipientGuides: string[]; missingRecipientGuides: string[]
      retiredSkills: string[]; skillFilesNotShipped: string[]; staleVersionMentions: string[]
    }
    assert.equal(report.baselineVersion, '0.4.2')
    assert.deepEqual(report.priorVersions, ['0.4.1', '0.4.2'], 'every release the baseline history names is a prior version')

    for (const file of ['templates/wezterm/codorq-window-title.lua', 'docs/user/WEZTERM_WINDOW_TITLES.md']) {
      assert.equal(readFileSync(join(staging, file), 'utf8'), readFileSync(join(candidate, file), 'utf8'), `${file} is replaced with candidate bytes`)
    }
    assert.ok(!existsSync(join(staging, 'templates/wezterm/stale-only.lua')))
    assert.ok(existsSync(join(staging, 'scripts/wezterm-title-setup.mjs')))
    const shippedScripts = walkFiles(staging, 'scripts')
    assert.deepEqual(shippedScripts, runtime.files, 'scripts are exactly the computed runtime set')
    assert.equal(readFileSync(join(staging, 'scripts/hooks/claude-session-start.sh'), 'utf8'), readFileSync(join(rootDir, 'scripts/hooks/claude-session-start.sh'), 'utf8'), 'the stale baseline hook is replaced')
    assert.ok(!existsSync(join(staging, 'scripts/stale-only-helper.mjs')), 'a retired baseline script does not survive')
    assert.ok(existsSync(join(staging, 'scripts/checkin-role-sync.mjs')), 'a helper the baseline lacked is added')

    assert.equal(readFileSync(join(staging, 'templates/skills/codorq/SKILL.md'), 'utf8'), readFileSync(join(rootDir, 'templates/skills/codorq/SKILL.md'), 'utf8'))
    assert.equal(readFileSync(join(staging, 'templates/skills/codorq/RECIPIENT_GUIDE.md'), 'utf8'), readFileSync(join(candidate, 'templates/skills/codorq/RECIPIENT_GUIDE.md'), 'utf8'), 'the current guide replaces stale baseline guidance')
    assert.ok(!report.carriedRecipientGuides.includes('codorq'), 'current source must win over carried baseline bytes')
    assert.ok(report.sharedRecipientGuides.includes('codorq-mcp'), 'a skill without its own guide receives the current shared recipient guide')
    assert.equal(readFileSync(join(staging, 'templates/skills/codorq-mcp/RECIPIENT_GUIDE.md'), 'utf8'), readFileSync(join(candidate, 'templates/skills/codorq/RECIPIENT_GUIDE.md'), 'utf8'))
    assert.ok(!existsSync(join(staging, 'templates/skills/codorq/references')), 'a baseline-only skill file does not survive')
    assert.ok(!existsSync(join(staging, 'templates/skills/retired-skill')), 'a retired skill is removed')
    assert.deepEqual(report.retiredSkills.sort(), ['codorq-internal-release', 'retired-skill'])
    assert.ok(!existsSync(join(staging, 'templates/skills/codorq-internal-release')), 'the release-engineering skill never ships')
    assert.ok(report.skillFilesNotShipped.includes('templates/skills/multi-agent-plan-execution/references/pr-review-example.md'), 'an unapproved skill support file is reported, not shipped')

    for (const name of ['README.md', 'SECURITY.md', 'CONFIGURATION.md']) {
      assert.equal(readFileSync(join(staging, name), 'utf8'), readFileSync(join(candidate, 'docs/release', name), 'utf8'), `${name} comes from the refreshed recipient source`)
    }
    const sourceMarkdown = readFileSync(join(candidate, 'docs/user/QUICK_START.md'), 'utf8')
    const sourceUpgrade = sourceMarkdown.match(/^## (?:\d+\. )?Upgrade[^\n]*\n[\s\S]*?(?=^## |$(?![\s\S]))/m)![0].replace(/^## \d+\. /, '## ')
    for (const file of ['QUICK_START.md', 'docs/user/QUICK_START.md']) {
      const text = readFileSync(join(staging, file), 'utf8')
      const upgrade = text.match(/^## Upgrade[^\n]*\n[\s\S]*?(?=^## |$(?![\s\S]))/m)![0]
      const expected = file.startsWith('docs/')
        ? sourceUpgrade.replaceAll('](BACKUP_AND_RESTORE.md)', '](../../BACKUP_AND_RESTORE.md)').replaceAll('](USER_MANUAL.md#', '](../../USER_MANUAL.md#')
        : sourceUpgrade
      assert.equal(upgrade, expected, `${file} uses the accepted 0.5 upgrade section with correct archive links`)
      assert.match(upgrade, /do not start the old version against the migrated database/)
      assert.match(upgrade, /Restore the backup's database dump and `CODORQ_DIR` copy only through a separately approved live\s+recovery/)
      assert.match(text, /## First installation\n(?:unzip codorq-0.5.0.zip\n)?cd codorq-0.5.0/)
      assert.match(text, /## Long local state paths\nKeep this/)
      assert.doesNotMatch(text, /npm run build:all|Stale.*upgrade/)
    }
    const html = readFileSync(join(staging, 'docs/user/QUICK_START.html'), 'utf8')
    const sourceHtml = readFileSync(join(candidate, 'docs/user/QUICK_START.html'), 'utf8')
    const htmlUpgrade = sourceHtml.match(/<section\b[^>]*id="upgrade"[^>]*>[\s\S]*?<\/section>/)![0]
      .replace(/(<h2>)\d+\. /, '$1').replaceAll('href="BACKUP_AND_RESTORE.md"', 'href="../../BACKUP_AND_RESTORE.md"').replaceAll('href="USER_MANUAL.md#', 'href="../../USER_MANUAL.md#')
    assert.ok(html.includes(htmlUpgrade), 'offline HTML uses the source upgrade section and archive-relative links')
    assert.match(html, /If migrations were applied, do not start the old version against the same database/)
    assert.match(html, /Restore the backup's database dump and <code>CODORQ_DIR<\/code> copy only through a separately approved live recovery/)
    assert.match(html, /First installation<\/h2><p>The ZIP creates a codorq-0.5.0 folder/)
    assert.match(html, /<main>\s*<section><h2>Manual Codex launch<\/h2>[\s\S]*?codex --no-daemon[\s\S]*?CODORQ_AGENT_ROLES=lead,dev claude[\s\S]*?c as dev,reviewer[\s\S]*?href="\.\.\/\.\.\/CONFIGURATION\.md#agent-roles-at-launch"/,
      'the offline guide shows the manual Codex launch and agent roles inside the guide content')
    const rootGuide = readFileSync(join(staging, 'QUICK_START.md'), 'utf8')
    assert.match(rootGuide, /## Manual Codex launch[\s\S]*?codex --no-daemon[\s\S]*?CODORQ_AGENT_ROLES=dev,reviewer,qa claude[\s\S]*?\(CONFIGURATION\.md#agent-roles-at-launch\)/)
    assert.match(html, /Keep this offline archive advice/)
    assert.doesNotMatch(html, /npm run build:all|Stale HTML upgrade/)
    assert.deepEqual(report.staleVersionMentions, ['BACKUP_AND_RESTORE.md (0.4.1)'], 'refreshed configuration is current; an untouched baseline document still reports stale version text')
    assert.equal(readFileSync(join(staging, 'dist/index.js'), 'utf8'), '// candidate build\n')
    assert.equal(readFileSync(join(staging, 'RELEASE_NOTES.md'), 'utf8'), readFileSync(join(rootDir, 'docs/release/RELEASE_NOTES.md'), 'utf8'))

    const violations = walkFiles(staging)
      .map((file) => findRecipientContractViolation(file, { runtimeScripts }))
      .filter(Boolean)
    assert.deepEqual(violations, [], 'the overlaid tree stays inside the recipient contract')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('recipient upgrade mapping also accepts an HTML baseline with an upgrade id', () => {
  const { sandbox, candidate, staging } = stageBaselineFixture()
  try {
    const path = join(staging, 'docs/user/QUICK_START.html')
    writeFileSync(path, readFileSync(path, 'utf8').replace('<section><h2>Upgrading', '<section id="upgrade"><h2>Upgrading'))
    overlayBaselineRelease({ rootDir: candidate, stagingRoot: staging, version: '0.5.0' })
    assert.match(readFileSync(path, 'utf8'), /<section id="upgrade"><h2>Upgrade an existing installation<\/h2>/)
    assert.match(readFileSync(path, 'utf8'), /only pending migrations/)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

// The exact docs/user/QUICK_START.html of the distributed 0.5.0 archive (manual-r2, SHA-256 5984068b…),
// extracted read-only: one bare <main>, its title inside, no main#content.
const distributedQuickStartHtml = readFileSync(new URL('./fixtures/release-baseline-0.5.0/docs-user-QUICK_START.html', import.meta.url), 'utf8')

test('the distributed 0.5.0 Quick Start gets the manual launch note inside its single bare main', () => {
  const { sandbox, candidate, staging } = stageBaselineFixture()
  try {
    const path = join(staging, 'docs/user/QUICK_START.html')
    writeFileSync(path, distributedQuickStartHtml)
    overlayBaselineRelease({ rootDir: candidate, stagingRoot: staging, version: '0.5.1' })
    const html = readFileSync(path, 'utf8')
    assert.equal(html.match(/<main(?=[\s>])/g)?.length, 1)
    const main = html.slice(html.indexOf('<main>'), html.indexOf('</main>'))
    assert.match(main, /<h1>Codorq 0\.5\.0 early access<\/h1><p>A local workspace[^<]*<\/p>\s*<section><h2>Manual Codex launch<\/h2>[\s\S]*?codex --no-daemon[\s\S]*?CODORQ_AGENT_ROLES=lead,dev claude[\s\S]*?<\/section>\s*<section><h2>First installation<\/h2>/,
      'the note follows the title and precedes the first section, inside main')
    assert.match(main, /<section id="upgrade">/)
    assert.match(main, /<h2>Learn more<\/h2>/)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('an identified main#content still receives the note inside main, never in the header', () => {
  const { sandbox, candidate, staging } = stageBaselineFixture()
  try {
    const path = join(staging, 'docs/user/QUICK_START.html')
    writeFileSync(path, '<header><h1>Guide</h1></header><main id="content"><section><h2>First installation</h2><p>x</p></section><section><h2>Upgrade</h2><p>old</p></section></main>\n')
    overlayBaselineRelease({ rootDir: candidate, stagingRoot: staging, version: '0.5.1' })
    const html = readFileSync(path, 'utf8')
    assert.match(html, /^<header><h1>Guide<\/h1><\/header><main id="content"><section><h2>Manual Codex launch<\/h2>/)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('a baseline Quick Start without exactly one main element refuses the launch note', () => {
  for (const content of [
    '<section><h2>First installation</h2></section><section><h2>Upgrade</h2><p>old</p></section>\n',
    '<main><section><h2>Upgrade</h2><p>old</p></section></main><main><p>second</p></main>\n'
  ]) {
    const { sandbox, candidate, staging } = stageBaselineFixture()
    try {
      writeFileSync(join(staging, 'docs/user/QUICK_START.html'), content)
      assert.throws(() => overlayBaselineRelease({ rootDir: candidate, stagingRoot: staging, version: '0.5.1' }), /Expected one Quick Start main element/)
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  }
})

test('recipient upgrade mapping refuses missing or ambiguous source and baseline sections', () => {
  for (const [relative, inSource, content] of [
    ['docs/user/QUICK_START.md', true, '# No upgrade section\n'],
    ['docs/user/QUICK_START.html', true, '<section id="upgrade">one</section><section id="upgrade">two</section>'],
    ['QUICK_START.md', false, '# No upgrade section\n'],
    ['docs/user/QUICK_START.html', false, '<section><h2>Upgrade</h2>one</section><section><h2>Upgrade</h2>two</section>']
  ] as const) {
    const { sandbox, candidate, staging } = stageBaselineFixture()
    try {
      writeFileSync(join(inSource ? candidate : staging, relative), content)
      assert.throws(() => overlayBaselineRelease({ rootDir: candidate, stagingRoot: staging, version: '0.5.0' }), /Expected one recipient upgrade section/)
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  }
})

test('the contents guide lists exactly the staged files, so it cannot claim an absent one or omit a present one', () => {
  const { sandbox, candidate, staging } = stageBaselineFixture()
  try {
    overlayBaselineRelease({ rootDir: candidate, stagingRoot: staging, version: '0.5.0' })
    writeContentsGuide(staging)
    const guide = readFileSync(join(staging, 'CONTENTS.md'), 'utf8')
    const listed = [...guide.matchAll(/^\| (\S+) \| .+ \|$/gm)].map((match) => match[1]).filter((name) => name !== 'File' && name !== '---')
    const expected = [...(contentsGuideEntries(staging) as string[]), 'CONTENTS.md']
    assert.deepEqual(listed, expected)
    assert.ok(listed.includes('scripts/hooks/claude-user-prompt-submit.sh') && listed.includes('scripts/checkin-role-sync.mjs'))
    assert.ok(!listed.some((name) => name.startsWith('dist/') || name.startsWith('web/dist/')), 'built output is described in prose, not listed')
    assert.ok(!listed.includes('scripts/stale-only-helper.mjs'))
    assert.match(guide, /^# Package contents\n\nBuilt runtime: dist\/\. Built cockpit: web\/dist\/\./)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('source skill links to unshipped documents are redirected to the recipient guide, and only those', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'codorq-skill-links-'))
  try {
    const skill = join(sandbox, 'templates/skills/demo')
    mkdirSync(join(skill, 'references'), { recursive: true })
    writeFileSync(join(skill, 'RECIPIENT_GUIDE.md'), 'guide\n')
    writeFileSync(join(skill, 'references/local.md'), 'kept\n')
    writeFileSync(join(skill, 'SKILL.md'), [
      '[Identity](../../../docs/agents/AGENT_GUIDELINES.md#pane-bound-identity-first)',
      '[Local](references/local.md)',
      '[Guide](RECIPIENT_GUIDE.md)',
      '[Site](https://example.com/page)',
      '[Anchor](#top)',
      'See `../../../docs/agents/ROLE_GUIDES.md` for roles.'
    ].join('\n') + '\n')
    const result = redirectSkillDocumentLinks(sandbox) as { skillLinksRedirected: string[]; skillDocumentMentions: string[] }
    const text = readFileSync(join(skill, 'SKILL.md'), 'utf8')
    assert.match(text, /\[Identity\]\(RECIPIENT_GUIDE\.md\)/)
    assert.match(text, /\[Local\]\(references\/local\.md\)/)
    assert.match(text, /\[Site\]\(https:\/\/example\.com\/page\)/)
    assert.match(text, /\[Anchor\]\(#top\)/)
    assert.deepEqual(result.skillLinksRedirected, ['templates/skills/demo/SKILL.md -> ../../../docs/agents/AGENT_GUIDELINES.md#pane-bound-identity-first'])
    assert.deepEqual(result.skillDocumentMentions, ['templates/skills/demo/SKILL.md: ../../../docs/agents/ROLE_GUIDES.md'], 'a plain-text mention is reported, not rewritten')

    const bare = join(sandbox, 'templates/skills/no-guide')
    mkdirSync(bare, { recursive: true })
    writeFileSync(join(bare, 'SKILL.md'), '[Identity](../../../docs/agents/AGENT_GUIDELINES.md)\n')
    redirectSkillDocumentLinks(sandbox)
    assert.match(readFileSync(join(bare, 'SKILL.md'), 'utf8'), /docs\/agents\/AGENT_GUIDELINES\.md/, 'without a guide the link is left for the link check to refuse')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('the recipient early-access build refuses to stage without installed-client onboarding evidence', { skip: !existsSync(join(rootDir, 'dist')) }, () => {
  const result = spawnSync('node', ['scripts/package-release.mjs', '--early-access', '--skip-build'], { cwd: rootDir, encoding: 'utf8', env: { ...process.env, CODORQ_RELEASE_BASELINE_ARCHIVE: '', CODORQ_ONBOARDING_REPORT: '' } })
  rmSync(join(rootDir, 'release', `codorq-${JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version}`), { recursive: true, force: true })
  assert.notEqual(result.status, 0, 'a recipient archive must not be built from the engineering manifest')
  const output = `${result.stdout}${result.stderr}`
  assert.match(output, /CODORQ_ONBOARDING_REPORT/, 'the failure identifies the required installed-client report')
  assert.match(output, /Fixture PASS is not installed-client PASS/, 'deterministic coverage cannot bypass deployment evidence')
})
