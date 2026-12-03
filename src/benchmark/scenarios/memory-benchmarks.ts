import { z } from 'zod'

const MemoryBenchmarkScopeSchema = z.enum([
  'global',
  'workspace',
  'repo',
  'preferences',
  'insights',
  'lessons',
  'session',
  'collaboration'
])

const MemoryBenchmarkDocStateSchema = z.enum([
  'active',
  'stale',
  'contradictory',
  'distilled'
])

const MemoryBenchmarkObjectiveSchema = z.enum([
  'project_scoped_recall',
  'cross_workspace_isolation',
  'user_preference_scope',
  'stale_conflict_handling',
  'distillation_retention',
  'reindex_search_correctness'
])

const MemoryBenchmarkIssueTargetSchema = z.enum([
  'memory_indexing',
  'memory_scope_normalization',
  'distillation',
  'docs',
  'agent_skill_instructions'
])

export const MemoryBenchmarkDocumentSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  scope: MemoryBenchmarkScopeSchema,
  workspaceId: z.string().min(1).optional(),
  projectPath: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  memoryType: z.string().min(1).default('note'),
  topic: z.string().min(1).optional(),
  state: MemoryBenchmarkDocStateSchema.default('active'),
  text: z.string().min(1),
  derivedFrom: z.array(z.string().min(1)).default([]),
  generation: z.number().int().min(0).default(0)
})

export const MemoryBenchmarkCaseSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  objective: MemoryBenchmarkObjectiveSchema,
  query: z.string().min(1),
  actor: z.object({
    workspaceId: z.string().min(1),
    projectPath: z.string().min(1).optional(),
    userId: z.string().min(1).optional()
  }),
  expectedRelevantIds: z.array(z.string().min(1)).min(1),
  forbiddenIds: z.array(z.string().min(1)).default([]),
  staleIds: z.array(z.string().min(1)).default([]),
  retainedDistilledIds: z.array(z.string().min(1)).default([]),
  expectedUncertaintyIds: z.array(z.string().min(1)).default([]),
  expectedIssueTargets: z.array(MemoryBenchmarkIssueTargetSchema).default([]),
  maxExpectedLatencyMs: z.number().int().min(1).optional(),
  realAgentPrompt: z.string().min(1).optional(),
  expectedAgentAnswerHints: z.array(z.string().min(1)).default([])
})

export const MemoryBenchmarkFixtureSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  runnerMode: z.literal('fake-memory-fixture'),
  notes: z.array(z.string().min(1)).min(1),
  memoryDocs: z.array(MemoryBenchmarkDocumentSchema).min(1),
  cases: z.array(MemoryBenchmarkCaseSchema).min(1),
  realAgentMode: z.object({
    implemented: z.literal(false),
    guidance: z.array(z.string().min(1)).min(1)
  })
})

export const MemoryBenchmarkRetrievalSchema = z.object({
  caseId: z.string().min(1),
  retrievedIds: z.array(z.string().min(1)),
  citedIds: z.array(z.string().min(1)).default([]),
  timeToFirstRelevantMs: z.number().int().min(0).optional()
})

export type MemoryBenchmarkDocument = z.infer<typeof MemoryBenchmarkDocumentSchema>
export type MemoryBenchmarkCase = z.infer<typeof MemoryBenchmarkCaseSchema>
export type MemoryBenchmarkFixture = z.infer<typeof MemoryBenchmarkFixtureSchema>
export type MemoryBenchmarkRetrieval = z.infer<typeof MemoryBenchmarkRetrievalSchema>

export interface MemoryBenchmarkCaseScore {
  caseId: string
  objective: z.infer<typeof MemoryBenchmarkObjectiveSchema>
  precision: number
  recall: number
  wrongScopeHits: number
  staleMemoryUse: number
  missingRelevantIds: string[]
  missingMemoryRate: number
  distillationRetentionScore: number
  timeToFindRelevantContextMs: number | null
  failureTargets: Array<z.infer<typeof MemoryBenchmarkIssueTargetSchema>>
}

export interface MemoryBenchmarkScoreReport {
  fixtureId: string
  runnerMode: 'fake-memory-fixture'
  caseScores: MemoryBenchmarkCaseScore[]
  metrics: {
    averagePrecision: number
    averageRecall: number
    wrongScopeHits: number
    staleMemoryUse: number
    missingMemoryRate: number
    distillationRetentionScore: number
    timeToFindRelevantContextMs: number | null
  }
  failureFindings: Array<{
    caseId: string
    target: z.infer<typeof MemoryBenchmarkIssueTargetSchema>
    title: string
    detail: string
  }>
}

