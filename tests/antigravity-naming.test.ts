import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_FAMILIES, EXECUTION_AGENT_FAMILIES, normalizeAgentFamily, normalizeExecutionAgentFamily } from '../src/shared-agent-families.js'

/**
 * Regression tests for Antigravity naming post-cutover.
 * Ensures 'gemini' is no longer a recognized agent family
 * and 'antigravity' is the canonical replacement.
 */

test('AGENT_FAMILIES includes antigravity and excludes gemini', () => {
  assert.ok(
    (AGENT_FAMILIES as readonly string[]).includes('antigravity'),
    'antigravity must be a recognized agent family'
  )
  assert.equal(
    (AGENT_FAMILIES as readonly string[]).includes('gemini'),
    false,
    'gemini must not be a recognized agent family after cutover'
  )
  assert.ok(
    (AGENT_FAMILIES as readonly string[]).includes('opencode'),
    'opencode must be a recognized optional agent family'
  )
})

test('EXECUTION_AGENT_FAMILIES includes antigravity and excludes gemini', () => {
  assert.ok(
    (EXECUTION_AGENT_FAMILIES as readonly string[]).includes('antigravity'),
    'antigravity must be an execution agent family'
  )
  assert.equal(
    (EXECUTION_AGENT_FAMILIES as readonly string[]).includes('gemini'),
    false,
    'gemini must not be an execution agent family after cutover'
  )
  assert.ok(
    (EXECUTION_AGENT_FAMILIES as readonly string[]).includes('opencode'),
    'opencode must be an optional execution agent family'
  )
})

test('normalizeAgentFamily accepts antigravity and rejects gemini', () => {
  assert.equal(normalizeAgentFamily('antigravity'), 'antigravity')
  assert.equal(normalizeAgentFamily('Antigravity'), 'antigravity', 'case-insensitive normalization')
  assert.equal(normalizeAgentFamily('OpenCode'), 'opencode', 'OpenCode family normalizes case-insensitively')
  assert.equal(normalizeAgentFamily('gemini'), null, 'gemini must not normalize to a valid family')
})

test('normalizeExecutionAgentFamily defaults gemini to codex', () => {
  assert.equal(normalizeExecutionAgentFamily('antigravity'), 'antigravity')
  assert.equal(normalizeExecutionAgentFamily('opencode'), 'opencode')
  // gemini is no longer valid, so it should fall back to the default (codex)
  assert.equal(normalizeExecutionAgentFamily('gemini'), 'codex', 'gemini must default to codex fallback')
})

test('active skill templates expose antigravity instead of codorq-gemini', () => {
  const skillsDir = join(process.cwd(), 'templates', 'skills')
  const skillDirs = new Set(
    readdirSync(skillsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  )

  assert.ok(skillDirs.has('codorq-antigravity'), 'codorq-antigravity skill template must exist')
  assert.equal(existsSync(join(skillsDir, 'codorq-antigravity', 'SKILL.md')), true)
  assert.equal(
    existsSync(join(skillsDir, 'codorq-gemini', 'SKILL.md')),
    false,
    'codorq-gemini must not expose an active SKILL.md template'
  )
})
