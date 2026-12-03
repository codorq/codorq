// Compares shipped skill templates (templates/skills/<name>/SKILL.md, the source of truth) against
// the installed copies a running agent session actually reads (~/.claude/skills, ~/.codex/skills,
// ~/.gemini/antigravity/skills, ...). The two directions mean different things and need different
// remedies: content only in the installed copy would be destroyed by a naive reinstall; content
// only in the shipped copy means a live session is following stale guidance.
//
// Drift in both directions at once has two causes that need OPPOSITE handling, and counting lines
// cannot tell them apart (task 5f294ea8). A reworded line contributes to both sides — its old form
// is installed-only, its new form shipped-only — even though nothing unique exists to lose. An
// independently added installed line looks identical in the counts, and syncing really would
// destroy it. So the classification asks a second question of the same pair: is every
// installed-only line superseded in place by a shipped line at the same position? If yes the pair
// is `reconcilable` and a sync is safe; any line not accounted for that way keeps it in
// `both_directions`. Wrong-safe is worse than over-cautious here, so doubt resolves the strict way.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export type SkillDriftDirection =
  | 'in_sync'
  | 'repo_ahead'
  | 'install_ahead'
  | 'reconcilable'
  | 'both_directions'
  | 'missing_install'

export interface SkillDriftLineDiff {
  onlyInShipped: string[]
  onlyInInstalled: string[]
}

export interface SkillDriftComparison {
  direction: SkillDriftDirection
  linesOnlyInShipped: number
  linesOnlyInInstalled: number
}

export interface SkillDriftEntry extends SkillDriftComparison {
  skill: string
  family: string
  installRoot: string
}

export interface SkillDriftReport {
  entries: SkillDriftEntry[]
}

/**
 * Line-set diff, not a positional diff: a reordered but otherwise identical file reports as
 * in_sync. That trade-off keeps the check dependency-free and cheap, and matches what this check
 * is for — surfacing missing/extra guidance, not exact formatting.
 */
export function diffLineSets(shipped: string, installed: string): SkillDriftLineDiff {
  const shippedLines = shipped.split('\n')
  const installedLines = installed.split('\n')
  const shippedSet = new Set(shippedLines)
  const installedSet = new Set(installedLines)
  const onlyInShipped = shippedLines.filter((line) => line.trim().length > 0 && !installedSet.has(line))
  const onlyInInstalled = installedLines.filter((line) => line.trim().length > 0 && !shippedSet.has(line))
  return { onlyInShipped, onlyInInstalled }
}

export type SkillDriftHunkKind = 'insert' | 'delete' | 'replace'

/**
 * One contiguous difference between the installed copy (the "before" side) and the shipped
 * template (the "after" side). `replace` is the shape the line-set diff could not express: the
 * installed lines it carries were rewritten in place by its shipped lines, so syncing loses
 * nothing. `delete` is an installed line with no shipped counterpart at that position — the case a
 * sync would genuinely destroy.
 */
export interface SkillDriftHunk {
  kind: SkillDriftHunkKind
  shippedLines: string[]
  installedLines: string[]
}

function contentLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim().length > 0)
}

/**
 * Line-level diff producing insert/delete/replace hunks, via a plain LCS table over the non-blank
 * lines. Deliberately hand-rolled: a skill file is a few hundred lines, so the quadratic table
 * costs nothing measurable, and the module's header records dependency-freedom as a constraint.
 *
 * Adjacent delete/insert runs are coalesced into one `replace` hunk, which is the whole point —
 * that pairing is what identifies a reworded line as superseded rather than lost.
 */
export function diffSkillHunks(shipped: string, installed: string): SkillDriftHunk[] {
  const before = contentLines(installed)
  const after = contentLines(shipped)

  // lcs[i][j] = length of the longest common subsequence of before[i..] and after[j..].
  const lcs: number[][] = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0))
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = before[i] === after[j]
        ? lcs[i + 1][j + 1] + 1
        : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }

  const raw: Array<{ kind: 'delete' | 'insert'; line: string }> = []
  const pending: SkillDriftHunk[] = []
  let i = 0
  let j = 0
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      flush(raw, pending)
      i += 1
      j += 1
      continue
    }
    // Prefer the move the LCS table says keeps more common lines ahead; ties delete first so a
    // rewrite reads as delete-then-insert and coalesces into a single replace hunk.
    if (j >= after.length || (i < before.length && lcs[i + 1][j] >= lcs[i][j + 1])) {
      raw.push({ kind: 'delete', line: before[i] })
      i += 1
    } else {
      raw.push({ kind: 'insert', line: after[j] })
      j += 1
    }
  }
  flush(raw, pending)
  return pending
}

function tokens(line: string): Set<string> {
  return new Set(line.trim().toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 0))
}