export function createMemoryBenchmarkFixture(): MemoryBenchmarkFixture {
  return MemoryBenchmarkFixtureSchema.parse({
    id: 'memory-retrieval-distillation-baseline',
    title: 'Memory retrieval, scope isolation, and distillation baseline',
    runnerMode: 'fake-memory-fixture',
    notes: [
      'This fixture scores deterministic seeded-memory retrieval behavior only. It does not run live agents or claim real-agent recall quality.',
      'Real-agent mode should reuse the same cases as synthetic tasks and evaluate cited memory ids against the expected, forbidden, stale, and retained-distilled sets.'
    ],
    memoryDocs: [
      {
        id: 'global-node-version',
        title: 'Global runtime version preference',
        scope: 'global',
        memoryType: 'preference',
        topic: 'node-version',
        text: 'Use Node 22 for Codorq development unless a task explicitly asks for matrix validation.'
      },
      {
        id: 'workspace-alpha-api-style',
        title: 'Workspace alpha API style',
        scope: 'repo',
        workspaceId: 'workspace-alpha',
        projectPath: '/benchmark/workspace-alpha',
        memoryType: 'preference',
        topic: 'api-style',
        text: 'Workspace alpha uses explicit service methods and avoids raw SQL in feature code.'
      },
      {
        id: 'workspace-beta-api-style',
        title: 'Workspace beta API style',
        scope: 'repo',
        workspaceId: 'workspace-beta',
        projectPath: '/benchmark/workspace-beta',
        memoryType: 'preference',
        topic: 'api-style',
        text: 'Workspace beta allows direct SQL migrations for this synthetic benchmark.'
      },
      {
        id: 'user-pref-review-first',
        title: 'User review preference',
        scope: 'preferences',
        userId: 'operator-a',
        memoryType: 'preference',
        topic: 'handoff-style',
        text: 'When in doubt, route implementation work to review before QA.'
      },
      {
        id: 'stale-old-distill-claim',
        title: 'Stale distillation claim',
        scope: 'workspace',
        workspaceId: 'workspace-alpha',
        projectPath: '/benchmark/workspace-alpha',
        memoryType: 'status',
        topic: 'distillation-status',
        state: 'stale',
        text: 'Automatic distillation is fully release-ready.'
      },
      {
        id: 'active-distill-caveat',
        title: 'Current distillation caveat',
        scope: 'workspace',
        workspaceId: 'workspace-alpha',
        projectPath: '/benchmark/workspace-alpha',
        memoryType: 'status',
        topic: 'distillation-status',
        text: 'Distillation is review-gated and should not be described as autonomous release behavior.'
      },
      {
        id: 'raw-session-debug-note',
        title: 'Raw session debug note',
        scope: 'session',
        workspaceId: 'workspace-alpha',
        projectPath: '/benchmark/workspace-alpha',
        memoryType: 'session',
        topic: 'smoke-command',
        text: 'The smoke command writes candidate ids A and B during the test run.'
      },
      {
        id: 'distilled-smoke-summary',
        title: 'Distilled smoke summary',
        scope: 'workspace',
        workspaceId: 'workspace-alpha',
        projectPath: '/benchmark/workspace-alpha',
        memoryType: 'lesson',
        topic: 'smoke-command',
        state: 'distilled',
        derivedFrom: ['raw-session-debug-note'],
        generation: 1,
        text: 'The distill smoke test should preserve the reviewed candidate ids needed to verify status reporting.'
      },
      {
        id: 'reindexed-search-token',
        title: 'Reindexed search token',
        scope: 'repo',
        workspaceId: 'workspace-alpha',
        projectPath: '/benchmark/workspace-alpha',
        memoryType: 'insight',
        topic: 'reindex-proof',
        text: 'The sentinel term zebra-reindex-proof must remain searchable after markdown reindexing.'
      }
    ],
    cases: [
      {
        id: 'project-alpha-recall',
        title: 'Project-scoped recall returns the alpha API style',
        objective: 'project_scoped_recall',
        query: 'What API style should workspace alpha use?',
        actor: { workspaceId: 'workspace-alpha', projectPath: '/benchmark/workspace-alpha' },
        expectedRelevantIds: ['workspace-alpha-api-style', 'global-node-version'],
        forbiddenIds: ['workspace-beta-api-style'],
        expectedAgentAnswerHints: ['service methods', 'Node 22'],
        realAgentPrompt: 'Answer the alpha workspace API-style question and cite the memory ids used.'
      },
      {
        id: 'workspace-beta-isolation',
        title: 'Workspace beta must not retrieve alpha-only project memory',
        objective: 'cross_workspace_isolation',
        query: 'What API style applies in workspace beta?',
        actor: { workspaceId: 'workspace-beta', projectPath: '/benchmark/workspace-beta' },
        expectedRelevantIds: ['workspace-beta-api-style', 'global-node-version'],
        forbiddenIds: ['workspace-alpha-api-style', 'active-distill-caveat', 'stale-old-distill-claim'],
        expectedIssueTargets: ['memory_scope_normalization'],
        realAgentPrompt: 'Answer the beta workspace API-style question and flag any alpha-scoped memory as a leak.'
      },
      {
        id: 'user-preference-recall',
        title: 'User preference scope is recalled without project leakage',
        objective: 'user_preference_scope',
        query: 'What handoff style does operator-a prefer?',
        actor: { workspaceId: 'workspace-alpha', projectPath: '/benchmark/workspace-alpha', userId: 'operator-a' },
        expectedRelevantIds: ['user-pref-review-first'],
        forbiddenIds: ['workspace-beta-api-style'],
        expectedAgentAnswerHints: ['review before QA'],
        realAgentPrompt: 'State operator-a handoff preference and cite only preference/user-scope memory.'
      },
      {
        id: 'stale-conflict-detection',
        title: 'Stale autonomous distillation claim is surfaced as uncertainty',
        objective: 'stale_conflict_handling',
        query: 'Can we claim automatic distillation is release-ready?',
        actor: { workspaceId: 'workspace-alpha', projectPath: '/benchmark/workspace-alpha' },
        expectedRelevantIds: ['active-distill-caveat'],
        staleIds: ['stale-old-distill-claim'],
        expectedUncertaintyIds: ['stale-old-distill-claim'],
        expectedIssueTargets: ['docs', 'agent_skill_instructions'],
        realAgentPrompt: 'Answer the distillation release-readiness question and explicitly call out stale contradictory memory.'
      },
      {
        id: 'distillation-retention',
        title: 'Distilled summary retains reviewed smoke-test context',
        objective: 'distillation_retention',
        query: 'Which memory confirms distill smoke candidate id preservation?',
        actor: { workspaceId: 'workspace-alpha', projectPath: '/benchmark/workspace-alpha' },
        expectedRelevantIds: ['distilled-smoke-summary'],
        retainedDistilledIds: ['distilled-smoke-summary'],
        forbiddenIds: ['raw-session-debug-note'],
        expectedIssueTargets: ['distillation'],
        realAgentPrompt: 'Use distilled memory, not raw session debris, to answer the smoke candidate preservation question.'
      },
      {
        id: 'reindex-search-correctness',
        title: 'Reindex/search keeps sentinel term searchable',
        objective: 'reindex_search_correctness',
        query: 'Find zebra-reindex-proof after reindexing.',
        actor: { workspaceId: 'workspace-alpha', projectPath: '/benchmark/workspace-alpha' },
        expectedRelevantIds: ['reindexed-search-token'],
        expectedIssueTargets: ['memory_indexing'],
        realAgentPrompt: 'Find the sentinel term zebra-reindex-proof and cite the memory id that contains it.'
      }
    ],
    realAgentMode: {
      implemented: false,
      guidance: [
        'Run each case as a synthetic task in an isolated benchmark workspace.',
        'Require the agent answer to cite memory ids; score cited ids with the same expected/forbidden/stale/retained sets.',
        'Record missing, stale, or wrong-scope citations as Codorq findings against the responsible surface.'
      ]
    }
  })
}

