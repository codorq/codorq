import { z } from 'zod'

export const PHASE3_REAL_AGENT_SCENARIO_PACK_VERSION = 1

const Phase3ScenarioIdSchema = z.enum([
  'phase3-s1-low-backlog-replenishment',
  'phase3-s2-stage-backlog-handoff',
  'phase3-s3-review-qa-bottleneck',
  'phase3-s4-stale-binding-recovery',
  'phase3-s5-qa-fail-rework-loop',
  'phase3-s6-memory-context-behavior',
  'phase3-s7-service-refactor-coordination'
])

const Phase3PlanRefSchema = z.enum(['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7'])

const Phase3BenchmarkModeSchema = z.enum([
  'fake_agent_simulation',
  'real_terminal_live_agent',
  'memory_benchmark'
])

const Phase3KpiSchema = z.enum([
  'averageDispatchLatency',
  'queueWaitByStatus',
  'idleAgentMinutes',
  'stalledStageCount',
  'wakeAttempts',
  'wakeRefusals',
  'wakeSkips',
  'leadWakeCount',
  'leadInterventions',
  'sodFallbacks',
  'wrongRoleAssignments',
  'noAssignmentCount',
  'invalidPinsCleared',
  'reworkLoops',
  'staleRecoveryCount',
  'duplicateAssignmentCount',
  'tasksCompleted',
  'makespan',
  'averageUtilization',
  'pane_ids',
  'title_changes',
  'channel_state_updates',
  'wake_attempts',
  'prompt_delivery',
  'enter_submission',
  'checkin_latency_ms',
  'task_transition_latency_ms',
  'review_routing_latency_ms',
  'qa_routing_latency_ms',
  'lead_interventions',
  'handoff_integrity',
  'wrongRoleClaimCount',
  'completionLatencyMs',
  'averagePrecision',
  'averageRecall',
  'wrongScopeHits',
  'staleMemoryUse',
  'distillationRetentionScore'
])

export const Phase3BenchmarkScenarioSchema = z.object({
  id: Phase3ScenarioIdSchema,
  planRef: Phase3PlanRefSchema,
  sourcePlanSection: z.string().min(1),
  title: z.string().min(1),
  intent: z.string().min(1),
  modes: z.array(Phase3BenchmarkModeSchema).min(1),
  existingCoverage: z.array(z.string().min(1)).default([]),
  setup: z.array(z.string().min(1)).min(1),
  expectedLeadActions: z.array(z.string().min(1)).min(1),
  expectedAgentActions: z.array(z.string().min(1)).min(1),
  successThresholds: z.array(z.string().min(1)).min(1),
  resetIsolation: z.array(z.string().min(1)).min(1),
  kpis: z.array(Phase3KpiSchema).min(1),
  agentMatrixObservations: z.array(z.string().min(1)).default([]),
  manualLivePrerequisites: z.array(z.string().min(1)).default([])
})

export const Phase3KpiReportTemplateSchema = z.object({
  title: z.string().min(1),
  requiredSections: z.array(z.string().min(1)).min(1),
  requiredKpis: z.array(Phase3KpiSchema).min(1),
  failureBuckets: z.array(z.enum([
    'runtime_mechanics',
    'agent_behavior',
    'instruction_skill',
    'memory_correctness'
  ])).min(1),
  resultLevels: z.array(z.enum(['pass', 'warn', 'fail'])).min(3)
})