/**
 * Decides whether the installed line was superseded in place by the shipped line, and returns a
 * ranking score for pairing; 0 means "not superseded" and is the only value that matters
 * semantically.
 *
 * The rule is token containment: a line counts as superseded only when the shipped line retains
 * every word of the installed line. That is the one condition under which a sync provably loses no
 * content, because everything the installed copy said still appears in what replaces it.
 *
 * A ratio threshold was tried first and failed twice in the same way (findings 74126928 and
 * 70acba1c). A ratio makes a surplus clause cheaper as the line grows, so a long canonical bullet
 * plus " and never paste a local Cockpit URL" cleared 0.6 and was reported as having nothing unique
 * to lose — the exact prohibition-dropping shape this check exists to catch. Containment does not
 * shift with line length, needs no tunable, and on the live install set reclassifies nothing the
 * threshold version did: still one reconcilable pair.
 *
 * The cost is that a genuine reword which drops or replaces a word — not merely extends — reads as
 * an independent line and keeps the pair in both_directions. That is the conservative direction AC2
 * asks for: over-caution costs a manual reconcile, a wrong safe verdict costs content.
 *
 * The remaining score is only a tiebreaker: when several shipped lines all retain the installed
 * line's words, the pairing takes the closest one by word overlap.
 */
function supersedesInPlace(installedLine: string, shippedLine: string): number {
  const left = installedLine.trim()
  const right = shippedLine.trim()
  if (left.length === 0 || right.length === 0) return 0

  const leftTokens = tokens(left)
  const rightTokens = tokens(right)
  if (leftTokens.size === 0 || rightTokens.size === 0) return 0
  for (const token of leftTokens) if (!rightTokens.has(token)) return 0
  return leftTokens.size / rightTokens.size
}

/**
 * Turns one run of adjacent delete/insert ops into hunks, pairing a deleted line with an inserted
 * one only when the two are recognisably the same line rewritten.
 *
 * Adjacency alone is not enough and assuming it was is a wrong-SAFE error: an independent installed
 * line that merely happens to sit next to unrelated new shipped content would coalesce into a
 * `replace` and be reported as superseded, which is exactly the silent content loss this check
 * exists to prevent. So each deleted line takes the closest unpaired insert that supersedes it, and
 * anything left unpaired stays a bare delete or insert.
 */
function flush(raw: Array<{ kind: 'delete' | 'insert'; line: string }>, out: SkillDriftHunk[]): void {
  if (raw.length === 0) return
  const deleted = raw.filter((op) => op.kind === 'delete').map((op) => op.line)
  const inserted = raw.filter((op) => op.kind === 'insert').map((op) => op.line)
  raw.length = 0

  const pairedShipped: string[] = []
  const pairedInstalled: string[] = []
  const availableInserts = [...inserted]
  const strayDeletes: string[] = []

  for (const installedLine of deleted) {
    let bestIndex = -1
    let bestScore = 0
    for (let index = 0; index < availableInserts.length; index += 1) {
      const score = supersedesInPlace(installedLine, availableInserts[index])
      if (score > bestScore) {
        bestScore = score
        bestIndex = index
      }
    }
    if (bestIndex === -1) {
      strayDeletes.push(installedLine)
      continue
    }
    pairedInstalled.push(installedLine)
    pairedShipped.push(availableInserts[bestIndex])
    availableInserts.splice(bestIndex, 1)
  }

  if (pairedInstalled.length > 0) {
    out.push({ kind: 'replace', shippedLines: pairedShipped, installedLines: pairedInstalled })
  }
  if (strayDeletes.length > 0) {
    out.push({ kind: 'delete', shippedLines: [], installedLines: strayDeletes })
  }
  if (availableInserts.length > 0) {
    out.push({ kind: 'insert', shippedLines: availableInserts, installedLines: [] })
  }
}

/**
 * The both-directions refinement. `linesOnlyInInstalled` stays the set-based figure the rest of the
 * check reports, so a pure reorder still reads as in_sync; the hunks answer only whether each of
 * those lines was superseded in place.
 *
 * Conservative by construction: an installed-only line counts as superseded only if it appears in a
 * `replace` hunk. A line the diff placed in a bare `delete` hunk — an independent addition — keeps
 * the pair in both_directions no matter how many other lines were merely reworded.
 */
export function classifySkillDriftWithHunks(
  onlyInShipped: readonly string[],
  onlyInInstalled: readonly string[],
  hunks: readonly SkillDriftHunk[]
): SkillDriftDirection {
  const coarse = classifySkillDrift(onlyInShipped.length, onlyInInstalled.length)
  if (coarse !== 'both_directions') return coarse

  const supersededInPlace = new Set<string>()
  for (const hunk of hunks) {
    if (hunk.kind !== 'replace') continue
    for (const line of hunk.installedLines) supersededInPlace.add(line)
  }
  return onlyInInstalled.every((line) => supersededInPlace.has(line)) ? 'reconcilable' : 'both_directions'
}

/**
 * Coarse count-only classification. Kept because callers hold counts rather than content, but it
 * cannot distinguish a reworded line from an independent one — use classifySkillDriftWithHunks
 * when the file content is available.
 */
