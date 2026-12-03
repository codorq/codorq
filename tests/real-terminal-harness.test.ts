import test from 'node:test'
import assert from 'node:assert/strict'

import {
  REAL_TERMINAL_HARNESS_METRIC_CATALOG,
  RealTerminalHarnessDryRunPlanSchema,
  RealTerminalHarnessMetricsReportSchema,
  buildRealTerminalHarnessDryRunPlan,
  createDevReviewQaRealTerminalHarnessScenario,
  createStaleResumeQaRealTerminalHarnessScenario,
  createEmptyRealTerminalHarnessMetricsReport
} from '../src/benchmark/real-terminal-harness.js'

test('real-terminal harness dry-run plans a no-spawn dev review QA scenario', () => {
  const scenario = createDevReviewQaRealTerminalHarnessScenario()
  const plan = buildRealTerminalHarnessDryRunPlan(scenario)

  assert.equal(plan.mode, 'real_terminal_dry_run')
  assert.equal(plan.dryRun, true)
  assert.equal(plan.noSpawn, true)
  assert.deepEqual(plan.safety, {
    touchesProductionState: false,
    spawnsTmuxSession: false,
    spawnsAgents: false,
    requiresBenchmarkIsolation: true
  })
  assert.ok(plan.steps.length >= 6)
  assert.ok(plan.steps.every((step) => step.willSpawn === false))
  assert.ok(plan.participants.every((participant) => participant.willSpawn === false))

  const roleSets = plan.participants.map((participant) => participant.roles)
  assert.equal(roleSets.filter((roles) => roles.includes('lead')).length, 1)
  assert.ok(roleSets.some((roles) => roles.includes('dev') || roles.includes('backend_dev')))
  assert.ok(roleSets.some((roles) => roles.includes('reviewer')))
  assert.ok(roleSets.some((roles) => roles.includes('qa')))

  assert.equal(plan.syntheticTasks.length, 1)
  assert.deepEqual(plan.syntheticTasks[0].expectedStatusFlow, [
    'ready',
    'in_progress',
    'ready_for_review',
    'review_in_progress',
    'ready_for_qa',
    'qa_in_progress',
    'done'
  ])

  assert.ok(plan.metricCatalog.some((metric) => metric.category === 'runtime_mechanics'))
  assert.ok(plan.metricCatalog.some((metric) => metric.category === 'agent_behavior'))
  assert.ok(plan.metricCatalog.some((metric) => metric.category === 'instruction_skill'))
  assert.ok(plan.emptyMetricsReport.comparability.comparableToFakeSimulation.includes('wake_attempts'))
  assert.ok(plan.emptyMetricsReport.comparability.notComparableToFakeSimulation.includes('checkin_latency_ms'))
  assert.ok(plan.emptyMetricsReport.comparability.notes.some((note) => /not deterministic/i.test(note)))

  assert.deepEqual(RealTerminalHarnessDryRunPlanSchema.parse(JSON.parse(JSON.stringify(plan))), plan)
})