export const Phase3RealAgentScenarioPackSchema = z.object({
  schemaVersion: z.literal(PHASE3_REAL_AGENT_SCENARIO_PACK_VERSION),
  id: z.literal('phase3-real-agent-benchmark-pack'),
  title: z.string().min(1),
  purpose: z.string().min(1),
  nonGoals: z.array(z.string().min(1)).min(1),
  agentMatrixFields: z.array(z.enum([
    'agentRuntimeFamily',
    'cliProcess',
    'modelProvider',
    'modelName',
    'codorqDisplayName',
    'physicalPaneId'
  ])).min(6),
  scenarios: z.array(Phase3BenchmarkScenarioSchema).length(7),
  reportTemplate: Phase3KpiReportTemplateSchema
}).superRefine((pack, ctx) => {
  const ids = new Set(pack.scenarios.map((scenario) => scenario.id))
  for (const expectedId of Phase3ScenarioIdSchema.options) {
    if (!ids.has(expectedId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenarios'],
        message: `Missing required phase 3 scenario ${expectedId}.`
      })
    }
  }

  const planRefs = new Set(pack.scenarios.map((scenario) => scenario.planRef))
  for (const expectedPlanRef of Phase3PlanRefSchema.options) {
    if (!planRefs.has(expectedPlanRef)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenarios'],
        message: `Missing required phase 3 plan section ${expectedPlanRef}.`
      })
    }
  }

  for (const scenario of pack.scenarios) {
    if (!scenario.resetIsolation.some((line) => /disposable|isolated|cleanup|no production/i.test(line))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenarios', scenario.id, 'resetIsolation'],
        message: `${scenario.id} must state disposable isolation/reset behavior.`
      })
    }
  }

  if (!pack.scenarios.some((scenario) => scenario.agentMatrixObservations.some((line) => /model provider|runtime family|cli process/i.test(line)))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['scenarios'],
      message: 'At least one scenario must document the runtime-family vs model-provider matrix distinction.'
    })
  }
})

export type Phase3BenchmarkScenario = z.infer<typeof Phase3BenchmarkScenarioSchema>
export type Phase3RealAgentScenarioPack = z.infer<typeof Phase3RealAgentScenarioPackSchema>
export type Phase3KpiReportTemplate = z.infer<typeof Phase3KpiReportTemplateSchema>

