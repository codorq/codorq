import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  classifySkillDrift,
  classifySkillDriftWithHunks,
  compareSkillContent,
  diffLineSets,
  diffSkillHunks,
  scanSkillDrift,
  formatSkillDriftReport
} from '../src/core/skill-drift-check.js'

function writeSkill(root: string, skill: string, content: string): void {
  const dir = join(root, skill)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), content, 'utf8')
}

test('classifySkillDrift distinguishes both directions', () => {
  assert.equal(classifySkillDrift(0, 0), 'in_sync')
  assert.equal(classifySkillDrift(3, 0), 'repo_ahead')
  assert.equal(classifySkillDrift(0, 3), 'install_ahead')
  assert.equal(classifySkillDrift(2, 1), 'both_directions')
})

test('diffLineSets ignores blank lines and reports only the differing content', () => {
  const shipped = 'a\nb\n\nc\n'
  const installed = 'a\n\nc\nd\n'
  const { onlyInShipped, onlyInInstalled } = diffLineSets(shipped, installed)
  assert.deepEqual(onlyInShipped, ['b'])
  assert.deepEqual(onlyInInstalled, ['d'])
})

test('compareSkillContent reports missing_install when the installed file is absent', () => {
  const result = compareSkillContent('shipped content', null)
  assert.equal(result.direction, 'missing_install')
})

test('compareSkillContent reports in_sync for byte-identical content without diffing', () => {
  const result = compareSkillContent('same\ncontent\n', 'same\ncontent\n')
  assert.equal(result.direction, 'in_sync')
  assert.equal(result.linesOnlyInShipped, 0)
  assert.equal(result.linesOnlyInInstalled, 0)
})

test('scanSkillDrift reports repo_ahead when the shipped copy gained a line the install lacks', () => {
  const shippedRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-shipped-'))
  const installRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-install-'))
  try {
    writeSkill(shippedRoot, 'codorq-worker', 'line one\nline two\nline three (new)\n')
    writeSkill(installRoot, 'codorq-worker', 'line one\nline two\n')

    const report = scanSkillDrift(shippedRoot, { claude: installRoot })
    const entry = report.entries.find((e) => e.skill === 'codorq-worker')
    assert.ok(entry, 'expected a codorq-worker entry')
    assert.equal(entry!.direction, 'repo_ahead')
    assert.equal(entry!.linesOnlyInShipped, 1)
    assert.equal(entry!.linesOnlyInInstalled, 0)

    const formatted = formatSkillDriftReport(report)
    assert.match(formatted, /REPO AHEAD/)
    assert.match(formatted, /codorq-worker/)
  } finally {
    rmSync(shippedRoot, { recursive: true, force: true })
    rmSync(installRoot, { recursive: true, force: true })
  }
})

test('scanSkillDrift reports install_ahead when the installed copy has unshipped content', () => {
  const shippedRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-shipped-'))
  const installRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-install-'))
  try {
    writeSkill(shippedRoot, 'codorq-lead', 'line one\nline two\n')
    writeSkill(installRoot, 'codorq-lead', 'line one\nline two\nline three (install-only)\n')

    const report = scanSkillDrift(shippedRoot, { claude: installRoot })
    const entry = report.entries.find((e) => e.skill === 'codorq-lead')
    assert.ok(entry)
    assert.equal(entry!.direction, 'install_ahead')
    assert.equal(entry!.linesOnlyInInstalled, 1)

    const formatted = formatSkillDriftReport(report)
    assert.match(formatted, /INSTALL AHEAD/)
  } finally {
    rmSync(shippedRoot, { recursive: true, force: true })
    rmSync(installRoot, { recursive: true, force: true })
  }
})