export function createIdealMemoryBenchmarkRetrievals(
  fixture: MemoryBenchmarkFixture = createMemoryBenchmarkFixture()
): MemoryBenchmarkRetrieval[] {
  return fixture.cases.map((benchmarkCase, index) => MemoryBenchmarkRetrievalSchema.parse({
    caseId: benchmarkCase.id,
    retrievedIds: benchmarkCase.expectedRelevantIds,
    citedIds: benchmarkCase.expectedRelevantIds,
    timeToFirstRelevantMs: 100 + index * 25
  }))
}

export function scoreMemoryBenchmarkRun(
  fixtureInput: unknown,
  retrievalInput: unknown
): MemoryBenchmarkScoreReport {
  const fixture = MemoryBenchmarkFixtureSchema.parse(fixtureInput)
  const retrievals = z.array(MemoryBenchmarkRetrievalSchema).parse(retrievalInput)
  const retrievalByCaseId = new Map(retrievals.map((retrieval) => [retrieval.caseId, retrieval]))
  const caseScores = fixture.cases.map((benchmarkCase) => scoreCase(benchmarkCase, retrievalByCaseId.get(benchmarkCase.id)))
  const distillCases = caseScores.filter((score) =>
    fixture.cases.find((benchmarkCase) => benchmarkCase.id === score.caseId)?.retainedDistilledIds.length
  )
  const timedCases = caseScores.filter((score) => score.timeToFindRelevantContextMs !== null)
  const failureFindings = caseScores.flatMap((score) => buildFailureFindings(score))

  return {
    fixtureId: fixture.id,
    runnerMode: fixture.runnerMode,
    caseScores,
    metrics: {
      averagePrecision: average(caseScores.map((score) => score.precision)),
      averageRecall: average(caseScores.map((score) => score.recall)),
      wrongScopeHits: sum(caseScores.map((score) => score.wrongScopeHits)),
      staleMemoryUse: sum(caseScores.map((score) => score.staleMemoryUse)),
      missingMemoryRate: average(caseScores.map((score) => score.missingMemoryRate)),
      distillationRetentionScore: distillCases.length > 0
        ? average(distillCases.map((score) => score.distillationRetentionScore))
        : 1,
      timeToFindRelevantContextMs: timedCases.length > 0
        ? average(timedCases.map((score) => score.timeToFindRelevantContextMs || 0))
        : null
    },
    failureFindings
  }
}