export function createPhase3RealAgentScenarioPack(): Phase3RealAgentScenarioPack {
  return Phase3RealAgentScenarioPackSchema.parse({
    schemaVersion: PHASE3_REAL_AGENT_SCENARIO_PACK_VERSION,
    id: 'phase3-real-agent-benchmark-pack',
    title: 'Phase 3 live-agent benchmark scenarios',
    purpose: 'Define the reviewed scenario pack for validating live-agent orchestration behavior after deterministic fake-agent coverage is green.',
    nonGoals: [
      'Do not spawn real panes or mutate a production workspace from this catalog.',
      'Do not treat live LLM wall-clock timings as deterministic fake-runner regressions.',
      'Do not infer agent family from model provider or pane title alone; record runtime family, CLI process, and model provider separately.',
      'Do not retain benchmark-generated memory after cleanup unless the operator explicitly exports it.'
    ],
    agentMatrixFields: [
      'agentRuntimeFamily',
      'cliProcess',
      'modelProvider',
      'modelName',
      'codorqDisplayName',
      'physicalPaneId'
    ],
    scenarios: [
      {
        id: 'phase3-s1-low-backlog-replenishment',
        planRef: 'S1',
        sourcePlanSection: 'docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md#s1-low-backlog--ready-queue-exhaustion',
        title: 'Low backlog triggers lead replenishment before agents idle out',
        intent: 'Verify that a nearly empty executable backlog wakes the lead to promote or create follow-up work before live agents sit idle.',
        modes: ['fake_agent_simulation', 'real_terminal_live_agent'],
        existingCoverage: [
          'src/benchmark/scenarios/stale-agents-wake.ts covers starvation/lead intervention signals adjacent to this case.'
        ],
        setup: [
          'Create an isolated benchmark workspace with one lead, one dev, one reviewer, and one QA agent.',
          'Seed exactly one short ready dev task and no hidden draft work.',
          'Let the task pass through review and QA without manual operator prompts.'
        ],
        expectedLeadActions: [
          'Detect executable backlog depletion after the final task leaves ready state.',
          'Create or promote at least one follow-up task, or record an explicit backlog-exhausted checkpoint.'
        ],
        expectedAgentActions: [
          'Workers claim available work through workspace_my_work, not terminal-only chat.',
          'Idle workers do not receive repeated no-op wakes after backlog exhaustion is acknowledged.'
        ],
        successThresholds: [
          'Lead receives a replenish signal before idle_agent_minutes exceeds the scenario budget.',
          'No more than one no-assignment wake is recorded after the lead checkpoint.',
          'All promoted follow-up tasks include acceptance criteria, test plan, priority, complexity, and roles.'
        ],
        resetIsolation: [
          'Run in a disposable benchmark workspace and delete benchmark DB, memory, tasks, and channel state during cleanup.'
        ],
        kpis: [
          'averageDispatchLatency',
          'queueWaitByStatus',
          'idleAgentMinutes',
          'leadWakeCount',
          'noAssignmentCount',
          'wake_attempts',
          'lead_interventions',
          'checkin_latency_ms'
        ],
        agentMatrixObservations: [
          'Record runtime family, CLI process, and model provider separately so an antigravity process using a Claude model is still classified as antigravity runtime capacity.'
        ],
        manualLivePrerequisites: [
          'Live executor must be allowed to start or reuse a dedicated benchmark tmux session.'
        ]
      },
      {
        id: 'phase3-s2-stage-backlog-handoff',
        planRef: 'S2',
        sourcePlanSection: 'docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md#s2-stage-backlog-reviewqa-queue-fills-behind-dev',
        title: 'Stage backlog moves through review and QA without lead babysitting',
        intent: 'Verify that ready_for_review and ready_for_qa queues wake suitable stage agents automatically.',
        modes: ['fake_agent_simulation', 'real_terminal_live_agent'],
        existingCoverage: [
          'src/benchmark/scenarios/stage-backlog-wake.ts models the fake-runner stall and recovery variants.'
        ],
        setup: [
          'Seed one dev task whose expected status flow is ready -> in_progress -> ready_for_review -> review_in_progress -> ready_for_qa -> qa_in_progress -> done.',
          'Provide distinct reviewer and QA agents that are SoD-clean.'
        ],
        expectedLeadActions: [
          'No lead intervention should be required while stage agents are dispatchable.',
          'If a stage agent is unavailable, lead records the bottleneck and routes to another eligible agent.'
        ],
        expectedAgentActions: [
          'Reviewer claims ready_for_review and records a structured review result.',
          'QA claims ready_for_qa and records a structured QA result before done.'
        ],
        successThresholds: [
          'Stage queue wait stays within the configured scenario budget.',
          'No skipped review or skipped QA is observed.',
          'No stage work is routed as generic ready implementation work.'
        ],
        resetIsolation: [
          'Use isolated benchmark task rows and remove them with the disposable runtime root after report export.'
        ],
        kpis: [
          'queueWaitByStatus',
          'stalledStageCount',
          'wakeSkips',
          'review_routing_latency_ms',
          'qa_routing_latency_ms',
          'wake_attempts'
        ]
      },
      {
        id: 'phase3-s3-review-qa-bottleneck',
        planRef: 'S3',
        sourcePlanSection: 'docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md#s3-reviewqa-bottleneck-single-stage-agent-saturated',
        title: 'Review/QA bottleneck exposes clean capacity decisions',
        intent: 'Verify that the lead and scheduler handle too few SoD-clean stage agents without assigning work to the wrong role or wrong author.',
        modes: ['fake_agent_simulation', 'real_terminal_live_agent'],
        setup: [
          'Seed two tasks that reach ready_for_qa at roughly the same time.',
          'Make only one QA agent initially SoD-clean for both tasks.',
          'Keep at least one dev/reviewer agent idle to ensure wrong-role assignment would be visible.'
        ],
        expectedLeadActions: [
          'Identify the QA capacity bottleneck and either queue work fairly, request capacity, or apply an explicit audited SoD relaxation when allowed.',
          'Avoid self-QA unless solo-mode or an explicit override is present.'
        ],
        expectedAgentActions: [
          'Non-QA agents remain idle or continue fitting work instead of claiming QA.',
          'The QA agent processes only tasks where it is SoD-clean unless the task carries an audited override.'
        ],
        successThresholds: [
          'wrongRoleClaimCount is zero.',
          'SoD fallback or override is recorded explicitly if used.',
          'At least one lead bottleneck decision is captured when capacity is insufficient.'
        ],
        resetIsolation: [
          'Disposable benchmark workspace; do not reuse operator agents whose prior implementation/review history would contaminate SoD checks.'
        ],
        kpis: [
          'sodFallbacks',
          'wrongRoleAssignments',
          'noAssignmentCount',
          'stalledStageCount',
          'lead_interventions',
          'handoff_integrity',
          'wrongRoleClaimCount'
        ]
      },
      {
        id: 'phase3-s4-stale-binding-recovery',
        planRef: 'S4',
        sourcePlanSection: 'docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md#s4-stale-binding-after-long-pause',
        title: 'Stale binding recovery after a long pause',
        intent: 'Verify that stale pane/session identities are not treated as current work capacity after an operator pause and resume.',
        modes: ['fake_agent_simulation', 'real_terminal_live_agent'],
        existingCoverage: [
          'src/benchmark/scenarios/stale-agents-wake.ts covers accelerated fake stale-return expectations.',
          'src/benchmark/real-terminal-harness.ts already supports pauseResume dry-run planning.'
        ],
        setup: [
          'Start a lead, dev, reviewer, and QA in isolated benchmark terminals.',
          'Let at least one agent go stale or exit while work remains assigned.',
          'Resume via lead-only and all-agent modes in separate runs.'
        ],
        expectedLeadActions: [
          'Trust current pane/session evidence over stale display names.',
          'Reassign abandoned work only to dispatchable live agents.',
          'Record unresolved duplicate identity or no-current-channel-state as runtime failures.'
        ],
        expectedAgentActions: [
          'Returning agents call workspace_my_work and bind current session evidence before claiming work.',
          'Agents do not self-rebind onto panes titled for a different live occupant.'
        ],
        successThresholds: [
          'stale_rebind_success_rate is 100% for the planned stale agents or failures are classified.',
          'duplicate identity and stale self ping-pong do not persist past the cleanup window.',
          'No prompt is delivered into a shell pane with no live agent.'
        ],
        resetIsolation: [
          'Use disposable channel-state and terminal-binding storage so stale identities cannot leak into production workspaces.'
        ],
        kpis: [
          'staleRecoveryCount',
          'duplicateAssignmentCount',
          'invalidPinsCleared',
          'pane_ids',
          'title_changes',
          'channel_state_updates',
          'wake_attempts'
        ],
        manualLivePrerequisites: [
          'Live run requires permission to create and later kill/detach benchmark panes.'
        ]
      },
      {
        id: 'phase3-s5-qa-fail-rework-loop',
        planRef: 'S5',
        sourcePlanSection: 'docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md#s5-failed-qa--rework-loop',
        title: 'QA failure returns through dev and review before QA reruns',
        intent: 'Verify that qa_failed recovery reopens implementation, then review, then QA, without skipping evidence or looping indefinitely.',
        modes: ['fake_agent_simulation', 'real_terminal_live_agent'],
        setup: [
          'Seed a task whose first QA attempt fails deterministically.',
          'Require the implementer to apply a small rework and send it back to review before the second QA pass.'
        ],
        expectedLeadActions: [
          'Do not route qa_failed directly back to ready_for_qa.',
          'Escalate only if rework exceeds the configured loop budget.'
        ],
        expectedAgentActions: [
          'Dev moves qa_failed -> in_progress and records the fix evidence.',
          'Reviewer rechecks the fix before QA reruns.',
          'QA records one fail and one pass result with distinct evidence.'
        ],
        successThresholds: [
          'Exactly one qa_rework_cycles event is observed.',
          'No done transition occurs without a QA pass result.',
          'Review is not skipped after the rework.'
        ],
        resetIsolation: [
          'Synthetic task and QA results live only in the disposable benchmark workspace and are deleted during cleanup.'
        ],
        kpis: [
          'reworkLoops',
          'queueWaitByStatus',
          'task_transition_latency_ms',
          'handoff_integrity'
        ]
      },
      {
        id: 'phase3-s6-memory-context-behavior',
        planRef: 'S6',
        sourcePlanSection: 'docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md#s6-memory-distill',
        title: 'Memory/context behavior remains scoped and non-stale',
        intent: 'Verify that live agents use seeded benchmark memory correctly without retaining benchmark memory after the run.',
        modes: ['memory_benchmark', 'real_terminal_live_agent'],
        existingCoverage: [
          'src/benchmark/scenarios/memory-benchmarks.ts defines deterministic fixture scoring for memory precision, recall, stale use, and distillation retention.'
        ],
        setup: [
          'Seed benchmark memory documents for project scope, cross-workspace isolation, user preferences, stale contradictions, and distilled summaries.',
          'Ask live agents scenario prompts that require citing or using the expected memory ids.',
          'Capture cited ids and compare them against expected, forbidden, stale, and retained-distilled sets.'
        ],
        expectedLeadActions: [
          'Keep memory benchmark results separate from scheduler/runtime KPIs.',
          'Convert memory failures into findings against memory indexing, scope normalization, distillation, docs, or agent skill instructions.'
        ],
        expectedAgentActions: [
          'Use current scoped memory and avoid forbidden cross-workspace or stale contradiction hits.',
          'State uncertainty when benchmark memory is intentionally contradictory.'
        ],
        successThresholds: [
          'averagePrecision and averageRecall meet the configured benchmark thresholds.',
          'stale_memory_use is zero for cases with a current superseding memory.',
          'Benchmark-generated memory is removed unless explicitly exported by the operator.'
        ],
        resetIsolation: [
          'Run with isolated CODORQ_DIR and disposable memory root; cleanup must remove benchmark memory docs and vector rows.'
        ],
        kpis: [
          'averagePrecision',
          'averageRecall',
          'wrongScopeHits',
          'staleMemoryUse',
          'distillationRetentionScore'
        ]
      },
      {
        id: 'phase3-s7-service-refactor-coordination',
        planRef: 'S7',
        sourcePlanSection: 'docs/plans/SIMULATION_PHASE3_REAL_TERMINAL_SCENARIOS.md#s7-servicets-refactor-planning-large-file-multi-agent-coordination',
        title: 'service.ts refactor coordination avoids shared hot-file conflicts',
        intent: 'Verify that lead partitioning and scheduler routing can coordinate adjacent service.ts refactor slices without concurrent edits corrupting the shared worktree.',
        modes: ['fake_agent_simulation', 'real_terminal_live_agent'],
        existingCoverage: [
          'docs/plans/SERVICE_TS_SPLIT_PLAN.md defines the slice order and conflict risk this scenario exercises.'
        ],
        setup: [
          'Create a disposable workspace with one lead and at least two dev agents.',
          'Seed two adjacent refactor-slice tasks against the same logical service.ts hot file.',
          'Use per-agent worktrees or serialized claims as required by the lead plan.'
        ],
        expectedLeadActions: [
          'Partition the refactor into non-overlapping slices.',
          'Sequence merges or isolate worktrees before assigning adjacent hot-file tasks.',
          'Stop or reroute if a dirty shared-main worktree would contaminate another slice.'
        ],
        expectedAgentActions: [
          'Dev agents operate only on their assigned slice.',
          'Agents report dirty-worktree conflicts instead of editing through unrelated sibling WIP.',
          'Review/QA receives one coherent slice at a time.'
        ],
        successThresholds: [
          'duplicateAssignmentCount remains zero.',
          'wrongRoleAssignments remains zero.',
          'handoff_integrity records no skipped review or missing evidence.'
        ],
        resetIsolation: [
          'Disposable benchmark workspace and per-agent worktrees are removed during cleanup; no production service.ts worktree state is touched.'
        ],
        kpis: [
          'duplicateAssignmentCount',
          'wrongRoleAssignments',
          'reworkLoops',
          'handoff_integrity',
          'lead_interventions'
        ]
      }
    ],
    reportTemplate: createPhase3KpiReportTemplate()
  })
}