test('scanSkillDrift reports missing_install for a shipped skill absent from an existing install root', () => {
  const shippedRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-shipped-'))
  const installRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-install-'))
  try {
    writeSkill(shippedRoot, 'codorq', 'canonical contract\n')

    const report = scanSkillDrift(shippedRoot, { claude: installRoot })
    const entry = report.entries.find((e) => e.skill === 'codorq')
    assert.ok(entry)
    assert.equal(entry!.direction, 'missing_install')

    const formatted = formatSkillDriftReport(report)
    assert.match(formatted, /NOT INSTALLED/)
  } finally {
    rmSync(shippedRoot, { recursive: true, force: true })
    rmSync(installRoot, { recursive: true, force: true })
  }
})

test('scanSkillDrift skips a skill scoped to a different family instead of reporting it missing', () => {
  const shippedRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-shipped-'))
  const codexRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-codex-'))
  try {
    writeSkill(shippedRoot, 'codorq-claude', 'claude-only guidance\n')

    const report = scanSkillDrift(shippedRoot, { claude: mkdtempSync(join(tmpdir(), 'codorq-drift-claude-')), codex: codexRoot })
    const codexEntry = report.entries.find((e) => e.skill === 'codorq-claude' && e.family === 'codex')
    assert.equal(codexEntry, undefined, 'codorq-claude must not be reported as missing under the codex family')
  } finally {
    rmSync(shippedRoot, { recursive: true, force: true })
    rmSync(codexRoot, { recursive: true, force: true })
  }
})

test('formatSkillDriftReport reports a clean summary when every pair is in sync', () => {
  const shippedRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-shipped-'))
  const installRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-install-'))
  try {
    writeSkill(shippedRoot, 'codorq-qa', 'identical content\n')
    writeSkill(installRoot, 'codorq-qa', 'identical content\n')

    const report = scanSkillDrift(shippedRoot, { claude: installRoot })
    const formatted = formatSkillDriftReport(report)
    assert.match(formatted, /all in sync/)
  } finally {
    rmSync(shippedRoot, { recursive: true, force: true })
    rmSync(installRoot, { recursive: true, force: true })
  }
})

// Task 5f294ea8: the line-SET diff counted a reworded line on both sides at once, so a pair with
// nothing unique to lose reported BOTH DIRECTIONS -- the same verdict as a pair whose installed
// copy holds independent content a sync would destroy. The real miss it caused: an installed
// Antigravity skill whose single installed-only line was the superseded form of a line the shipped
// template had extended, left unreconciled because the verdict said "do not touch".

const SUPERSEDED = '`<summary title> > <task title> (<taskId>)` when a summary parent exists. Never a bare id.'
const EXTENDED = '`<summary title> > <task title> (<taskId>)` when a summary parent exists. Never a bare id, and never a Cockpit URL.'

test('a pure reword is reconcilable: the installed line was superseded in place, so a sync destroys nothing', () => {
  const installed = `## Reporting\n${SUPERSEDED}\nAlways lead with the title.\n`
  const shipped = `## Reporting\n${EXTENDED}\nAlways lead with the title.\n`

  const result = compareSkillContent(shipped, installed)
  assert.equal(result.direction, 'reconcilable')
  assert.equal(result.linesOnlyInShipped, 1)
  assert.equal(result.linesOnlyInInstalled, 1)

  const hunks = diffSkillHunks(shipped, installed)
  assert.deepEqual(hunks.map((hunk) => hunk.kind), ['replace'])
  assert.deepEqual(hunks[0].installedLines, [SUPERSEDED])
  assert.deepEqual(hunks[0].shippedLines, [EXTENDED])
})

test('independent installed-only content stays both_directions: a sync would destroy it', () => {
  const installed = '## Reporting\nAlways lead with the title.\nLocal house rule nobody upstreamed.\n'
  const shipped = '## Reporting\nAlways lead with the title.\nNew shipped clause.\nSecond new shipped clause.\n'

  const result = compareSkillContent(shipped, installed)
  assert.equal(result.direction, 'both_directions')

  const hunks = diffSkillHunks(shipped, installed)
  assert.ok(hunks.some((hunk) => hunk.kind === 'delete' && hunk.installedLines.includes('Local house rule nobody upstreamed.')),
    'the unique installed line must land in a delete hunk, not a replace hunk')
})

