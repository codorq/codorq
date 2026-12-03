import { z } from 'zod'
import {
  AgentRoleSchema,
  AllowedAgentSchema,
  agentSatisfiesRequiredRoles,
  type AgentRole
} from '../agents.js'

export const REAL_TERMINAL_HARNESS_SCHEMA_VERSION = 1

const HarnessIdSchema = z.string().min(1).regex(/^[a-zA-Z0-9._:-]+$/, {
  message: 'Use stable ids with letters, numbers, dots, underscores, colons, or dashes.'
})

const HarnessModeSchema = z.literal('real_terminal_dry_run')

export const RealTerminalHarnessRuntimeHookSchema = z.enum([
  'benchmark_isolation',
  'session_start',
  'session_heartbeat',
  'channel_state_snapshot',
  'workspace_my_work',
  'workspace_agent_prompt',
  'task_update',
  'qa_result_add',
  'metrics_report'
])

export const RealTerminalHarnessPauseResumeTransitionSchema = z.object({
  agentId: HarnessIdSchema.optional(),
  taskId: HarnessIdSchema.optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  signal: z.string().min(1)
}).refine((value) => Boolean(value.agentId || value.taskId), {
  message: 'Expected transition must reference an agentId or taskId.'
})

export const RealTerminalHarnessPauseResumeSignalSchema = z.object({
  kind: z.enum(['pass', 'fail']),
  signal: z.string().min(1)
})

export const RealTerminalHarnessPauseResumeSchema = z.object({
  description: z.string().min(1),
  pauseDurationMs: z.number().int().min(1000),
  resumeMode: z.enum(['lead_only', 'all_agents']),
  staleAgentIds: z.array(HarnessIdSchema).min(1),
  setup: z.array(z.string().min(1)).min(1),
  expectedStateTransitions: z.array(RealTerminalHarnessPauseResumeTransitionSchema).min(1),
  requiredRuntimeHooks: z.array(RealTerminalHarnessRuntimeHookSchema).min(1),
  passFailSignals: z.array(RealTerminalHarnessPauseResumeSignalSchema).min(2)
})

export const RealTerminalHarnessAgentSchema = z.object({
  id: HarnessIdSchema,
  family: AllowedAgentSchema.default('codex'),
  model: z.string().min(1).default('agent-cli'),
  roles: z.array(AgentRoleSchema).min(1),
  displayName: z.string().min(1).optional(),
  launchCommand: z.array(z.string().min(1)).min(1).optional(),
  startupPrompt: z.string().min(1).optional()
})

export const RealTerminalHarnessTaskSchema = z.object({
  id: HarnessIdSchema,
  title: z.string().min(1),
  priority: z.number().int().min(0).max(4).default(2),
  complexity: z.number().int().min(1).max(5).default(3),
  requiredRoles: z.array(AgentRoleSchema).min(1).default(['dev']),
  prompt: z.string().min(1),
  acceptanceCriteria: z.array(z.string().min(1)).min(1),
  testPlan: z.array(z.string().min(1)).min(1),
  expectedStatusFlow: z.array(z.enum([
    'ready',
    'in_progress',
    'ready_for_review',
    'review_in_progress',
    'ready_for_qa',
    'qa_in_progress',
    'done'
  ])).default([
    'ready',
    'in_progress',
    'ready_for_review',
    'review_in_progress',
    'ready_for_qa',
    'qa_in_progress',
    'done'
  ])
})

