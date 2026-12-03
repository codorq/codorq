// Refreshing the last distributed archive with the candidate's runtime surface.
//
// A baseline overlay keeps the recipient-shaped archive and replaces what changed. The previous
// overlay named seven scripts and the built output, so a candidate whose hooks, helpers or skills had
// moved on shipped the baseline's versions of them. Here everything the candidate owns is replaced
// whole (a baseline file the candidate no longer has is removed, not kept), and the few things the
// repository cannot supply are carried forward by name and reported rather than carried silently.
// Recipient README and SECURITY come from docs/release; only the upgrade section of the archive
// Quick Starts comes from docs/user, preserving their archive-specific installation instructions.
// A missing manual Codex startup block is added without replacing that install flow.

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { spawnSync } from 'node:child_process'
import { collectRuntimeScripts } from './release-runtime-scripts.mjs'
import { approvedSkillSupportFiles, approvedTerminalFiles, releaseEngineeringSkills } from './release-recipient-contract.mjs'

const versionedDocuments = ['QUICK_START.md', 'docs/user/QUICK_START.md', 'docs/user/QUICK_START.html']
const priorVersionHistory = new Set(['RELEASE_HISTORY.md', 'RELEASE_NOTES.md'])
// Replaced from the candidate, so prior version strings in upgrade guidance describe supported
// baselines. The scan below is for documents the overlay still carries from the baseline.
const candidateOwned = /^(?:dist\/|web\/dist\/|scripts\/|templates\/|START_HERE\.html$|README\.md$|SECURITY\.md$|QUICK_START\.md$|docs\/user\/QUICK_START\.(?:md|html)$|package(?:-lock)?\.json$)/
const textFile = /\.(?:md|html|txt|json|sh|mjs|js)$/

function walkFiles(root, relativeDir = '') {
  const absolute = relativeDir ? join(root, relativeDir) : root
  if (!existsSync(absolute)) return []
  const files = []
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const relative = relativeDir ? posix.join(relativeDir, entry.name) : entry.name
    if (entry.isDirectory()) files.push(...walkFiles(root, relative))
    else if (entry.isFile()) files.push(relative)
  }
  return files
}

function replaceEntry(rootDir, stagingRoot, entry) {
  const source = join(rootDir, entry)
  if (!existsSync(source)) throw new Error(`Required release overlay is missing: ${entry}`)
  const target = join(stagingRoot, entry)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(join(target, '..'), { recursive: true })
  cpSync(source, target, { recursive: statSync(source).isDirectory(), force: true })
}

function copyFile(rootDir, stagingRoot, relative) {
  const target = join(stagingRoot, relative)
  mkdirSync(join(target, '..'), { recursive: true })
  cpSync(join(rootDir, relative), target, { force: true })
}

/**
 * A source skill links to repository documents the recipient archive does not carry. The distributed
 * archive points those links at the skill's own RECIPIENT_GUIDE.md instead (for example
 * `[Pane-Bound Identity First](../../../docs/agents/AGENT_GUIDELINES.md#...)` became
 * `[Pane-Bound Identity First](RECIPIENT_GUIDE.md)`), so that is the one rewrite made here. Plain-text
 * mentions of unshipped documents are not links and are only reported.
 */
export function redirectSkillDocumentLinks(stagingRoot) {
  const skillLinksRedirected = []
  const skillDocumentMentions = []
  const skillsRoot = join(stagingRoot, 'templates/skills')
  for (const file of walkFiles(skillsRoot)) {
    if (posix.basename(file) !== 'SKILL.md') continue
    const skill = posix.dirname(file)
    const hasGuide = existsSync(join(skillsRoot, skill, 'RECIPIENT_GUIDE.md'))
    const path = join(skillsRoot, file)
    const before = readFileSync(path, 'utf8')
    const after = before.replace(/\]\(([^)\s]+)\)/g, (match, target) => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) return match
      const withoutAnchor = target.split('#')[0]
      if (!withoutAnchor || !hasGuide || existsSync(join(skillsRoot, skill, withoutAnchor))) return match
      skillLinksRedirected.push(`templates/skills/${file} -> ${target}`)
      return '](RECIPIENT_GUIDE.md)'
    })
    if (after !== before) writeFileSync(path, after, 'utf8')
    for (const mention of after.matchAll(/(?:\.\.\/)*docs\/[A-Za-z0-9_./-]+\.(?:md|html)/g)) {
      skillDocumentMentions.push(`templates/skills/${file}: ${mention[0]}`)
    }
  }
  return { skillLinksRedirected, skillDocumentMentions: [...new Set(skillDocumentMentions)].sort() }
}