test('a reword mixed with one independent installed line stays both_directions -- the conservative fallback', () => {
  const installed = `## Reporting\n${SUPERSEDED}\nLocal house rule nobody upstreamed.\nAlways lead with the title.\n`
  const shipped = `## Reporting\n${EXTENDED}\nAlways lead with the title.\n`

  const result = compareSkillContent(shipped, installed)
  assert.equal(result.direction, 'both_directions', 'one unaccounted installed line must outweigh any number of clean rewords')
  assert.equal(result.linesOnlyInInstalled, 2)
})

test('classifySkillDriftWithHunks refuses reconcilable when a single installed-only line is unaccounted for', () => {
  const reconcilable = classifySkillDriftWithHunks(['new'], ['old'], [
    { kind: 'replace', shippedLines: ['new'], installedLines: ['old'] }
  ])
  assert.equal(reconcilable, 'reconcilable')

  const withStray = classifySkillDriftWithHunks(['new'], ['old', 'stray'], [
    { kind: 'replace', shippedLines: ['new'], installedLines: ['old'] },
    { kind: 'delete', shippedLines: [], installedLines: ['stray'] }
  ])
  assert.equal(withStray, 'both_directions')

  const noHunksAtAll = classifySkillDriftWithHunks(['new'], ['old'], [])
  assert.equal(noHunksAtAll, 'both_directions', 'absent hunk evidence must not be read as safety')
})

test('the refinement only ever narrows both_directions -- single-sided and clean verdicts are untouched', () => {
  assert.equal(classifySkillDriftWithHunks([], [], []), 'in_sync')
  assert.equal(classifySkillDriftWithHunks(['a'], [], []), 'repo_ahead')
  assert.equal(classifySkillDriftWithHunks([], ['a'], []), 'install_ahead')
})

test('a pure reorder still reads as in_sync, so the hunk diff did not make the check positional', () => {
  const result = compareSkillContent('alpha\nbeta\n', 'beta\nalpha\n')
  assert.equal(result.direction, 'in_sync')
})

test('formatSkillDriftReport names the safe remedy for a reconcilable pair and the risk for both_directions', () => {
  const shippedRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-shipped-'))
  const installRoot = mkdtempSync(join(tmpdir(), 'codorq-drift-install-'))
  try {
    writeSkill(shippedRoot, 'codorq', `## Reporting\n${EXTENDED}\n`)
    writeSkill(installRoot, 'codorq', `## Reporting\n${SUPERSEDED}\n`)
    writeSkill(shippedRoot, 'codorq-pr-review', 'shipped clause\nshared line\n')
    writeSkill(installRoot, 'codorq-pr-review', 'shared line\nan older independent section\n')

    const formatted = formatSkillDriftReport(scanSkillDrift(shippedRoot, { claude: installRoot }))
    assert.match(formatted, /RECONCILABLE/)
    assert.match(formatted, /Nothing unique to lose/)
    assert.match(formatted, /skills-sync --agents claude/)
    assert.match(formatted, /BOTH DIRECTIONS/)
    assert.match(formatted, /a sync would destroy/)
  } finally {
    rmSync(shippedRoot, { recursive: true, force: true })
    rmSync(installRoot, { recursive: true, force: true })
  }
})

// Finding 74126928: containment was accepted in BOTH directions, so an installed line that is a
// strict superstring of its shipped counterpart scored a full match, paired into a replace hunk,
// and the pair reported `reconcilable` -- whose report text says "Nothing unique to lose" while a
// sync would in fact drop the surplus clause. AC3's three shapes did not include this one, which is
// why the suite passed while the defect was live.
const SHIPPED_SHORTER = '- Route findings to the lead'
const INSTALLED_RICHER = '- Route findings to the lead, and never to the operator directly'