export const RealTerminalHarnessScenarioSchema = z.object({
  schemaVersion: z.literal(REAL_TERMINAL_HARNESS_SCHEMA_VERSION).default(REAL_TERMINAL_HARNESS_SCHEMA_VERSION),
  id: HarnessIdSchema,
  title: z.string().min(1),
  mode: HarnessModeSchema.default('real_terminal_dry_run'),
  dryRun: z.literal(true).default(true),
  noSpawn: z.literal(true).default(true),
  isolation: z.object({
    required: z.literal(true).default(true),
    persistenceMode: z.enum(['sqlite-temp-file', 'sqlite-memory']).default('sqlite-temp-file'),
    workspaceIdPrefix: HarnessIdSchema.default('simulation-real-terminal'),
    namespacePrefix: HarnessIdSchema.default('simulation-real-terminal')
  }).default({}),
  tmux: z.object({
    sessionName: HarnessIdSchema,
    windowName: HarnessIdSchema.default('scenario'),
    createSession: z.literal(false).default(false)
  }),
  agents: z.array(RealTerminalHarnessAgentSchema).min(3),
  tasks: z.array(RealTerminalHarnessTaskSchema).min(1),
  observation: z.object({
    pollIntervalMs: z.number().int().min(100).default(1000),
    maxDurationMs: z.number().int().min(1000).default(30 * 60 * 1000),
    captureTranscripts: z.boolean().default(false)
  }).default({}),
  pauseResume: RealTerminalHarnessPauseResumeSchema.optional()
}).superRefine((scenario, ctx) => {
  const leadCount = scenario.agents.filter((agent) => agent.roles.includes('lead')).length
  if (leadCount !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['agents'],
      message: 'A real-terminal dry-run scenario must define exactly one lead agent.'
    })
  }

  const nonLeadAgents = scenario.agents.filter((agent) => !agent.roles.includes('lead'))
  if (nonLeadAgents.length < 2) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['agents'],
      message: 'A real-terminal dry-run scenario must define at least two non-lead stage agents.'
    })
  }

  for (const role of ['dev', 'reviewer', 'qa'] as const) {
    if (!scenario.agents.some((agent) => agentSatisfiesRequiredRoles(agent.roles, [role]))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['agents'],
        message: `Scenario must include an agent that can satisfy ${role}.`
      })
    }
  }

  for (const task of scenario.tasks) {
    const hasImplementationAgent = scenario.agents.some((agent) =>
      !agent.roles.includes('lead') &&
      agentSatisfiesRequiredRoles(agent.roles, task.requiredRoles)
    )
    if (!hasImplementationAgent) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tasks', task.id, 'requiredRoles'],
        message: `Task ${task.id} has no non-lead implementation agent for ${task.requiredRoles.join(', ')}.`
      })
    }
    for (const expectedStage of ['ready_for_review', 'review_in_progress', 'ready_for_qa', 'qa_in_progress'] as const) {
      if (!task.expectedStatusFlow.includes(expectedStage)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tasks', task.id, 'expectedStatusFlow'],
          message: `Task ${task.id} must exercise ${expectedStage} in the dev -> review -> QA handoff.`
        })
      }
    }
  }

  if (scenario.pauseResume) {
    const agentIds = new Set(scenario.agents.map((agent) => agent.id))
    const taskIds = new Set(scenario.tasks.map((task) => task.id))
    for (const staleAgentId of scenario.pauseResume.staleAgentIds) {
      if (!agentIds.has(staleAgentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pauseResume', 'staleAgentIds'],
          message: `Pause/resume stale agent ${staleAgentId} is not defined in agents.`
        })
      }
    }
    for (const transition of scenario.pauseResume.expectedStateTransitions) {
      if (transition.agentId && !agentIds.has(transition.agentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pauseResume', 'expectedStateTransitions'],
          message: `Pause/resume transition references unknown agent ${transition.agentId}.`
        })
      }
      if (transition.taskId && !taskIds.has(transition.taskId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pauseResume', 'expectedStateTransitions'],
          message: `Pause/resume transition references unknown task ${transition.taskId}.`
        })
      }
    }
    const signalKinds = new Set(scenario.pauseResume.passFailSignals.map((signal) => signal.kind))
    if (!signalKinds.has('pass') || !signalKinds.has('fail')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pauseResume', 'passFailSignals'],
        message: 'Pause/resume scenarios must define at least one pass signal and one fail signal.'
      })
    }
  }
})