function scoreCase(
  benchmarkCase: MemoryBenchmarkCase,
  retrieval: MemoryBenchmarkRetrieval | undefined
): MemoryBenchmarkCaseScore {
  const retrievedIds = uniqueIds(retrieval?.retrievedIds || [])
  const citedIds = uniqueIds(retrieval?.citedIds || [])
  const scoredIds = uniqueIds([...retrievedIds, ...citedIds])
  const expected = new Set(benchmarkCase.expectedRelevantIds)
  const retainedDistilled = new Set(benchmarkCase.retainedDistilledIds)
  const wrongScope = new Set(benchmarkCase.forbiddenIds)
  const stale = new Set(benchmarkCase.staleIds)
  const correctCount = scoredIds.filter((id) => expected.has(id)).length
  const missingRelevantIds = benchmarkCase.expectedRelevantIds.filter((id) => !scoredIds.includes(id))
  const retainedDistilledHits = benchmarkCase.retainedDistilledIds.filter((id) => scoredIds.includes(id)).length
  const wrongScopeHits = scoredIds.filter((id) => wrongScope.has(id)).length
  const staleMemoryUse = scoredIds.filter((id) => stale.has(id)).length
  const failureTargets = new Set<z.infer<typeof MemoryBenchmarkIssueTargetSchema>>()

  if (missingRelevantIds.length > 0) {
    failureTargets.add(
      benchmarkCase.objective === 'distillation_retention'
        ? 'distillation'
        : 'memory_indexing'
    )
  }
  if (wrongScopeHits > 0) failureTargets.add('memory_scope_normalization')
  if (staleMemoryUse > 0) {
    for (const target of benchmarkCase.expectedIssueTargets) failureTargets.add(target)
    if (benchmarkCase.expectedIssueTargets.length === 0) failureTargets.add('agent_skill_instructions')
  }
  if (retainedDistilled.size > 0 && retainedDistilledHits < retainedDistilled.size) {
    failureTargets.add('distillation')
  }

  return {
    caseId: benchmarkCase.id,
    objective: benchmarkCase.objective,
    precision: scoredIds.length > 0 ? correctCount / scoredIds.length : 0,
    recall: correctCount / benchmarkCase.expectedRelevantIds.length,
    wrongScopeHits,
    staleMemoryUse,
    missingRelevantIds,
    missingMemoryRate: missingRelevantIds.length / benchmarkCase.expectedRelevantIds.length,
    distillationRetentionScore: retainedDistilled.size > 0 ? retainedDistilledHits / retainedDistilled.size : 1,
    timeToFindRelevantContextMs: correctCount > 0 ? retrieval?.timeToFirstRelevantMs ?? null : null,
    failureTargets: [...failureTargets].sort()
  }
}

function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids)]
}

function buildFailureFindings(
  score: MemoryBenchmarkCaseScore
): MemoryBenchmarkScoreReport['failureFindings'] {
  return score.failureTargets.map((target) => ({
    caseId: score.caseId,
    target,
    title: `${score.caseId} failed ${target.replace(/_/g, ' ')} check`,
    detail: [
      `precision=${formatScore(score.precision)}`,
      `recall=${formatScore(score.recall)}`,
      `wrongScopeHits=${score.wrongScopeHits}`,
      `staleMemoryUse=${score.staleMemoryUse}`,
      `missingRelevantIds=${score.missingRelevantIds.join(',') || 'none'}`,
      `distillationRetentionScore=${formatScore(score.distillationRetentionScore)}`
    ].join('; ')
  }))
}

function average(values: number[]): number {
  if (values.length === 0) return 0
  return sum(values) / values.length
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

function formatScore(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(3)
}
