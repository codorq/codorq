// Families in ACTIVE_SKILL_FAMILIES receive the canonical contract as installed skill files
// (see skills-sync). Families outside that set -- opencode today, any future family tomorrow --
// have no skills directory to install into, so canonical guidance never reaches them at all
// (task 9fa66dfd, and the same gap recurred for the Safety section on task c5122465: a hardcoded
// single-section extractor fixes one heading and leaves every other canonical section unreachable
// by the identical mechanism). They are delivered through the MCP brief instead, which reaches a
// hand-run `opencode` in an ordinary terminal exactly as it reaches an adapter- or tmux-launched
// session.
//
// The clauses are EXTRACTED from templates/skills/codorq/SKILL.md rather than restated here, so
// the canonical file stays the single source: an edit to a covered section changes what these
// agents are told, with no second copy to keep in sync.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CANONICAL_SKILL_RELATIVE_PATH = join('templates', 'skills', 'codorq', 'SKILL.md')

// The named set of canonical sections delivered to non-skill families. Add a heading here, not a
// second extractor, when a future section needs the same delivery.
export const DELIVERED_CANONICAL_SECTIONS = ['## Reporting', '## Safety'] as const

/**
 * Parses the bullet clauses out of one canonical section (a `## Heading` and everything up to the
 * next `## ` heading). Continuation lines of a wrapped bullet are folded into that bullet, so a
 * clause is never split mid-sentence when the source wraps for line length.
 */
export function extractCanonicalSectionClauses(markdown: string, heading: string): string[] {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start === -1) return []

  const clauses: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break
    const bullet = /^-\s+(.*)$/.exec(line)
    if (bullet) {
      clauses.push(bullet[1].trim())
      continue
    }
    // A wrapped continuation line: indented, non-empty, and we already have a bullet open.
    if (clauses.length > 0 && /^\s+\S/.test(line)) {
      clauses[clauses.length - 1] = `${clauses[clauses.length - 1]} ${line.trim()}`
    }
  }
  return clauses.filter((clause) => clause.length > 0)
}

/** Extracts every clause from every section in DELIVERED_CANONICAL_SECTIONS, in that order. */
export function extractCanonicalReportingClauses(markdown: string): string[] {
  return DELIVERED_CANONICAL_SECTIONS.flatMap((heading) => extractCanonicalSectionClauses(markdown, heading))
}

// Resolved by walking up from this module rather than a fixed `../..`, because the same code runs
// from src/core (tsx), from a bundled dist/ (tsup flattens the directory depth), and from the
// packaged release -- a hardcoded depth is correct in at most one of those layouts.
function resolveCanonicalSkillPath(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(dir, CANONICAL_SKILL_RELATIVE_PATH)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

let cached: string[] | null = null

/**
 * Reads the canonical reporting clauses, memoized. Returns [] when the canonical file cannot be
 * located or read: a brief that is missing this guidance is degraded, but a brief that throws
 * would deny an agent its assigned work, which is the worse failure.
 */
export function readCanonicalReportingClauses(): string[] {
  if (cached) return cached
  const path = resolveCanonicalSkillPath()
  if (!path) {
    cached = []
    return cached
  }
  try {
    cached = extractCanonicalReportingClauses(readFileSync(path, 'utf8'))
  } catch {
    cached = []
  }
  return cached
}

/** Test seam: drops the memoized clauses so a fixture change is observable. */
export function resetCanonicalReportingClausesCache(): void {
  cached = null
}