export function classifySkillDrift(linesOnlyInShipped: number, linesOnlyInInstalled: number): SkillDriftDirection {
  if (linesOnlyInShipped === 0 && linesOnlyInInstalled === 0) return 'in_sync'
  if (linesOnlyInShipped > 0 && linesOnlyInInstalled === 0) return 'repo_ahead'
  if (linesOnlyInShipped === 0 && linesOnlyInInstalled > 0) return 'install_ahead'
  return 'both_directions'
}

export function compareSkillContent(shippedContent: string, installedContent: string | null): SkillDriftComparison {
  if (installedContent === null) {
    return { direction: 'missing_install', linesOnlyInShipped: 0, linesOnlyInInstalled: 0 }
  }
  if (shippedContent === installedContent) {
    return { direction: 'in_sync', linesOnlyInShipped: 0, linesOnlyInInstalled: 0 }
  }
  const { onlyInShipped, onlyInInstalled } = diffLineSets(shippedContent, installedContent)
  const hunks = onlyInShipped.length > 0 && onlyInInstalled.length > 0
    ? diffSkillHunks(shippedContent, installedContent)
    : []
  return {
    direction: classifySkillDriftWithHunks(onlyInShipped, onlyInInstalled, hunks),
    linesOnlyInShipped: onlyInShipped.length,
    linesOnlyInInstalled: onlyInInstalled.length
  }
}

function readSkillFile(root: string, skill: string): string | null {
  const path = join(root, skill, 'SKILL.md')
  if (!existsSync(path)) return null
  return readFileSync(path, 'utf8')
}

/**
 * Scans every shipped skill against every named install root. A skill named `codorq-<otherFamily>`
 * for a family other than the one being checked is skipped — that is normal family scoping, not
 * drift (codorq-claude is never meant to reach a Codex root). Anything else that is missing from
 * an existing install root is reported as `missing_install` rather than silently skipped: the
 * canonical `codorq` skill missing from every root is the single most important thing this check
 * can surface, and hiding it as "not applicable" would defeat the point.
 */
export function scanSkillDrift(shippedRoot: string, installRoots: Record<string, string>): SkillDriftReport {
  const entries: SkillDriftEntry[] = []
  const families = Object.keys(installRoots)
  const skills = readdirSync(shippedRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(shippedRoot, name, 'SKILL.md')))
    .sort()

  const isScopedToOtherFamily = (skill: string, family: string): boolean =>
    families.some((other) => other !== family && skill === `codorq-${other}`)

  for (const skill of skills) {
    const shippedContent = readFileSync(join(shippedRoot, skill, 'SKILL.md'), 'utf8')
    for (const [family, installRoot] of Object.entries(installRoots)) {
      if (!existsSync(installRoot)) continue
      if (isScopedToOtherFamily(skill, family)) continue
      const installedContent = readSkillFile(installRoot, skill)
      const comparison = compareSkillContent(shippedContent, installedContent)
      entries.push({ skill, family, installRoot, ...comparison })
    }
  }

  return { entries }
}

export function formatSkillDriftReport(report: SkillDriftReport): string {
  const drifted = report.entries.filter((entry) => entry.direction !== 'in_sync')
  if (drifted.length === 0) {
    return `Skill drift check: ${report.entries.length} shipped/installed pair(s) checked, all in sync.`
  }

  const lines: string[] = [
    `Skill drift check: ${drifted.length} of ${report.entries.length} pair(s) drifted.`,
    ''
  ]
  for (const entry of drifted) {
    switch (entry.direction) {
      case 'missing_install':
        lines.push(`- [${entry.family}] ${entry.skill}: NOT INSTALLED at ${entry.installRoot} — shipped guidance never reaches this family.`)
        break
      case 'repo_ahead':
        lines.push(`- [${entry.family}] ${entry.skill}: REPO AHEAD — installed copy is missing ${entry.linesOnlyInShipped} shipped line(s). Agents are running stale guidance; reinstall this skill.`)
        break
      case 'install_ahead':
        lines.push(`- [${entry.family}] ${entry.skill}: INSTALL AHEAD — installed copy has ${entry.linesOnlyInInstalled} line(s) not in the shipped template. A reinstall would destroy them; back-port first.`)
        break
      case 'reconcilable':
        lines.push(`- [${entry.family}] ${entry.skill}: RECONCILABLE — ${entry.linesOnlyInInstalled} installed-only line(s), every one superseded in place by one of ${entry.linesOnlyInShipped} shipped line(s). Nothing unique to lose: sync this family (skills-sync --agents ${entry.family}).`)
        break
      case 'both_directions':
        lines.push(`- [${entry.family}] ${entry.skill}: BOTH DIRECTIONS — ${entry.linesOnlyInShipped} shipped-only line(s), ${entry.linesOnlyInInstalled} installed-only line(s), at least one of which is independent content a sync would destroy. Reconcile per hunk before reinstalling.`)
        break
    }
  }
  return lines.join('\n')
}