test('real-terminal metrics schema separates runtime, behavior, and instruction failures', () => {
  const report = createEmptyRealTerminalHarnessMetricsReport('schema-proof', REAL_TERMINAL_HARNESS_METRIC_CATALOG)
  const parsed = RealTerminalHarnessMetricsReportSchema.parse({
    ...report,
    runtimeMechanics: {
      paneIds: [
        { agentId: 'dev-1', paneId: '%1', tmuxTarget: 'codorq-sim:0.1' }
      ],
      titleChanges: [
        { agentId: 'dev-1', paneId: '%1', title: 'cx-sim-dev' }
      ],
      channelStateUpdates: { attempted: 2, succeeded: 2, failed: 0 },
      wakeAttempts: { attempted: 1, succeeded: 1, failed: 0 },
      promptDelivery: { attempted: 1, succeeded: 1, failed: 0 },
      enterSubmission: { attempted: 1, succeeded: 1, failed: 0 }
    },
    agentBehavior: {
      checkInLatencyMs: { count: 1, minMs: 1200, maxMs: 1200, averageMs: 1200 },
      taskTransitionLatencyMs: { count: 3, minMs: 1000, maxMs: 5000, averageMs: 3000 },
      reviewRoutingLatencyMs: { count: 1, minMs: 2000, maxMs: 2000, averageMs: 2000 },
      qaRoutingLatencyMs: { count: 1, minMs: 2500, maxMs: 2500, averageMs: 2500 },
      completionLatencyMs: { count: 1, minMs: 9000, maxMs: 9000, averageMs: 9000 }
    },
    instructionSkill: {
      workspaceMyWorkCheckins: 3,
      leadInterventions: 1,
      missingEvidenceCount: 0,
      skippedReviewCount: 0,
      skippedQaCount: 0,
      wrongRoleClaimCount: 0
    },
    failures: [
      {
        category: 'runtime_mechanics',
        code: 'prompt_delivery_failed',
        message: 'Prompt stayed pending after Enter verification.',
        agentId: 'dev-1',
        paneId: '%1'
      },
      {
        category: 'agent_behavior',
        code: 'late_checkin',
        message: 'Agent check-in exceeded the scenario latency budget.',
        agentId: 'dev-1'
      },
      {
        category: 'instruction_skill',
        code: 'missing_review_evidence',
        message: 'Reviewer routed forward without durable evidence.',
        taskId: 'synthetic-api-handoff'
      }
    ]
  })

  assert.equal(parsed.runtimeMechanics.paneIds[0].paneId, '%1')
  assert.equal(parsed.agentBehavior.checkInLatencyMs.averageMs, 1200)
  assert.deepEqual(
    parsed.failures.map((failure) => failure.category),
    ['runtime_mechanics', 'agent_behavior', 'instruction_skill']
  )
})

test('real-terminal metrics record operator interventions, SoD fallbacks, and stale rebinds explicitly', () => {
  const report = createEmptyRealTerminalHarnessMetricsReport('metric-proof', REAL_TERMINAL_HARNESS_METRIC_CATALOG)

  assert.equal(report.instructionSkill.operatorInterventions, 0)
  assert.equal(report.runtimeMechanics.sodFallbacks, 0)
  assert.deepEqual(report.runtimeMechanics.staleRebinds, { attempted: 0, succeeded: 0, failed: 0 })

  const parsed = RealTerminalHarnessMetricsReportSchema.parse({
    ...report,
    runtimeMechanics: {
      ...report.runtimeMechanics,
      sodFallbacks: 2,
      staleRebinds: { attempted: 3, succeeded: 2, failed: 1 }
    },
    instructionSkill: {
      ...report.instructionSkill,
      operatorInterventions: 4
    }
  })

  assert.equal(parsed.instructionSkill.operatorInterventions, 4)
  assert.equal(parsed.runtimeMechanics.sodFallbacks, 2)
  assert.deepEqual(parsed.runtimeMechanics.staleRebinds, { attempted: 3, succeeded: 2, failed: 1 })
})

test('real-terminal metrics never infer stale rebinds from heartbeat or title activity', () => {
  const report = createEmptyRealTerminalHarnessMetricsReport('no-inference-proof', REAL_TERMINAL_HARNESS_METRIC_CATALOG)
  const parsed = RealTerminalHarnessMetricsReportSchema.parse({
    ...report,
    runtimeMechanics: {
      ...report.runtimeMechanics,
      paneIds: [
        { agentId: 'qa-1', paneId: '%4', tmuxTarget: 'codorq-sim:0.3' }
      ],
      titleChanges: [
        { agentId: 'qa-1', paneId: '%4', title: 'cx-sim-qa' },
        { agentId: 'qa-1', paneId: '%4', title: 'cx-sim-qa (stale)' }
      ],
      channelStateUpdates: { attempted: 6, succeeded: 6, failed: 0 },
      wakeAttempts: { attempted: 2, succeeded: 2, failed: 0 }
    }
  })

  assert.equal(parsed.runtimeMechanics.titleChanges.length, 2)
  assert.deepEqual(parsed.runtimeMechanics.staleRebinds, { attempted: 0, succeeded: 0, failed: 0 })
  assert.equal(parsed.runtimeMechanics.sodFallbacks, 0)
  assert.equal(parsed.instructionSkill.operatorInterventions, 0)
})

