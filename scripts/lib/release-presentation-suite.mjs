// The dated product presentation suite, curated for the release archive.
//
// docs/presentation is on the packaging forbidden-path list, and stays there: it holds dated
// archive bundles, demo-game material and drafts that must never reach a recipient. So the suite
// ships as an explicit membership list copied into product-presentation/ at the archive root,
// never as a directory include. Adding a file to the suite means naming it here.
//
// The bundle is a snapshot, not live documentation. Its entry page says so in the header, because
// a reader who opens an HTML file out of a ZIP has no other way to know which repository state the
// numbers describe.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Where the archive's presentation bundle lives, and the page a reader is pointed at. */
export const PRESENTATION_SUITE_DIR = 'product-presentation'
export const PRESENTATION_SUITE_ENTRY = `${PRESENTATION_SUITE_DIR}/index.html`

/** The visible date boundary. Both strings are asserted in the packaged entry page. */
export const PRESENTATION_SNAPSHOT_LABEL = 'Snapshot: 30 August 2026'
export const PRESENTATION_SNAPSHOT_COMMIT = 'main@1225865'

/** The source the entry page is generated from; it keeps its own name out of the bundle. */
export const PRESENTATION_SUITE_SOURCE_INDEX = 'codorq-overview.html'

/**
 * Everything else the suite ships, by its descriptive name. The entry page and the deep dives link
 * each other by these names, so the list is also the link closure: a member that references a file
 * absent from here would leave a dead link inside the archive, which the artifact test checks.
 */
export const PRESENTATION_SUITE_MEMBERS = [
  'codorq-product-presentation.html',
  'codorq-technical-architecture-quality-overview.html',
  'codorq-agent-lifecycle-explainer.html',
  'codorq-code-derived-architecture-playground.html',
  'codorq-memory-distillation-explainer.html',
  'codorq-evolution-timeline.html',
  'codorq-compact-resume-session-example.html',
  'codorq-compact-resume-session-example.md',
  'doc-viewer.html',
  'MEMORY_SYSTEM_GUIDE.md',
  'MEMORY_SCOPE_CONTRACT.md',
  'MEMORY_DISTILLATION_PLAN.md'
]

/**
 * Rewrites applied to every shipped HTML file. The suite's entry point is `index.html` in the
 * archive, so every "back to the overview" link has to follow the rename or it dies in the ZIP.
 */
function retargetEntryLinks(html) {
  return html.split(PRESENTATION_SUITE_SOURCE_INDEX).join('index.html')
}

/**
 * The entry page additionally loses the historical archive card - those bundles are deliberately
 * not shipped, and the public source export already carries the overview without it - and reaches
 * the memory documents as siblings, because the bundle is flat while the repository keeps them
 * under docs/memory.
 */
function buildEntryPage(source) {
  const archiveCard = /\s*<a class="card" href="archive\/index\.html">[\s\S]*?<\/a>/
  let html = retargetEntryLinks(source)
    .replace(archiveCard, '')
    .split('../memory/MEMORY_').join('MEMORY_')
    .replace('<title>Codorq Overview</title>', '<title>Codorq Product Presentation Suite</title>')

  const eyebrow = '<div class="eyebrow">Open-source documentation · local-first coordination runtime</div>'
  if (!html.includes(eyebrow)) {
    throw new Error('presentation suite: expected the overview eyebrow line')
  }
  html = html.replace(
    eyebrow,
    `<div class="eyebrow">Codorq Product Presentation Suite · ${PRESENTATION_SNAPSHOT_LABEL} · <code>${PRESENTATION_SNAPSHOT_COMMIT}</code></div>`
  )

  const heading = '<h1>Codorq</h1>'
  if (!html.includes(heading)) {
    throw new Error('presentation suite: expected the overview h1')
  }
  html = html.replace(heading, '<h1>Codorq Product Presentation Suite</h1>')

  const snapshotFact = '<div class="fact"><strong>Release candidate checked on 3 December 2026</strong><span>Planned 1.0 public source release on 4 December 2026 (Europe/Ljubljana). Deep dives that keep the 2026-08-30 repository snapshot (<code>main@1225865</code>) say so on their first screen.</span></div>'
  if (!html.includes(snapshotFact)) {
    throw new Error('presentation suite: expected the overview snapshot fact')
  }
  html = html.replace(
    snapshotFact,
    `<div class="fact"><strong>${PRESENTATION_SNAPSHOT_LABEL}</strong><span>This suite describes repository state at <code>${PRESENTATION_SNAPSHOT_COMMIT}</code>. It is a dated snapshot, not live runtime state.</span></div>`
  )

  if (html.includes('archive/index.html')) {
    throw new Error('presentation suite: the entry page still references the historical archive')
  }
  return html
}

/**
 * Copies the curated suite into `<stagingRoot>/product-presentation/` and returns the archive-
 * relative paths written, newest generation first, for the manifest and the artifact test.
 */
export function buildPresentationSuite({ rootDir, stagingRoot }) {
  const sourceDir = join(rootDir, 'docs', 'presentation')
  const targetDir = join(stagingRoot, PRESENTATION_SUITE_DIR)
  mkdirSync(targetDir, { recursive: true })

  const entrySource = readFileSync(join(sourceDir, PRESENTATION_SUITE_SOURCE_INDEX), 'utf8')
  writeFileSync(join(targetDir, 'index.html'), buildEntryPage(entrySource), 'utf8')

  for (const member of PRESENTATION_SUITE_MEMBERS) {
    if (member.endsWith('.html')) {
      writeFileSync(
        join(targetDir, member),
        retargetEntryLinks(readFileSync(join(sourceDir, member), 'utf8')),
        'utf8'
      )
    } else {
      copyFileSync(join(sourceDir, member), join(targetDir, member))
    }
  }

  return [PRESENTATION_SUITE_ENTRY, ...PRESENTATION_SUITE_MEMBERS.map((member) => `${PRESENTATION_SUITE_DIR}/${member}`)]
}