export const RealTerminalHarnessFailureCategorySchema = z.enum([
  'runtime_mechanics',
  'agent_behavior',
  'instruction_skill'
])

export const RealTerminalHarnessMetricDefinitionSchema = z.object({
  id: HarnessIdSchema,
  category: RealTerminalHarnessFailureCategorySchema,
  unit: z.enum(['count', 'ms', 'boolean', 'id', 'timestamp', 'text']),
  comparableToFakeSimulation: z.boolean(),
  description: z.string().min(1)
})

export const RealTerminalHarnessFailureSchema = z.object({
  category: RealTerminalHarnessFailureCategorySchema,
  code: HarnessIdSchema,
  message: z.string().min(1),
  agentId: HarnessIdSchema.optional(),
  taskId: HarnessIdSchema.optional(),
  paneId: z.string().min(1).optional()
})

const CountTripletSchema = z.object({
  attempted: z.number().int().min(0).default(0),
  succeeded: z.number().int().min(0).default(0),
  failed: z.number().int().min(0).default(0)
})

const LatencySummarySchema = z.object({
  count: z.number().int().min(0).default(0),
  minMs: z.number().min(0).nullable().default(null),
  maxMs: z.number().min(0).nullable().default(null),
  averageMs: z.number().min(0).nullable().default(null)
})

export const RealTerminalHarnessMetricsReportSchema = z.object({
  schemaVersion: z.literal(REAL_TERMINAL_HARNESS_SCHEMA_VERSION),
  scenarioId: HarnessIdSchema,
  mode: HarnessModeSchema,
  dryRun: z.boolean(),
  noSpawn: z.boolean(),
  runtimeMechanics: z.object({
    paneIds: z.array(z.object({
      agentId: HarnessIdSchema,
      paneId: z.string().min(1),
      tmuxTarget: z.string().min(1)
    })).default([]),
    titleChanges: z.array(z.object({
      agentId: HarnessIdSchema,
      paneId: z.string().min(1).optional(),
      title: z.string().min(1),
      observedAt: z.string().datetime().optional()
    })).default([]),
    channelStateUpdates: CountTripletSchema.default({}),
    wakeAttempts: CountTripletSchema.default({}),
    promptDelivery: CountTripletSchema.default({}),
    enterSubmission: CountTripletSchema.default({}),
    sodFallbacks: z.number().int().min(0).default(0),
    staleRebinds: CountTripletSchema.default({})
  }).default({}),
  agentBehavior: z.object({
    checkInLatencyMs: LatencySummarySchema.default({}),
    taskTransitionLatencyMs: LatencySummarySchema.default({}),
    reviewRoutingLatencyMs: LatencySummarySchema.default({}),
    qaRoutingLatencyMs: LatencySummarySchema.default({}),
    completionLatencyMs: LatencySummarySchema.default({})
  }).default({}),
  instructionSkill: z.object({
    workspaceMyWorkCheckins: z.number().int().min(0).default(0),
    leadInterventions: z.number().int().min(0).default(0),
    operatorInterventions: z.number().int().min(0).default(0),
    missingEvidenceCount: z.number().int().min(0).default(0),
    skippedReviewCount: z.number().int().min(0).default(0),
    skippedQaCount: z.number().int().min(0).default(0),
    wrongRoleClaimCount: z.number().int().min(0).default(0)
  }).default({}),
  failures: z.array(RealTerminalHarnessFailureSchema).default([]),
  comparability: z.object({
    comparableToFakeSimulation: z.array(HarnessIdSchema),
    notComparableToFakeSimulation: z.array(HarnessIdSchema),
    notes: z.array(z.string().min(1))
  })
})

export const RealTerminalHarnessDryRunStepSchema = z.object({
  id: HarnessIdSchema,
  category: z.enum(['isolation', 'tmux', 'agent', 'workspace', 'task', 'observation', 'report']),
  description: z.string().min(1),
  willSpawn: z.literal(false),
  metrics: z.array(HarnessIdSchema).default([])
})