test('real-terminal metrics default the new counters for incomplete payloads and reject malformed ones', () => {
  const legacy = RealTerminalHarnessMetricsReportSchema.parse({
    schemaVersion: createEmptyRealTerminalHarnessMetricsReport('legacy-proof').schemaVersion,
    scenarioId: 'legacy-proof',
    mode: 'real_terminal_dry_run',
    dryRun: true,
    noSpawn: true,
    runtimeMechanics: {
      channelStateUpdates: { attempted: 1, succeeded: 1, failed: 0 }
    },
    instructionSkill: {
      workspaceMyWorkCheckins: 2
    },
    comparability: {
      comparableToFakeSimulation: [],
      notComparableToFakeSimulation: [],
      notes: ['legacy payload without the follow-up metrics']
    }
  })

  assert.equal(legacy.runtimeMechanics.sodFallbacks, 0)
  assert.deepEqual(legacy.runtimeMechanics.staleRebinds, { attempted: 0, succeeded: 0, failed: 0 })
  assert.equal(legacy.instructionSkill.operatorInterventions, 0)
  assert.equal(legacy.instructionSkill.workspaceMyWorkCheckins, 2)

  const base = createEmptyRealTerminalHarnessMetricsReport('malformed-proof')
  assert.throws(() => RealTerminalHarnessMetricsReportSchema.parse({
    ...base,
    instructionSkill: { ...base.instructionSkill, operatorInterventions: -1 }
  }))
  assert.throws(() => RealTerminalHarnessMetricsReportSchema.parse({
    ...base,
    runtimeMechanics: { ...base.runtimeMechanics, sodFallbacks: 1.5 }
  }))
  assert.throws(() => RealTerminalHarnessMetricsReportSchema.parse({
    ...base,
    runtimeMechanics: { ...base.runtimeMechanics, staleRebinds: { attempted: -2 } }
  }))
})

test('real-terminal metric catalog states fake-vs-real comparability for the new metrics', () => {
  const catalogIds = REAL_TERMINAL_HARNESS_METRIC_CATALOG.map((metric) => metric.id)
  assert.ok(catalogIds.includes('operator_interventions'))
  assert.ok(catalogIds.includes('sod_fallbacks'))
  assert.ok(catalogIds.includes('stale_rebinds'))

  const operator = REAL_TERMINAL_HARNESS_METRIC_CATALOG.find((metric) => metric.id === 'operator_interventions')!
  const sod = REAL_TERMINAL_HARNESS_METRIC_CATALOG.find((metric) => metric.id === 'sod_fallbacks')!
  const rebind = REAL_TERMINAL_HARNESS_METRIC_CATALOG.find((metric) => metric.id === 'stale_rebinds')!
  assert.equal(operator.category, 'instruction_skill')
  assert.equal(operator.comparableToFakeSimulation, false)
  assert.equal(sod.category, 'runtime_mechanics')
  assert.equal(sod.comparableToFakeSimulation, true)
  assert.equal(rebind.category, 'runtime_mechanics')
  assert.equal(rebind.comparableToFakeSimulation, true)

  const report = createEmptyRealTerminalHarnessMetricsReport('comparability-proof', REAL_TERMINAL_HARNESS_METRIC_CATALOG)
  assert.ok(report.comparability.comparableToFakeSimulation.includes('sod_fallbacks'))
  assert.ok(report.comparability.comparableToFakeSimulation.includes('stale_rebinds'))
  assert.ok(report.comparability.notComparableToFakeSimulation.includes('operator_interventions'))
  assert.ok(report.comparability.notes.some((note) => /no operator/i.test(note)))
})

