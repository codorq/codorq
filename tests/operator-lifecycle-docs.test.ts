import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allowedEntries, readPrivateIdentifierPatterns, sourceOnlyLinks } from '../scripts/lib/release-manifest.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (relativePath: string) => readFileSync(join(repoRoot, relativePath), 'utf8')

function assertRelativeMarkdownLinksResolve(relativePath: string): void {
  const content = read(relativePath)
  for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const href = match[1]
    if (/^(?:https?:|mailto:|#)/.test(href)) continue
    const target = href.split('#')[0]
    assert.ok(
      existsSync(join(repoRoot, dirname(relativePath), target)),
      `${relativePath} has a dangling relative link: ${href}`
    )
  }
}

test('operator lifecycle table covers every release lifecycle trigger and required control', () => {
  const manual = read('docs/user/USER_MANUAL.md')
  const section = manual.split('## Operator Lifecycle And Recovery')[1]?.split('\n## ')[0] || ''
  const rows = section.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))

  assert.ok(section.length > 0, 'canonical lifecycle section must exist')
  assert.match(section, /\| Trigger \| Operator action \| Agent action \| Verify in the Cockpit \| Required control \|/)
  assert.ok(rows.length >= 18, `expected header plus at least 17 lifecycle rows, got ${rows.length}`)

  for (const required of [
    'Model or effort',
    'Roles change',
    'Paths change',
    'new pane',
    'moved, swapped, or reindexed',
    'resumes or restarts',
    'rotated or replaced',
    'duplicate_identity',
    'Machine crash',
    'Provider quota, spend limit',
    'operator is typing',
    'Context is near compact',
    'paused, draining, or resumed',
    'Runtime config or code changes',
    'end hook fails',
    'Backup, upgrade, migration, or restore',
    'protected action needs approval'
  ]) {
    assert.match(section, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), required)
  }

  assert.match(section, /Changing only the provider UI is not enough/)
  // `--model` is read only by the auto-register and stale-reclaim branches of the `c` command
  // (src/index.ts): an already-live identity goes straight to workspaceMyWork, so recommending the
  // flag as a synchronization step left the old model recorded (finding 97aa7120). The row must name
  // agent_update and state the flag's actual limit, and this file must not pin the wrong advice.
  assert.match(section, /Call `agent_update` with `model`/)
  assert.match(section, /supplies a model only while auto-registering or reclaiming a stale identity/)
  assert.doesNotMatch(section, /run `c --model/)
  assert.match(section, /agent_update.*effortLevel/)
  assert.match(section, /stable pane id/)
  assert.match(section, /priorAgentId.*sessionId.*primaryPaneId/)
  assert.match(section, /Pane ids recorded before the restart are stale evidence/)
  assert.match(section, /Free-form “ok”.*is not authorization/)
  assert.doesNotMatch(section, /\/Users\//i)
  for (const pattern of readPrivateIdentifierPatterns()) assert.doesNotMatch(section, pattern)
})

test('Quick Start and Getting Started link to the single canonical lifecycle table', () => {
  const manualPath = join(repoRoot, 'docs/user/USER_MANUAL.md')
  const markdown = read('docs/user/QUICK_START.md')
  const html = read('docs/user/QUICK_START.html')
  const gettingStarted = read('docs/user/GETTING_STARTED.md')
  const target = 'USER_MANUAL.md#operator-lifecycle-and-recovery'

  assert.ok(existsSync(manualPath))
  assert.match(markdown, new RegExp(`\\(${target}\\)`))
  assert.match(html, new RegExp(`href="${target}"`))
  assert.match(gettingStarted, new RegExp(`\\(${target}\\)`))
  // The manual now ships in the archive, so neither artifact may still call it source-checkout-only.
  assert.match(markdown, /ships with the release archive/)
  assert.match(html, /ships with the release archive/)
  assert.doesNotMatch(markdown, /source-checkout-only companion documentation/)
  assert.doesNotMatch(html, /source-checkout-only companion documentation/)

  for (const relativePath of [
    'docs/user/USER_MANUAL.md',
    'docs/user/GETTING_STARTED.md',
    'docs/user/QUICK_START.md'
  ]) {
    assertRelativeMarkdownLinksResolve(relativePath)
  }
})

test('lifecycle claims remain anchored in shipped controls and family contracts', () => {
  const configuration = read('docs/user/CONFIGURATION.md')
  const tools = read('docs/user/TOOLS_REFERENCE.md')
  const tmux = read('docs/user/TMUX_OPERATOR_CHEATSHEET.md')
  const canonicalSkill = read('templates/skills/codorq/SKILL.md')
  const mcpSkill = read('templates/skills/codorq-mcp/SKILL.md')
  const familySkills = [
    read('templates/skills/codorq-codex/SKILL.md'),
    read('templates/skills/codorq-claude/SKILL.md'),
    read('templates/skills/codorq-antigravity/SKILL.md')
  ]

  assert.match(tools, /agent_update[\s\S]*effortLevel/)
  assert.match(tools, /workspace_set_status[\s\S]*draining/)
  assert.match(tools, /approval_create[\s\S]*free-form chat approval is not/i)
  assert.match(configuration, /quota-blocked agents/)
  assert.match(configuration, /user_input_present/)
  assert.match(tmux, /Pane id.*stable pane handle/)
  assert.match(tmux, /replacement should create a \*\*new Codorq agent identity\*\*/)
  assert.match(canonicalSkill, /capture_checkpoint.*memory_post_status.*FIRST, THEN/s)
  assert.match(mcpSkill, /priorAgentId.*sessionId.*compare the returned `agentId`/s)
  for (const skill of familySkills) {
    assert.match(skill, /agent_update.*model changes mid-session/)
  }
})

// The repository link check above passes for a document the archive does not contain, which is how
// the canonical lifecycle runbook came to be labelled source-checkout-only in the ZIP-facing Quick
// Start (finding af115c44). This test asks the packaging allowlist instead: a document that ships
// must not point at one that does not.
test('every link in a shipped document resolves inside the release archive', () => {
  const shipped = new Set<string>(allowedEntries)

  assert.ok(shipped.has('docs/user/USER_MANUAL.md'), 'the canonical lifecycle runbook must ship')
  assert.ok(shipped.has('docs/user/TMUX_OPERATOR_CHEATSHEET.md'))
  assert.ok(shipped.has('docs/user/BACKUP_AND_RESTORE.md'))

  // Scoped to the shipped docs/ set. README.md also ships and carries pre-existing links into
  // source-only documentation; that is a separate decision and not this task's to make.
  const shippedDocs = ['QUICK_START.md', 'QUICK_START.html', 'USER_MANUAL.md', 'TMUX_OPERATOR_CHEATSHEET.md', 'BACKUP_AND_RESTORE.md', 'MEMORY_STATUS.md'].map((name) => `docs/user/${name}`)
  assert.ok(shippedDocs.length >= 5)

  for (const docPath of shippedDocs) {
    const content = read(docPath)
    const hrefs = [
      ...[...content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1]),
      ...[...content.matchAll(/href="([^"]+)"/g)].map((match) => match[1])
    ]
    for (const href of hrefs) {
      if (/^(?:https?:|mailto:|#)/.test(href)) continue
      const target = href.split('#')[0]
      if (!target) continue
      const resolved = join(dirname(docPath), target).replace(/\\/g, '/')
      const declaredSourceOnly = (sourceOnlyLinks as Array<{ file: string; targets: string[] }>).some((entry) => entry.file === docPath && entry.targets.includes(target))
      assert.ok(
        shipped.has(resolved) || declaredSourceOnly,
        `${docPath} links ${href}, which the release archive does not contain`
      )
    }
  }
})