/** Refresh upgrade guidance and the manual launch note; preserve the baseline install flow. */
function refreshRecipientUpgradeGuidance(rootDir, stagingRoot) {
  const markdownSection = /^## (?:\d+\. )?Upgrade[^\n]*\n[\s\S]*?(?=^## |$(?![\s\S]))/gm
  const htmlSourceSection = /<section\b[^>]*id="upgrade"[^>]*>[\s\S]*?<\/section>/g
  const htmlTargetSection = /<section\b[^>]*>\s*<h2>[^<]*Upgrad[^<]*<\/h2>[\s\S]*?<\/section>/g
  for (const relative of versionedDocuments) {
    const html = relative.endsWith('.html')
    const source = join(rootDir, 'docs/user', html ? 'QUICK_START.html' : 'QUICK_START.md')
    const sections = readFileSync(source, 'utf8').match(html ? htmlSourceSection : markdownSection)
    if (sections?.length !== 1) throw new Error(`Expected one recipient upgrade section in source: ${source}`)
    let upgrade = sections[0].replace(html ? /(<h2>)\d+\. / : /^## \d+\. /, html ? '$1' : '## ')
    if (relative.startsWith('docs/user/')) {
      upgrade = upgrade.replace(/(\]\(|href=")(BACKUP_AND_RESTORE\.md|USER_MANUAL\.md)(?=[#)"])/g, '$1../../$2')
    }
    const target = join(stagingRoot, relative)
    const before = readFileSync(target, 'utf8')
    const pattern = html ? htmlTargetSection : markdownSection
    if (before.match(pattern)?.length !== 1) throw new Error(`Expected one recipient upgrade section in baseline: ${relative}`)
    let next = before.replace(pattern, () => upgrade)
    if (!next.includes('codex --no-daemon')) {
      const configuration = relative.startsWith('docs/user/') ? '../../CONFIGURATION.md' : 'CONFIGURATION.md'
      const note = 'Use this for every manual Codex pane, including the first. Managed launches add the flag automatically. ' +
        "Codorq's shared runtime is separate from the Codex daemon. The flag alone does not prove pane ownership or fix Computer Use/MCP binding; follow the verified identity/check-in flow."
      const roles = "For Claude Code, set agent roles on the launch command, for example CODORQ_AGENT_ROLES=lead,dev claude or CODORQ_AGENT_ROLES=dev,reviewer,qa claude. " +
        'For Codex, name the roles in the first check-in, for example c as dev,reviewer. Roles never prove identity or claim the workspace lead.'
      const launch = html
        ? `<section><h2>Manual Codex launch</h2><p>After the shared runtime is running, open a tmux pane in the project directory and run:</p><pre><code>codex --no-daemon</code></pre><p>${note} See <a href="${configuration}#codex-cli-and-notify">Codex daemon guidance</a>.</p><p>${roles} See <a href="${configuration}#agent-roles-at-launch">Agent roles at launch</a>.</p></section>`
        : `\n## Manual Codex launch\n\nAfter the shared runtime is running, open a tmux pane in the project directory and run:\n\n\`\`\`bash\ncodex --no-daemon\n\`\`\`\n\n${note} See [Codex daemon guidance](${configuration}#codex-cli-and-notify).\n\n${roles} See [Agent roles at launch](${configuration}#agent-roles-at-launch).\n`
      if (html) {
        // The distributed 0.5.0 guide has one bare <main>; later guides use <main id="content">.
        // Either way the note goes inside that single main, before its first section.
        const mains = [...next.matchAll(/<main(?=[\s>])[^>]*>/g)]
        if (mains.length !== 1) throw new Error(`Expected one Quick Start main element in baseline: ${relative}`)
        const mainOpen = mains[0].index + mains[0][0].length
        const mainClose = next.indexOf('</main>', mainOpen)
        if (mainClose < 0) throw new Error(`Expected a closed Quick Start main element in baseline: ${relative}`)
        const section = next.slice(mainOpen, mainClose).search(/<section(?=[\s>])/)
        const at = section < 0 ? mainOpen : mainOpen + section
        next = `${next.slice(0, at)}${section < 0 ? '\n' : ''}${launch}\n${next.slice(at)}`
      } else {
        const title = /^# [^\n]+\n/m
        if ((next.match(title) || []).length !== 1) throw new Error(`Expected one Quick Start title in baseline: ${relative}`)
        next = next.replace(title, match => `${match}\n${launch}`)
      }
    }
    writeFileSync(target, next, 'utf8')
  }
}