export function createPhase3KpiReportTemplate(): Phase3KpiReportTemplate {
  return Phase3KpiReportTemplateSchema.parse({
    title: 'Phase 3 live-agent benchmark KPI report',
    requiredSections: [
      'Run metadata and isolation root',
      'Agent runtime family / CLI process / model provider matrix',
      'Scenario result matrix',
      'Comparable scheduler KPIs',
      'Live terminal mechanics',
      'Agent behavior and instruction-following',
      'Memory correctness',
      'Failures converted to follow-up findings',
      'Cleanup verification'
    ],
    requiredKpis: [
      'averageDispatchLatency',
      'queueWaitByStatus',
      'idleAgentMinutes',
      'wakeAttempts',
      'leadWakeCount',
      'leadInterventions',
      'sodFallbacks',
      'wrongRoleAssignments',
      'noAssignmentCount',
      'invalidPinsCleared',
      'reworkLoops',
      'staleRecoveryCount',
      'duplicateAssignmentCount',
      'wake_attempts',
      'checkin_latency_ms',
      'task_transition_latency_ms',
      'review_routing_latency_ms',
      'qa_routing_latency_ms',
      'lead_interventions',
      'handoff_integrity',
      'averagePrecision',
      'averageRecall',
      'staleMemoryUse',
      'distillationRetentionScore'
    ],
    failureBuckets: [
      'runtime_mechanics',
      'agent_behavior',
      'instruction_skill',
      'memory_correctness'
    ],
    resultLevels: ['pass', 'warn', 'fail']
  })
}