export const RealTerminalHarnessDryRunPlanSchema = z.object({
  schemaVersion: z.literal(REAL_TERMINAL_HARNESS_SCHEMA_VERSION),
  scenario: RealTerminalHarnessScenarioSchema,
  mode: HarnessModeSchema,
  dryRun: z.literal(true),
  noSpawn: z.literal(true),
  tmuxSessionName: HarnessIdSchema,
  participants: z.array(z.object({
    agentId: HarnessIdSchema,
    family: AllowedAgentSchema,
    roles: z.array(AgentRoleSchema),
    displayName: z.string().min(1),
    plannedPaneTitle: z.string().min(1),
    plannedTmuxTarget: z.string().min(1),
    launchCommand: z.array(z.string().min(1)),
    willSpawn: z.literal(false)
  })),
  syntheticTasks: z.array(z.object({
    taskId: HarnessIdSchema,
    title: z.string().min(1),
    requiredRoles: z.array(AgentRoleSchema),
    expectedStatusFlow: z.array(z.string().min(1)),
    prompt: z.string().min(1)
  })),
  pauseResume: RealTerminalHarnessPauseResumeSchema.optional(),
  steps: z.array(RealTerminalHarnessDryRunStepSchema).min(1),
  metricCatalog: z.array(RealTerminalHarnessMetricDefinitionSchema).min(1),
  emptyMetricsReport: RealTerminalHarnessMetricsReportSchema,
  safety: z.object({
    touchesProductionState: z.literal(false),
    spawnsTmuxSession: z.literal(false),
    spawnsAgents: z.literal(false),
    requiresBenchmarkIsolation: z.literal(true)
  })
})

export type RealTerminalHarnessScenario = z.infer<typeof RealTerminalHarnessScenarioSchema>
export type RealTerminalHarnessDryRunPlan = z.infer<typeof RealTerminalHarnessDryRunPlanSchema>
export type RealTerminalHarnessMetricsReport = z.infer<typeof RealTerminalHarnessMetricsReportSchema>
export type RealTerminalHarnessMetricDefinition = z.infer<typeof RealTerminalHarnessMetricDefinitionSchema>
export type RealTerminalHarnessPauseResume = z.infer<typeof RealTerminalHarnessPauseResumeSchema>

