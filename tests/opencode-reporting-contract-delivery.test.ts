import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { extractCanonicalReportingClauses } from '../src/core/canonical-reporting-contract.js'
import { ACTIVE_SKILL_FAMILIES } from '../src/shared-skill-families.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

const CANONICAL_SKILL = join(process.cwd(), 'templates', 'skills', 'codorq', 'SKILL.md')

async function setup(suffix: string, family: 'opencode' | 'claude') {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled
  })
  const workspaceId = `ws-reporting-${suffix}`
  const listId = `work::workspace-${workspaceId}`
  service.upsertWorkspace({ id: workspaceId, title: 'Reporting Contract Delivery', paths: [`/tmp/${workspaceId}`] })
  const agent = await service.registerAgentInstance({ workspaceId, family, roles: ['dev'] })
  return { db, service, workspaceId, listId, agent }
}

test('extractCanonicalReportingClauses reads the bullets and folds wrapped continuation lines', () => {
  const clauses = extractCanonicalReportingClauses([
    '## Something Else',
    '- not a reporting clause',
    '',
    '## Reporting',
    '',
    '- First clause.',
    '- Second clause that wraps',
    '  onto a continuation line.',
    '',
    '## Verified Claims',
    '- also not a reporting clause'
  ].join('\n'))

  assert.deepEqual(clauses, [
    'First clause.',
    'Second clause that wraps onto a continuation line.'
  ])
})

test('extractCanonicalReportingClauses returns nothing when the section is absent, rather than throwing', () => {
  assert.deepEqual(extractCanonicalReportingClauses('# Title\n\nno reporting section here\n'), [])
})

// AC3. This is the assertion that fails if the delivered contract drops a canonical clause: the
// expected set is parsed from the canonical file independently of the production extractor AND
// independently of DELIVERED_CANONICAL_SECTIONS (a fixed list here, not imported), so shrinking
// the production constant cannot make this test vacuous along with it -- a regression in either
// the extraction, the delivered-sections list, or the delivery wiring is caught rather than
// cancelling out. Covers Reporting and Safety (task c5122465: the Safety section had the identical
// gap the Reporting section did, because the original extractor only knew one heading).
test('an OpenCode agent brief delivers every clause of every delivered canonical section', async () => {
  const { db, service, workspaceId, agent } = await setup('opencode', 'opencode')
  try {
    const canonical = readFileSync(CANONICAL_SKILL, 'utf8')
    const expected: string[] = []
    for (const heading of ['## Reporting', '## Safety']) {
      const section = new RegExp(`\\n${heading}\\n([\\s\\S]*?)\\n## `).exec(canonical)
      assert.ok(section, `the canonical SKILL.md must still have a ${heading} section`)
      expected.push(
        ...section[1]
          .split('\n')
          .filter((line) => line.startsWith('- '))
          .map((line) => line.slice(2).trim())
      )
    }
    assert.ok(expected.length >= 4, `expected several canonical clauses, got ${expected.length}`)

    const brief = await service.agentBrief(workspaceId, agent.id)
    assert.ok(brief, 'the opencode agent must get a brief')
    assert.match(brief!.text, /Canonical contract:/)
    for (const clause of expected) {
      // Compare on the first sentence-ish fragment so a wrapped clause still matches the
      // single-line form the brief joins it into.
      const probe = clause.split(/[.;]/)[0].trim()
      assert.ok(
        brief!.text.includes(probe),
        `the OpenCode brief omits canonical clause: "${probe}"`
      )
    }
  } finally {
    await db.close()
  }
})

test('a family that installs skill files does not get the contract repeated in its brief', async () => {
  const { db, service, workspaceId, agent } = await setup('claude', 'claude')
  try {
    assert.ok((ACTIVE_SKILL_FAMILIES as readonly string[]).includes('claude'))
    const brief = await service.agentBrief(workspaceId, agent.id)
    assert.ok(brief)
    assert.doesNotMatch(
      brief!.text,
      /Canonical contract:/,
      'claude installs the canonical skill, so repeating it in the brief would only burn tokens'
    )
  } finally {
    await db.close()
  }
})

// The delivery surface for the reporting contract must not itself emit the bare id the contract
// prohibits (task 9fa66dfd).
test('agentBrief QA signals lead with the task title and never emit a bare task id', async () => {
  const { db, service, workspaceId, listId, agent } = await setup('qa-signal', 'opencode')
  try {
    const task = service.createTask({
      listId,
      title: 'Task whose title must appear in the QA signal',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    // qa_result_add applies the QA stage role guard, so a QA agent records the result.
    const qa = await service.registerAgentInstance({ workspaceId, family: 'opencode', roles: ['qa'] })
    service.addQaResult({
      workspaceId,
      taskId: task.id,
      agentId: qa.id,
      outcome: 'pass',
      executedChecks: ['a check']
    })

    const brief = await service.agentBrief(workspaceId, agent.id)
    assert.ok(brief)
    assert.ok(
      brief!.qaSignals.some((signal) => signal.includes('Task whose title must appear in the QA signal')),
      `QA signals must lead with the title, got: ${JSON.stringify(brief!.qaSignals)}`
    )
    assert.ok(
      brief!.qaSignals.every((signal) => !new RegExp(`\\b${task.id}\\b`).test(signal)),
      `QA signals must not carry the full bare task id, got: ${JSON.stringify(brief!.qaSignals)}`
    )
  } finally {
    await db.close()
  }
})