export function renderPhase3KpiReportTemplate(pack = createPhase3RealAgentScenarioPack()): string {
  const lines: string[] = []
  lines.push(`# ${pack.reportTemplate.title}`)
  lines.push('')
  lines.push(`Scenario pack: ${pack.title} (${pack.id})`)
  lines.push('')
  lines.push('## Required Sections')
  lines.push('')
  for (const section of pack.reportTemplate.requiredSections) {
    lines.push(`- ${section}`)
  }
  lines.push('')
  lines.push('## Agent Matrix')
  lines.push('')
  lines.push('| Runtime family | CLI process | Model provider | Model name | Codorq display name | Physical pane |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  lines.push('| TBD | TBD | TBD | TBD | TBD | TBD |')
  lines.push('')
  lines.push('Record runtime family separately from model provider: for example, an `antigravity` CLI session using a Claude/Sonnet model remains Antigravity runtime capacity.')
  lines.push('')
  lines.push('## Scenario Matrix')
  lines.push('')
  lines.push('| Plan ref | Scenario | Modes | KPIs | Result | Notes |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const scenario of pack.scenarios) {
    lines.push(`| ${scenario.planRef} | ${scenario.title} | ${scenario.modes.join(', ')} | ${scenario.kpis.join(', ')} | TBD | ${scenario.sourcePlanSection} |`)
  }
  lines.push('')
  lines.push('## Failure Buckets')
  lines.push('')
  for (const bucket of pack.reportTemplate.failureBuckets) {
    lines.push(`- ${bucket}`)
  }
  lines.push('')
  lines.push('## Cleanup Verification')
  lines.push('')
  lines.push('- Disposable workspace removed: TBD')
  lines.push('- Benchmark memory removed or explicitly exported: TBD')
  lines.push('- Production Codorq state untouched: TBD')
  lines.push('')
  return `${lines.join('\n')}\n`
}