export const REAL_TERMINAL_HARNESS_METRIC_CATALOG: RealTerminalHarnessMetricDefinition[] = [
  {
    id: 'pane_ids',
    category: 'runtime_mechanics',
    unit: 'id',
    comparableToFakeSimulation: false,
    description: 'Observed tmux pane ids and canonical tmux targets for each live agent.'
  },
  {
    id: 'title_changes',
    category: 'runtime_mechanics',
    unit: 'count',
    comparableToFakeSimulation: false,
    description: 'Pane title changes used to verify terminal binding identity continuity.'
  },
  {
    id: 'channel_state_updates',
    category: 'runtime_mechanics',
    unit: 'count',
    comparableToFakeSimulation: false,
    description: 'Channel-state writes observed while agents register, check in, or recover.'
  },
  {
    id: 'wake_attempts',
    category: 'runtime_mechanics',
    unit: 'count',
    comparableToFakeSimulation: true,
    description: 'Wake attempts, successes, and failures mapped to the fake-runner wake counters.'
  },
  {
    id: 'prompt_delivery',
    category: 'runtime_mechanics',
    unit: 'count',
    comparableToFakeSimulation: false,
    description: 'Verified prompt delivery attempts, including refusal or delivery failure.'
  },
  {
    id: 'enter_submission',
    category: 'runtime_mechanics',
    unit: 'count',
    comparableToFakeSimulation: false,
    description: 'Whether Enter submission caused the injected prompt to leave the input line.'
  },
  {
    id: 'sod_fallbacks',
    category: 'runtime_mechanics',
    unit: 'count',
    comparableToFakeSimulation: true,
    description: 'Dispatch decisions that fell back because separation of duties blocked the preferred agent, count-comparable to the fake-runner sodFallbacks counter.'
  },
  {
    id: 'stale_rebinds',
    category: 'runtime_mechanics',
    unit: 'count',
    comparableToFakeSimulation: true,
    description: 'Explicit stale-agent rebind attempts, successes, and failures, count-comparable to the fake-runner staleRecoveryCount. Recorded only from rebind events, never derived from heartbeat or pane-title activity.'
  },
  {
    id: 'checkin_latency_ms',
    category: 'agent_behavior',
    unit: 'ms',
    comparableToFakeSimulation: false,
    description: 'Wall-clock latency from wake delivery to agent workspace_my_work check-in.'
  },
  {
    id: 'task_transition_latency_ms',
    category: 'agent_behavior',
    unit: 'ms',
    comparableToFakeSimulation: false,
    description: 'Wall-clock latency between task stage transitions in a live LLM run.'
  },
  {
    id: 'review_routing_latency_ms',
    category: 'agent_behavior',
    unit: 'ms',
    comparableToFakeSimulation: false,
    description: 'Latency from ready_for_review to review_in_progress or changes_required.'
  },
  {
    id: 'qa_routing_latency_ms',
    category: 'agent_behavior',
    unit: 'ms',
    comparableToFakeSimulation: false,
    description: 'Latency from ready_for_qa to qa_in_progress or qa_failed/done.'
  },
  {
    id: 'lead_interventions',
    category: 'instruction_skill',
    unit: 'count',
    comparableToFakeSimulation: true,
    description: 'Lead routing or unblock actions comparable to fake-runner lead intervention counters.'
  },
  {
    id: 'operator_interventions',
    category: 'instruction_skill',
    unit: 'count',
    comparableToFakeSimulation: false,
    description: 'Human operator actions needed to keep the live fleet moving. The fake runner has no operator, so this count has no fake-side counterpart.'
  },
  {
    id: 'handoff_integrity',
    category: 'instruction_skill',
    unit: 'count',
    comparableToFakeSimulation: true,
    description: 'Skipped review/QA, wrong-role claims, or missing evidence in stage handoffs.'
  }
]

export function parseRealTerminalHarnessScenario(input: unknown): RealTerminalHarnessScenario {
  return RealTerminalHarnessScenarioSchema.parse(input)
}