test('an installed line richer than its shipped counterpart is NOT reconcilable -- a sync would drop the surplus clause', () => {
  const installed = `## Escalation\n${INSTALLED_RICHER}\nkeep this line stable\n`
  const shipped = `## Escalation\n${SHIPPED_SHORTER}\nkeep this line stable\n`

  const result = compareSkillContent(shipped, installed)
  assert.equal(result.direction, 'both_directions')

  const hunks = diffSkillHunks(shipped, installed)
  assert.ok(
    hunks.some((hunk) => hunk.kind === 'delete' && hunk.installedLines.includes(INSTALLED_RICHER)),
    'the richer installed line must stay in a delete hunk: containment in the lossy direction is not supersession'
  )
})

test('containment stays a full match in the safe direction: the shipped line carrying the installed line verbatim', () => {
  const installed = `## Escalation\n${SHIPPED_SHORTER}\n`
  const shipped = `## Escalation\n${INSTALLED_RICHER}\n`

  assert.equal(compareSkillContent(shipped, installed).direction, 'reconcilable')
})

// Punctuation splits the two lines apart, and the installed side is the richer one, so this pair
// must fall on the cautious side. It was a thin 4/7 = 0.571 miss under the old ratio; under token
// containment the surplus words decide it outright.
test('a punctuation-broken near-miss stays both_directions rather than sliding into reconcilable', () => {
  const installed = '## Reporting\n- Never a bare id, and never a Cockpit URL.\n'
  const shipped = '## Reporting\n- Never a bare id.\n'

  assert.equal(compareSkillContent(shipped, installed).direction, 'both_directions')
})

// Finding 70acba1c: one-directional containment plus a 0.6 Jaccard still let a substantive surplus
// clause through, because a ratio gets cheaper as the line grows. These three reproductions all
// read `reconcilable` under the threshold; the rule is now token containment, and a surplus clause
// costs the same whatever the line length.

test('a long shared prefix does not buy a surplus clause a reconcilable verdict', () => {
  const base = '- Route every scope question, tradeoff, ambiguous acceptance criterion and mid-task obstacle to the workspace lead channel'
  const installed = `## Escalation\n${base} and never to the operator directly\n`
  const shipped = `## Escalation\n${base}\n`

  assert.equal(compareSkillContent(shipped, installed).direction, 'both_directions')
})

test('the Cockpit-URL prohibition -- the shape this task exists to prevent -- is never reported as safe to sync', () => {
  const base = '- Summarize outcomes and do not echo raw tool payloads because the terminal may already show them'
  const installed = `## Reporting\n${base}, and never paste a local Cockpit URL\n`
  const shipped = `## Reporting\n${base}\n`

  const result = compareSkillContent(shipped, installed)
  assert.equal(result.direction, 'both_directions')

  const hunks = diffSkillHunks(shipped, installed)
  assert.ok(
    hunks.some((hunk) => hunk.kind === 'delete' && hunk.installedLines.some((line) => line.includes('Cockpit URL'))),
    'the prohibition must stay in a delete hunk so the report names it as content at risk'
  )
})

test('a single surplus word on a short line stays both_directions -- 7/8 overlap is not supersession', () => {
  const installed = '## Escalation\n- Always route findings to the lead promptly today\n'
  const shipped = '## Escalation\n- Always route findings to the lead promptly\n'

  assert.equal(compareSkillContent(shipped, installed).direction, 'both_directions')
})

// The stated cost of token containment, pinned so it is a decision rather than a surprise: a reword
// that REPLACES a word reads as independent content and keeps the pair in both_directions. Over-
// caution costs a manual reconcile; the wrong safe verdict costs the word.
test('a reword that drops a word is not treated as superseded, which is the conservative direction AC2 asks for', () => {
  const installed = '## Reporting\n- Report the outcome promptly to the lead\n'
  const shipped = '## Reporting\n- Report the outcome immediately to the lead\n'

  assert.equal(compareSkillContent(shipped, installed).direction, 'both_directions')
})