test('real-terminal metrics keep scenario attribution and stay isolated from production state', () => {
  const devPlan = buildRealTerminalHarnessDryRunPlan(createDevReviewQaRealTerminalHarnessScenario())
  const stalePlan = buildRealTerminalHarnessDryRunPlan(createStaleResumeQaRealTerminalHarnessScenario())

  assert.equal(devPlan.emptyMetricsReport.scenarioId, 'real-terminal-dev-review-qa-dry-run')
  assert.equal(stalePlan.emptyMetricsReport.scenarioId, 'real-terminal-stale-resume-qa-dry-run')
  assert.notEqual(devPlan.emptyMetricsReport.scenarioId, stalePlan.emptyMetricsReport.scenarioId)

  for (const plan of [devPlan, stalePlan]) {
    assert.equal(plan.emptyMetricsReport.runtimeMechanics.sodFallbacks, 0)
    assert.deepEqual(plan.emptyMetricsReport.runtimeMechanics.staleRebinds, { attempted: 0, succeeded: 0, failed: 0 })
    assert.equal(plan.emptyMetricsReport.instructionSkill.operatorInterventions, 0)
    assert.equal(plan.safety.touchesProductionState, false)
    assert.equal(plan.safety.spawnsAgents, false)
    assert.equal(plan.safety.spawnsTmuxSession, false)
    assert.equal(plan.safety.requiresBenchmarkIsolation, true)
  }

  const resumeStep = stalePlan.steps.find((step) => step.id === 'resume-stale-agents')
  assert.ok(resumeStep?.metrics.includes('stale_rebinds'))
  const pauseStep = stalePlan.steps.find((step) => step.id === 'simulate-operator-pause')
  assert.ok(pauseStep?.metrics.includes('operator_interventions'))
  const classifyStep = devPlan.steps.find((step) => step.id === 'classify-results')
  assert.ok(classifyStep?.metrics.includes('sod_fallbacks'))
})

test('real-terminal harness plans stale/resume QA scenario without spawning or production state', () => {
  const scenario = createStaleResumeQaRealTerminalHarnessScenario()
  const plan = buildRealTerminalHarnessDryRunPlan(scenario)

  assert.equal(plan.scenario.id, 'real-terminal-stale-resume-qa-dry-run')
  assert.equal(plan.noSpawn, true)
  assert.equal(plan.safety.touchesProductionState, false)
  assert.equal(plan.safety.spawnsAgents, false)
  assert.equal(plan.safety.spawnsTmuxSession, false)
  assert.equal(plan.pauseResume?.resumeMode, 'lead_only')
  assert.deepEqual(plan.pauseResume?.staleAgentIds, ['qa-1'])
  assert.ok(plan.pauseResume?.requiredRuntimeHooks.includes('benchmark_isolation'))
  assert.ok(plan.pauseResume?.requiredRuntimeHooks.includes('workspace_my_work'))
  assert.ok(plan.pauseResume?.requiredRuntimeHooks.includes('qa_result_add'))
  assert.ok(plan.pauseResume?.passFailSignals.some((signal) => signal.kind === 'pass'))
  assert.ok(plan.pauseResume?.passFailSignals.some((signal) => signal.kind === 'fail'))
  assert.ok(plan.steps.some((step) => step.id === 'simulate-operator-pause'))
  assert.ok(plan.steps.some((step) => step.id === 'resume-stale-agents'))
  assert.ok(plan.steps.some((step) => step.id === 'verify-pause-resume-signals'))

  const syntheticTask = plan.syntheticTasks.find((task) => task.taskId === 'synthetic-stale-resume-qa')
  assert.ok(syntheticTask)
  assert.deepEqual(syntheticTask!.expectedStatusFlow, [
    'ready',
    'in_progress',
    'ready_for_review',
    'review_in_progress',
    'ready_for_qa',
    'qa_in_progress',
    'done'
  ])
  assert.ok(plan.pauseResume!.expectedStateTransitions.some((transition) =>
    transition.taskId === 'synthetic-stale-resume-qa' &&
    transition.from === 'ready_for_qa' &&
    transition.to === 'qa_in_progress'
  ))
  assert.deepEqual(RealTerminalHarnessDryRunPlanSchema.parse(JSON.parse(JSON.stringify(plan))), plan)
})

test('real-terminal dry-run scenario rejects missing QA coverage', () => {
  const scenario = createDevReviewQaRealTerminalHarnessScenario()

  assert.throws(() => buildRealTerminalHarnessDryRunPlan({
    ...scenario,
    agents: scenario.agents.map((agent) =>
      agent.id === 'stage-1'
        ? { ...agent, roles: ['reviewer'] }
        : agent
    )
  }), /satisfy qa/)
})

test('real-terminal pause/resume scenario rejects unknown stale agents', () => {
  const scenario = createStaleResumeQaRealTerminalHarnessScenario()

  assert.throws(() => buildRealTerminalHarnessDryRunPlan({
    ...scenario,
    pauseResume: {
      ...scenario.pauseResume!,
      staleAgentIds: ['missing-qa']
    }
  }), /stale agent missing-qa/)
})