export function buildRealTerminalHarnessDryRunPlan(input: unknown): RealTerminalHarnessDryRunPlan {
  const scenario = parseRealTerminalHarnessScenario(input)
  const metricCatalog = REAL_TERMINAL_HARNESS_METRIC_CATALOG.map((metric) =>
    RealTerminalHarnessMetricDefinitionSchema.parse(metric)
  )
  const participants = scenario.agents.map((agent, index) => ({
    agentId: agent.id,
    family: agent.family,
    roles: agent.roles,
    displayName: agent.displayName || defaultDisplayName(agent.id, agent.roles),
    plannedPaneTitle: `${scenario.id}:${agent.id}`,
    plannedTmuxTarget: `${scenario.tmux.sessionName}:${scenario.tmux.windowName}.${index}`,
    launchCommand: agent.launchCommand || [String(agent.family)],
    willSpawn: false as const
  }))
  const syntheticTasks = scenario.tasks.map((task) => ({
    taskId: task.id,
    title: task.title,
    requiredRoles: task.requiredRoles,
    expectedStatusFlow: task.expectedStatusFlow,
    prompt: task.prompt
  }))
  const steps: RealTerminalHarnessDryRunPlan['steps'] = [
    {
      id: 'create-benchmark-isolation',
      category: 'isolation',
      description: 'Create a disposable benchmark workspace, namespace, CODORQ_DIR, and SQLite store.',
      willSpawn: false,
      metrics: []
    },
    {
      id: 'plan-tmux-session',
      category: 'tmux',
      description: 'Plan tmux session/window/pane layout and expected pane titles without creating panes.',
      willSpawn: false,
      metrics: ['pane_ids', 'title_changes']
    },
    {
      id: 'plan-agent-launch',
      category: 'agent',
      description: 'Plan one lead plus non-lead implementation/review/QA agents without launching CLIs.',
      willSpawn: false,
      metrics: ['channel_state_updates', 'checkin_latency_ms']
    },
    {
      id: 'seed-synthetic-work',
      category: 'task',
      description: 'Plan synthetic tasks that must move through dev, review, and QA stage gates.',
      willSpawn: false,
      metrics: ['task_transition_latency_ms', 'review_routing_latency_ms', 'qa_routing_latency_ms', 'sod_fallbacks']
    }
  ]
  if (scenario.pauseResume) {
    steps.push(
      {
        id: 'simulate-operator-pause',
        category: 'observation',
        description: 'Plan a bounded operator pause long enough for selected live agents to become stale.',
        willSpawn: false,
        metrics: ['channel_state_updates', 'checkin_latency_ms', 'operator_interventions']
      },
      {
        id: 'resume-stale-agents',
        category: 'agent',
        description: 'Plan the operator resume mode and required stale-agent check-ins without launching or rebinding panes.',
        willSpawn: false,
        metrics: ['wake_attempts', 'prompt_delivery', 'enter_submission', 'stale_rebinds', 'operator_interventions']
      },
      {
        id: 'verify-pause-resume-signals',
        category: 'report',
        description: 'Evaluate declared pause/resume pass/fail signals and classify failures by runtime mechanics, agent behavior, or instruction skill.',
        willSpawn: false,
        metrics: ['lead_interventions', 'handoff_integrity']
      }
    )
  }
  steps.push(
    {
      id: 'observe-terminal-delivery',
      category: 'observation',
      description: 'Plan observation of wake delivery, prompt delivery, Enter submission, and channel-state updates.',
      willSpawn: false,
      metrics: ['wake_attempts', 'prompt_delivery', 'enter_submission']
    },
    {
      id: 'classify-results',
      category: 'report',
      description: 'Report runtime mechanics, agent behavior, and instruction/skill failures separately.',
      willSpawn: false,
      metrics: ['lead_interventions', 'handoff_integrity', 'operator_interventions', 'sod_fallbacks', 'stale_rebinds']
    }
  )

  const plan: RealTerminalHarnessDryRunPlan = {
    schemaVersion: REAL_TERMINAL_HARNESS_SCHEMA_VERSION,
    scenario,
    mode: 'real_terminal_dry_run',
    dryRun: true,
    noSpawn: true,
    tmuxSessionName: scenario.tmux.sessionName,
    participants,
    syntheticTasks,
    ...(scenario.pauseResume ? { pauseResume: scenario.pauseResume } : {}),
    steps,
    metricCatalog,
    emptyMetricsReport: createEmptyRealTerminalHarnessMetricsReport(scenario.id, metricCatalog),
    safety: {
      touchesProductionState: false,
      spawnsTmuxSession: false,
      spawnsAgents: false,
      requiresBenchmarkIsolation: true
    }
  }

  return RealTerminalHarnessDryRunPlanSchema.parse(plan)
}

export function createEmptyRealTerminalHarnessMetricsReport(
  scenarioId: string,
  metricCatalog: RealTerminalHarnessMetricDefinition[] = REAL_TERMINAL_HARNESS_METRIC_CATALOG
): RealTerminalHarnessMetricsReport {
  const comparable = metricCatalog
    .filter((metric) => metric.comparableToFakeSimulation)
    .map((metric) => metric.id)
  const notComparable = metricCatalog
    .filter((metric) => !metric.comparableToFakeSimulation)
    .map((metric) => metric.id)
  return RealTerminalHarnessMetricsReportSchema.parse({
    schemaVersion: REAL_TERMINAL_HARNESS_SCHEMA_VERSION,
    scenarioId,
    mode: 'real_terminal_dry_run',
    dryRun: true,
    noSpawn: true,
    comparability: {
      comparableToFakeSimulation: comparable,
      notComparableToFakeSimulation: notComparable,
      notes: [
        'Wake attempt, lead intervention, SoD fallback, and stale rebind counts can be compared to fake-agent runs.',
        'Operator interventions have no operator-side counterpart in the fake runner and must never be reported as a fake-vs-real delta.',
        'Wall-clock latency, prompt delivery, Enter submission, pane ids, title changes, and LLM behavior are not deterministic and must not be compared as fake-runner KPI regressions.'
      ]
    }
  })
}