/**
 * Overlay the candidate at `rootDir` onto the extracted baseline at `stagingRoot`.
 * Returns what was carried forward or left out, so a reviewer sees it instead of inferring it.
 */
export function overlayBaselineRelease({ rootDir, stagingRoot, version }) {
  const report = {
    baselineVersion: JSON.parse(readFileSync(join(stagingRoot, 'package.json'), 'utf8')).version,
    scripts: [],
    terminalFiles: [],
    skills: [],
    retiredSkills: [],
    carriedRecipientGuides: [],
    missingRecipientGuides: [],
    skillFilesNotShipped: [],
    skillLinksRedirected: [],
    skillDocumentMentions: [],
    sharedRecipientGuides: [],
    priorVersions: [],
    staleVersionMentions: []
  }
  // Every release the baseline knows about, read before the candidate's history replaces it: a
  // baseline built from an older one still says the older version in places the newest cut never touched.
  const baselineHistory = join(stagingRoot, 'RELEASE_HISTORY.md')
  const prior = new Set([report.baselineVersion])
  if (existsSync(baselineHistory)) {
    for (const match of readFileSync(baselineHistory, 'utf8').matchAll(/^#{2,3}\s+(\d+\.\d+\.\d+)\b/gm)) prior.add(match[1])
  }
  prior.delete(version)
  report.priorVersions = [...prior].sort()

  for (const entry of ['dist', 'web/dist', 'package.json', 'package-lock.json']) replaceEntry(rootDir, stagingRoot, entry)

  // Replace the complete optional integration directory so retired baseline assets cannot survive.
  rmSync(join(stagingRoot, 'templates/wezterm'), { recursive: true, force: true })
  for (const file of approvedTerminalFiles) replaceEntry(rootDir, stagingRoot, file)
  report.terminalFiles = [...approvedTerminalFiles].sort()

  const runtime = collectRuntimeScripts(rootDir)
  if (runtime.unresolved.length > 0) throw new Error(`The shipped runtime refers to scripts that do not exist:\n${runtime.unresolved.join('\n')}`)
  if (runtime.excluded.length > 0) throw new Error(`The shipped runtime needs helpers the recipient contract excludes:\n${runtime.excluded.join('\n')}`)
  rmSync(join(stagingRoot, 'scripts'), { recursive: true, force: true })
  for (const file of runtime.files) copyFile(rootDir, stagingRoot, file)
  report.scripts = runtime.files

  const baselineSkills = join(stagingRoot, 'templates/skills')
  const baselineGuides = new Map()
  for (const file of walkFiles(baselineSkills)) {
    if (posix.basename(file) === 'RECIPIENT_GUIDE.md') baselineGuides.set(posix.dirname(file), readFileSync(join(baselineSkills, file)))
  }
  const baselineSkillNames = new Set([...walkFiles(baselineSkills)].map((file) => file.split('/')[0]))
  rmSync(baselineSkills, { recursive: true, force: true })
  const candidateSkills = join(rootDir, 'templates/skills')
  for (const entry of readdirSync(candidateSkills, { withFileTypes: true })) {
    if (!entry.isDirectory() || releaseEngineeringSkills.has(entry.name)) continue
    report.skills.push(entry.name)
    for (const file of walkFiles(candidateSkills, entry.name)) {
      const relative = `templates/skills/${file}`
      const name = file.slice(entry.name.length + 1)
      if (name === 'SKILL.md' || name === 'RECIPIENT_GUIDE.md' || approvedSkillSupportFiles.has(relative)) copyFile(rootDir, stagingRoot, relative)
      else report.skillFilesNotShipped.push(relative)
    }
    const guide = join(stagingRoot, 'templates/skills', entry.name, 'RECIPIENT_GUIDE.md')
    if (!existsSync(guide)) {
      const sharedGuide = join(candidateSkills, 'codorq', 'RECIPIENT_GUIDE.md')
      if (existsSync(sharedGuide)) {
        // Refresh every skill's recipient help from the current shared recovery guide instead of
        // carrying an older generic guide that can contradict the skill shipped beside it.
        copyFileSync(sharedGuide, guide)
        report.sharedRecipientGuides.push(entry.name)
      } else if (baselineGuides.has(entry.name)) {
        // Keep baseline bytes only when this repository has no current recipient guide source.
        writeFileSync(guide, baselineGuides.get(entry.name))
        report.carriedRecipientGuides.push(entry.name)
      } else {
        report.missingRecipientGuides.push(entry.name)
      }
    }
  }
  report.retiredSkills = [...baselineSkillNames].filter((name) => !report.skills.includes(name)).sort()
  Object.assign(report, redirectSkillDocumentLinks(stagingRoot))

  for (const [target, source] of [
    ['README.md', 'docs/release/README.md'],
    ['SECURITY.md', 'docs/release/SECURITY.md'],
    ['RELEASE_NOTES.md', 'docs/release/RELEASE_NOTES.md'],
    ['RELEASE_HISTORY.md', 'docs/release/RELEASE_HISTORY.md'],
    ['START_HERE.html', 'docs/release/START_HERE.html'],
    ['USER_MANUAL.md', 'docs/user/USER_MANUAL.md'],
    ['CONFIGURATION.md', 'docs/release/CONFIGURATION.md']
  ]) {
    cpSync(join(rootDir, source), join(stagingRoot, target), { force: true })
  }

  refreshRecipientManual(rootDir, stagingRoot, version)

  if (report.priorVersions.length > 0) {
    for (const relative of versionedDocuments) {
      const path = join(stagingRoot, relative)
      if (!existsSync(path)) continue
      let text = readFileSync(path, 'utf8')
      for (const prior of report.priorVersions) text = text.split(prior).join(version)
      writeFileSync(path, text.replace(/codorq-\d+\.\d+\.\d+/g, `codorq-${version}`), 'utf8')
    }
  }
  // Normalize carried installation examples first; keep the source's supported upgrade baselines.
  refreshRecipientUpgradeGuidance(rootDir, stagingRoot)

  if (report.priorVersions.length > 0) {
    for (const relative of walkFiles(stagingRoot)) {
      if (candidateOwned.test(relative) || priorVersionHistory.has(relative) || !textFile.test(relative)) continue
      const text = readFileSync(join(stagingRoot, relative), 'utf8')
      const named = report.priorVersions.filter((prior) => text.includes(prior))
      if (named.length > 0) report.staleVersionMentions.push(`${relative} (${named.join(', ')})`)
    }
    report.staleVersionMentions.sort()
  }
  return report
}

const contentsHeader = `# Package contents

Built runtime: dist/. Built cockpit: web/dist/.

Every other file is listed below with its purpose.

| File | Purpose |
| --- | --- |
`

export function describeRecipientFile(relativePath) {
  if (relativePath === 'CONTENTS.md') return 'This package guide.'
  if (relativePath === '.nvmrc') return 'Supported Node.js version.'
  if (relativePath === 'LICENSE') return 'Software license.'
  if (relativePath === 'package.json' || relativePath === 'package-lock.json') return 'Production dependency installation metadata.'
  if (/^mcp\.example(?:\.remote)?\.json$/.test(relativePath)) return 'Example client connection settings; replace placeholders.'
  if (relativePath.startsWith('licenses/')) return 'Complete license and attribution for redistributed third-party software.'
  if (relativePath === 'templates/wezterm/codorq-window-title.lua') return 'Opt-in native WezTerm workspace window-title formatter.'
  if (relativePath === 'docs/user/WEZTERM_WINDOW_TITLES.md') return 'Read-only setup, existing-handler composition, activation and rollback guide.'
  if (relativePath.startsWith('scripts/hooks/')) return 'Agent lifecycle hook entry point.'
  if (relativePath.startsWith('scripts/lib/')) return 'Shared support used by installed lifecycle and terminal helpers.'
  if (relativePath.startsWith('scripts/')) return 'Runtime, terminal, backup, or optional semantic-memory support.'
  if (relativePath.startsWith('templates/skills/')) return 'Agent instructions installed by the launcher.'
  return 'Recipient installation, operation, or product information.'
}

/** Files the contents guide lists: everything staged except the built output it describes in prose. */
export function contentsGuideEntries(stagingRoot) {
  return walkFiles(stagingRoot)
    .filter((relative) => !relative.startsWith('dist/') && !relative.startsWith('web/dist/') && relative !== 'CONTENTS.md')
    .sort()
}

/** CONTENTS.md from the staged file list, so it cannot name a file the archive lacks or omit one it has. */
export function writeContentsGuide(stagingRoot) {
  const rows = [...contentsGuideEntries(stagingRoot), 'CONTENTS.md']
    .map((relative) => `| ${relative} | ${describeRecipientFile(relative)} |`)
  writeFileSync(join(stagingRoot, 'CONTENTS.md'), `${contentsHeader}${rows.join('\n')}\n`, 'utf8')
}

/** Full canonical manual adapted for an offline recipient installation. */
export function refreshRecipientManual(rootDir, stagingRoot, version) {
  // Preserve the full operator guide and adapt its links to the recipient archive.
  const manualPath = join(stagingRoot, 'USER_MANUAL.md')
  let manual = readFileSync(join(rootDir, 'docs/user/USER_MANUAL.md'), 'utf8')
    .replace(/^In a source checkout,.*Neither ships in the release archive\.\n/m, '')
    .replace(/^For the recommended way.*source checkout\.\n/m, '')
    .replace(/## Related Documents[\s\S]*?(?=### Copying an agent startup prompt)/, '## Related Documents\n\n- [Quick Start](QUICK_START.md) and [offline setup guide](docs/user/QUICK_START.html)\n- [Configuration](CONFIGURATION.md)\n- [Backup and Restore](BACKUP_AND_RESTORE.md)\n- [Release notes](RELEASE_NOTES.md)\n\n')
    .replace(/For pane commands and the complete crash sweep,[\s\S]*?also provide `docs\/user\/TOOLS_REFERENCE\.md` and `docs\/user\/CONFIGURATION\.md`\./, 'The lifecycle and recovery checklists below contain the required pane recovery steps. See [Configuration](CONFIGURATION.md) for optional settings.')
    .replace(/The canonical destination registry in `web\/src\/shared\/destinationRegistry\.ts` supplies the shell and local Settings\/Cockpit links, breadcrumbs and page manual targets\. /, '')
    .replaceAll('npm run dev --', 'node dist/index.js')
    .replaceAll('](WEZTERM_WINDOW_TITLES.md)', '](docs/user/WEZTERM_WINDOW_TITLES.md)')
    .replaceAll('](QUICK_START.html)', '](docs/user/QUICK_START.html)')
    .replace(/\]\(CONFIGURATION\.md#[^)]+\)/g, '](CONFIGURATION.md)')
    .replaceAll('](QUICK_START.md#6-pause-resume-and-automated-wakes)', '](#automatic-worker-and-lead-wakes)')
  const summary = readFileSync(join(rootDir, 'docs/release/USER_MANUAL.md'), 'utf8')
  manual += '\n## Context, Inbox And Conversation Details\n\n' + summary.slice(summary.indexOf('## Automatic Worker And Lead Wakes'))
    .replace('## Automatic Worker And Lead Wakes', '### Check-in Inbox And Context Retention')
    .replace('## Workspace Conversation And Attachments', '### Conversation Attachments And Capture Limits')
  manual = manual.replace(/^# Codorq User Manual/m, `# Codorq ${version} User Manual`)
    .replace('It focuses on using the app, not developing Codorq itself.', 'It focuses on using the app. This early-access guide describes the included functionality; visual UI and all installed agent-client paths are not fully verified. Read RELEASE_NOTES.md and the accompanying validation limits before use.')
  writeFileSync(manualPath, manual, 'utf8')
  const rendered = spawnSync(process.execPath, [join(rootDir, 'scripts/build-user-manual.mjs'), manualPath, join(stagingRoot, 'USER_MANUAL.html'), '--recipient'], { encoding: 'utf8' })
  if (rendered.status !== 0) throw new Error(`Recipient manual render failed: ${rendered.stderr || rendered.stdout}`)

}
