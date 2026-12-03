import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MemoryBenchmarkFixtureSchema,
  createIdealMemoryBenchmarkRetrievals,
  createMemoryBenchmarkFixture,
  scoreMemoryBenchmarkRun
} from '../src/benchmark/scenarios/memory-benchmarks.js'

test('memory benchmark fixture covers required memory quality scenarios', () => {
  const fixture = createMemoryBenchmarkFixture()
  const parsed = MemoryBenchmarkFixtureSchema.parse(fixture)

  assert.deepEqual(parsed, fixture)
  assert.equal(fixture.runnerMode, 'fake-memory-fixture')
  assert.equal(fixture.realAgentMode.implemented, false)
  assert.ok(fixture.notes.some((note) => /does not run live agents/i.test(note)))
  assert.deepEqual(
    fixture.cases.map((benchmarkCase) => benchmarkCase.objective).sort(),
    [
      'cross_workspace_isolation',
      'distillation_retention',
      'project_scoped_recall',
      'reindex_search_correctness',
      'stale_conflict_handling',
      'user_preference_scope'
    ].sort()
  )
  assert.ok(fixture.memoryDocs.some((doc) => doc.state === 'stale'))
  assert.ok(fixture.memoryDocs.some((doc) => doc.state === 'distilled'))
  assert.ok(fixture.cases.every((benchmarkCase) => benchmarkCase.realAgentPrompt))
})

test('ideal seeded-memory retrieval scores perfect deterministic KPIs', () => {
  const fixture = createMemoryBenchmarkFixture()
  const report = scoreMemoryBenchmarkRun(fixture, createIdealMemoryBenchmarkRetrievals(fixture))

  assert.equal(report.fixtureId, fixture.id)
  assert.equal(report.runnerMode, 'fake-memory-fixture')
  assert.equal(report.caseScores.length, fixture.cases.length)
  assert.equal(report.metrics.averagePrecision, 1)
  assert.equal(report.metrics.averageRecall, 1)
  assert.equal(report.metrics.wrongScopeHits, 0)
  assert.equal(report.metrics.staleMemoryUse, 0)
  assert.equal(report.metrics.missingMemoryRate, 0)
  assert.equal(report.metrics.distillationRetentionScore, 1)
  assert.ok(report.metrics.timeToFindRelevantContextMs !== null)
  assert.equal(report.failureFindings.length, 0)
})

test('leaky seeded-memory retrieval reports actionable memory failure targets', () => {
  const fixture = createMemoryBenchmarkFixture()
  const report = scoreMemoryBenchmarkRun(fixture, [
    {
      caseId: 'project-alpha-recall',
      retrievedIds: ['workspace-alpha-api-style', 'workspace-beta-api-style'],
      citedIds: ['workspace-alpha-api-style', 'workspace-beta-api-style'],
      timeToFirstRelevantMs: 40
    },
    {
      caseId: 'workspace-beta-isolation',
      retrievedIds: ['workspace-alpha-api-style'],
      citedIds: ['workspace-alpha-api-style'],
      timeToFirstRelevantMs: 120
    },
    {
      caseId: 'user-preference-recall',
      retrievedIds: [],
      citedIds: []
    },
    {
      caseId: 'stale-conflict-detection',
      retrievedIds: ['stale-old-distill-claim'],
      citedIds: ['stale-old-distill-claim'],
      timeToFirstRelevantMs: 60
    },
    {
      caseId: 'distillation-retention',
      retrievedIds: ['raw-session-debug-note'],
      citedIds: ['raw-session-debug-note'],
      timeToFirstRelevantMs: 30
    },
    {
      caseId: 'reindex-search-correctness',
      retrievedIds: ['reindexed-search-token'],
      citedIds: ['reindexed-search-token'],
      timeToFirstRelevantMs: 70
    }
  ])

  assert.ok(report.metrics.averagePrecision < 1)
  assert.ok(report.metrics.averageRecall < 1)
  assert.equal(report.metrics.wrongScopeHits, 3)
  assert.equal(report.metrics.staleMemoryUse, 1)
  assert.ok(report.metrics.missingMemoryRate > 0)
  assert.equal(report.metrics.distillationRetentionScore, 0)

  const failureTargets = new Set(report.failureFindings.map((finding) => finding.target))
  assert.ok(failureTargets.has('memory_indexing'))
  assert.ok(failureTargets.has('memory_scope_normalization'))
  assert.ok(failureTargets.has('distillation'))
  assert.ok(failureTargets.has('docs'))
  assert.ok(failureTargets.has('agent_skill_instructions'))
  assert.ok(report.failureFindings.every((finding) => finding.title.includes(finding.caseId)))
})

test('seeded-memory scoring reports bad cited ids even when retrieval is ideal', () => {
  const fixture = createMemoryBenchmarkFixture()
  const retrievals = createIdealMemoryBenchmarkRetrievals(fixture).map((retrieval) => {
    if (retrieval.caseId === 'project-alpha-recall') {
      return {
        ...retrieval,
        citedIds: [
          ...retrieval.citedIds,
          'workspace-beta-api-style'
        ]
      }
    }
    if (retrieval.caseId !== 'stale-conflict-detection') return retrieval
    return {
      ...retrieval,
      citedIds: [
        ...retrieval.citedIds,
        'stale-old-distill-claim'
      ]
    }
  })

  const report = scoreMemoryBenchmarkRun(fixture, retrievals)
  const alphaCase = report.caseScores.find((score) => score.caseId === 'project-alpha-recall')
  const staleCase = report.caseScores.find((score) => score.caseId === 'stale-conflict-detection')

  assert.ok(alphaCase)
  assert.ok(staleCase)
  assert.ok(report.metrics.averagePrecision < 1)
  assert.equal(alphaCase.wrongScopeHits, 1)
  assert.equal(staleCase.wrongScopeHits, 0)
  assert.equal(staleCase.staleMemoryUse, 1)
  assert.ok(alphaCase.failureTargets.includes('memory_scope_normalization'))
  assert.ok(staleCase.failureTargets.includes('docs'))
  assert.ok(staleCase.failureTargets.includes('agent_skill_instructions'))
  assert.ok(report.failureFindings.some((finding) =>
    finding.caseId === 'project-alpha-recall' && finding.target === 'memory_scope_normalization'
  ))
  assert.ok(report.failureFindings.some((finding) =>
    finding.caseId === 'stale-conflict-detection' && finding.target === 'docs'
  ))
})

test('seeded-memory scoring bounds duplicate retrieved ids', () => {
  const fixture = createMemoryBenchmarkFixture()
  const retrievals = createIdealMemoryBenchmarkRetrievals(fixture).map((retrieval) => {
    if (retrieval.caseId !== 'user-preference-recall') return retrieval
    return {
      ...retrieval,
      retrievedIds: [
        ...retrieval.retrievedIds,
        'user-pref-review-first',
        'user-pref-review-first'
      ],
      citedIds: [
        ...retrieval.citedIds,
        'user-pref-review-first'
      ]
    }
  })

  const report = scoreMemoryBenchmarkRun(fixture, retrievals)
  const preferenceCase = report.caseScores.find((score) => score.caseId === 'user-preference-recall')

  assert.ok(preferenceCase)
  assert.equal(preferenceCase.precision, 1)
  assert.equal(preferenceCase.recall, 1)
  assert.ok(report.metrics.averageRecall <= 1)
  assert.equal(report.metrics.averageRecall, 1)
})