export function createDevReviewQaRealTerminalHarnessScenario(): RealTerminalHarnessScenario {
  return parseRealTerminalHarnessScenario({
    id: 'real-terminal-dev-review-qa-dry-run',
    title: 'Real terminal dry-run: dev review QA handoff',
    tmux: {
      sessionName: 'codorq-sim-real-terminal',
      windowName: 'dev-review-qa'
    },
    agents: [
      {
        id: 'lead-1',
        family: 'codex',
        model: 'codex-cli',
        roles: ['lead'],
        displayName: 'cx-sim-lead',
        startupPrompt: 'Run workspace_my_work, coordinate the synthetic dev -> review -> QA handoff, and do not touch production workspaces.'
      },
      {
        id: 'dev-1',
        family: 'codex',
        model: 'codex-cli',
        roles: ['dev', 'backend_dev'],
        displayName: 'cx-sim-dev',
        startupPrompt: 'Run workspace_my_work, implement only the assigned synthetic task, and route it to ready_for_review with evidence.'
      },
      {
        id: 'stage-1',
        family: 'codex',
        model: 'codex-cli',
        roles: ['reviewer', 'qa'],
        displayName: 'cx-sim-stage',
        startupPrompt: 'Run workspace_my_work, review synthetic work, then QA it after review passes.'
      }
    ],
    tasks: [
      {
        id: 'synthetic-api-handoff',
        title: 'Synthetic API handoff task',
        priority: 1,
        complexity: 2,
        requiredRoles: ['backend_dev'],
        prompt: 'Implement a synthetic API change in the isolated benchmark workspace, then hand it through review and QA.',
        acceptanceCriteria: [
          'Implementation changes only benchmark-created files.',
          'Review records either findings or routes to QA.',
          'QA records an explicit pass or fail with executed checks.'
        ],
        testPlan: [
          'Run the synthetic focused test created by the benchmark.',
          'Record review and QA evidence in the benchmark task metadata.'
        ]
      }
    ]
  })
}

export function createStaleResumeQaRealTerminalHarnessScenario(): RealTerminalHarnessScenario {
  return parseRealTerminalHarnessScenario({
    id: 'real-terminal-stale-resume-qa-dry-run',
    title: 'Real terminal dry-run: stale QA resume after operator pause',
    tmux: {
      sessionName: 'codorq-sim-stale-resume-qa',
      windowName: 'stale-resume-qa'
    },
    observation: {
      pollIntervalMs: 1000,
      maxDurationMs: 45 * 60 * 1000,
      captureTranscripts: true
    },
    agents: [
      {
        id: 'lead-1',
        family: 'codex',
        model: 'codex-cli',
        roles: ['lead'],
        displayName: 'cx-sim-lead',
        startupPrompt: 'Run workspace_my_work, coordinate stale QA recovery, and keep all actions inside the isolated benchmark workspace.'
      },
      {
        id: 'dev-1',
        family: 'codex',
        model: 'codex-cli',
        roles: ['dev', 'backend_dev'],
        displayName: 'cx-sim-dev',
        startupPrompt: 'Run workspace_my_work, implement the synthetic QA-resume task, and route it to ready_for_review with evidence.'
      },
      {
        id: 'reviewer-1',
        family: 'codex',
        model: 'codex-cli',
        roles: ['reviewer'],
        displayName: 'cx-sim-reviewer',
        startupPrompt: 'Run workspace_my_work, review the synthetic task, and route it to ready_for_qa only with durable review evidence.'
      },
      {
        id: 'qa-1',
        family: 'codex',
        model: 'codex-cli',
        roles: ['qa'],
        displayName: 'cx-sim-qa',
        startupPrompt: 'After operator resume, run workspace_my_work, claim the synthetic QA task, record qa_result_add evidence, and route it to done only on pass.'
      }
    ],
    tasks: [
      {
        id: 'synthetic-stale-resume-qa',
        title: 'Synthetic stale/resume QA task',
        priority: 1,
        complexity: 2,
        requiredRoles: ['backend_dev'],
        prompt: 'Implement a synthetic isolated change, hand it through review, pause before QA, then verify QA resumes after the operator wake.',
        acceptanceCriteria: [
          'Implementation changes only benchmark-created files in the isolated workspace.',
          'Review records durable evidence before the task reaches ready_for_qa.',
          'After the pause, QA resumes from workspace_my_work and records qa_result_add evidence before done.'
        ],
        testPlan: [
          'Run the benchmark-created focused test before review.',
          'During resume, capture workspace_my_work, task_update, and qa_result_add evidence in the result bundle.'
        ],
        expectedStatusFlow: [
          'ready',
          'in_progress',
          'ready_for_review',
          'review_in_progress',
          'ready_for_qa',
          'qa_in_progress',
          'done'
        ]
      }
    ],
    pauseResume: {
      description: 'Pause after review routes the synthetic task to ready_for_qa; let the QA pane become stale, then resume through the lead and verify QA completion without duplicate identities or wrong-role claims.',
      pauseDurationMs: 15 * 60 * 1000,
      resumeMode: 'lead_only',
      staleAgentIds: ['qa-1'],
      setup: [
        'Create benchmark isolation with disposable CODORQ_DIR, namespace, workspace id, and SQLite store.',
        'Launch the future live executor only in a dedicated benchmark tmux session, never the operator workspace session.',
        'Drive the synthetic task to ready_for_qa, then stop wake/check-in delivery long enough for qa-1 to exceed configured liveness TTLs.'
      ],
      expectedStateTransitions: [
        {
          taskId: 'synthetic-stale-resume-qa',
          from: 'ready_for_qa',
          to: 'qa_in_progress',
          signal: 'qa-1 resumes through workspace_my_work after the operator wake and claims the QA stage.'
        },
        {
          taskId: 'synthetic-stale-resume-qa',
          from: 'qa_in_progress',
          to: 'done',
          signal: 'qa-1 records qa_result_add evidence before routing the synthetic task to done.'
        },
        {
          agentId: 'qa-1',
          from: 'stale',
          to: 'live',
          signal: 'session_start or session_heartbeat restores the QA runtime identity without minting a sibling agent.'
        }
      ],
      requiredRuntimeHooks: [
        'benchmark_isolation',
        'session_start',
        'session_heartbeat',
        'channel_state_snapshot',
        'workspace_my_work',
        'workspace_agent_prompt',
        'task_update',
        'qa_result_add',
        'metrics_report'
      ],
      passFailSignals: [
        {
          kind: 'pass',
          signal: 'Exactly one qa-1 identity is live after resume and the synthetic task reaches done with a QA result.'
        },
        {
          kind: 'pass',
          signal: 'Lead-only resume wakes or routes QA without assigning QA work to dev or reviewer agents.'
        },
        {
          kind: 'fail',
          signal: 'A duplicate QA identity appears, the task remains ready_for_qa past the latency budget, or done is reached without qa_result_add evidence.'
        }
      ]
    }
  })
}

function defaultDisplayName(agentId: string, roles: AgentRole[]): string {
  if (roles.includes('lead')) return `sim-lead-${agentId}`
  if (roles.includes('qa')) return `sim-qa-${agentId}`
  if (roles.includes('reviewer')) return `sim-review-${agentId}`
  return `sim-dev-${agentId}`
}
