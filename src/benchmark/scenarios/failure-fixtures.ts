import { z } from 'zod'

import {
  SimulationScenarioSchema,
  type SimulationScenario
} from '../simulation.js'
import { createStageBacklogWakeRegressionScenario } from './stage-backlog-wake.js'

const NumericExpectationSchema = z.union([
  z.number(),
  z.object({
    min: z.number().optional(),
    max: z.number().optional(),
    exact: z.number().optional()
  }).refine((value) =>
    value.min !== undefined ||
    value.max !== undefined ||
    value.exact !== undefined,
  'numeric expectation must include min, max, or exact')
])

const ExpectedKpiSchema = z.object({
  completed: z.boolean(),
  stalled: z.boolean(),
  tasksCompleted: NumericExpectationSchema,
  stalledStageCount: NumericExpectationSchema,
  idleAgentMinutes: NumericExpectationSchema,
  wakeAttempts: NumericExpectationSchema.optional(),
  wakeRefusals: NumericExpectationSchema.optional(),
  wakeSkips: NumericExpectationSchema.optional(),
  leadWakeCount: NumericExpectationSchema.optional(),
  noAssignmentCount: NumericExpectationSchema.optional(),
  leadActionReasons: z.record(z.string(), z.number()).optional()
})

const ExpectedEventSchema = z.object({
  type: z.string().min(1),
  at: z.number().min(0).optional(),
  taskId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  fromStatus: z.string().min(1).optional(),
  toStatus: z.string().min(1).optional(),
  reason: z.string().min(1).optional()
})

const WakePolicySchema = z.object({
  mode: z.enum([
    'stage_backlog_disabled',
    'stage_backlog_enabled',
    'operator_wake_all',
    'operator_wake_lead_only'
  ]),
  stageBacklogWakesEnabled: z.boolean().optional(),
  acceleratedTime: z.object({
    staleAfterMs: z.number().int().min(1),
    operatorWakeAtMs: z.number().int().min(1),
    tickMs: z.number().int().min(1)
  }).optional()
})

export const RuntimeFailureFixtureSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  productionFailure: z.enum([
    'stage_backlog_stall',
    'stage_backlog_recovery',
    'stale_return_recovery'
  ]),
  runnerMode: z.literal('fake-runner-fixture'),
  scenario: SimulationScenarioSchema,
  wakePolicy: WakePolicySchema,
  expectedEventSequence: z.array(ExpectedEventSchema).min(1),
  expectedKpis: ExpectedKpiSchema,
  notes: z.array(z.string().min(1)).min(1),
  integrationTodos: z.array(z.string().min(1)).default([])
})

export type RuntimeFailureFixture = z.infer<typeof RuntimeFailureFixtureSchema>
export type RuntimeFailureFixtureId =
  | 'stage-backlog-stall'
  | 'stage-backlog-recovery'
  | 'stale-return-wake-all'
  | 'stale-return-wake-lead-only'

export function createStageBacklogStallFixture(): RuntimeFailureFixture {
  return RuntimeFailureFixtureSchema.parse({
    id: 'stage-backlog-stall',
    title: 'Stage backlog stalls while reviewer and QA agents are idle',
    productionFailure: 'stage_backlog_stall',
    runnerMode: 'fake-runner-fixture',
    scenario: createStageBacklogWakeRegressionScenario({ stageBacklogWakesEnabled: false }),
    wakePolicy: {
      mode: 'stage_backlog_disabled',
      stageBacklogWakesEnabled: false
    },
    expectedEventSequence: [
      { type: 'wake_attempted', at: 0, taskId: 'stage-backlog-api', agentId: 'dev-1', fromStatus: 'ready', reason: 'ok' },
      { type: 'task_claimed', at: 0, taskId: 'stage-backlog-api', agentId: 'dev-1', fromStatus: 'ready', toStatus: 'in_progress' },
      { type: 'agent_idle', at: 0, agentId: 'reviewer-1', reason: 'no_active_work' },
      { type: 'agent_idle', at: 0, agentId: 'qa-1', reason: 'no_active_work' },
      { type: 'task_completed', at: 3, taskId: 'stage-backlog-api', agentId: 'dev-1', fromStatus: 'in_progress', toStatus: 'ready_for_review' },
      { type: 'simulation_stalled', at: 3, reason: 'No runnable tasks and no active work.' }
    ],
    expectedKpis: {
      completed: false,
      stalled: true,
      tasksCompleted: 0,
      stalledStageCount: 1,
      idleAgentMinutes: 9,
      wakeAttempts: 1,
      wakeRefusals: 0,
      wakeSkips: 0,
      leadWakeCount: 0,
      noAssignmentCount: 0
    },
    notes: [
      'This is an in-memory fake-runner fixture. It models the production failure where stage queues were not considered wakeable, so ready_for_review work sat while reviewer and QA agents were idle.',
      'Real-terminal benchmarks should keep the same tasks and roles but replace fake agent selection with terminal delivery, pane binding, and actual workspace_agent_prompt evidence.'
    ],
    integrationTodos: [
      'Runner core should assert that stage backlog statuses are skipped when stageBacklogWakesEnabled=false.',
      'Runner core should preserve idle-agent events so the regression can detect idle reviewer/QA capacity during the stall.'
    ]
  })
}

export function createStageBacklogRecoveryFixture(): RuntimeFailureFixture {
  return RuntimeFailureFixtureSchema.parse({
    id: 'stage-backlog-recovery',
    title: 'Stage backlog is claimed after stage wake policy is enabled',
    productionFailure: 'stage_backlog_recovery',
    runnerMode: 'fake-runner-fixture',
    scenario: createStageBacklogWakeRegressionScenario({ stageBacklogWakesEnabled: true }),
    wakePolicy: {
      mode: 'stage_backlog_enabled',
      stageBacklogWakesEnabled: true
    },
    expectedEventSequence: [
      { type: 'task_claimed', taskId: 'stage-backlog-api', agentId: 'dev-1', fromStatus: 'ready', toStatus: 'in_progress' },
      { type: 'task_completed', taskId: 'stage-backlog-api', fromStatus: 'in_progress', toStatus: 'ready_for_review' },
      { type: 'task_claimed', taskId: 'stage-backlog-api', agentId: 'reviewer-1', fromStatus: 'ready_for_review', toStatus: 'review_in_progress' },
      { type: 'task_completed', taskId: 'stage-backlog-api', fromStatus: 'review_in_progress', toStatus: 'ready_for_qa' },
      { type: 'task_claimed', taskId: 'stage-backlog-api', agentId: 'qa-1', fromStatus: 'ready_for_qa', toStatus: 'qa_in_progress' },
      { type: 'task_done', taskId: 'stage-backlog-api', agentId: 'qa-1', fromStatus: 'qa_in_progress', toStatus: 'done' }
    ],
    expectedKpis: {
      completed: true,
      stalled: false,
      tasksCompleted: 2,
      stalledStageCount: 0,
      idleAgentMinutes: { min: 1 },
      wakeAttempts: { min: 6 },
      wakeRefusals: 0,
      wakeSkips: 0,
      leadWakeCount: 0,
      noAssignmentCount: 0
    },
    notes: [
      'This fixture is the fake-runner counterpart to the stall case. It keeps the same agents and tasks, changing only the stage wake policy.',
      'The expected sequence requires stage claims by reviewer and QA agents without SoD fallback.'
    ],
    integrationTodos: [
      'Runner core should compare the stall and recovery fixtures to catch regressions where ready_for_review or ready_for_qa are silently omitted from wake scans.'
    ]
  })
}

export function createStaleReturnRecoveryFixture(
  mode: 'wake_all' | 'wake_lead_only'
): RuntimeFailureFixture {
  const wakeAll = mode === 'wake_all'
  return RuntimeFailureFixtureSchema.parse({
    id: wakeAll ? 'stale-return-wake-all' : 'stale-return-wake-lead-only',
    title: wakeAll
      ? 'Stale agents return after operator wake-all'
      : 'Stale agents return after operator wake-lead-only',
    productionFailure: 'stale_return_recovery',
    runnerMode: 'fake-runner-fixture',
    scenario: staleReturnScenario(wakeAll ? 'wake-all' : 'wake-lead-only'),
    wakePolicy: {
      mode: wakeAll ? 'operator_wake_all' : 'operator_wake_lead_only',
      acceleratedTime: {
        staleAfterMs: 60_000,
        operatorWakeAtMs: 90_000,
        tickMs: 5_000
      }
    },
    expectedEventSequence: [
      { type: 'agent_idle', at: 0, agentId: 'lead-1', reason: 'no_active_work' },
      { type: 'agent_idle', at: 0, agentId: 'dev-1', reason: 'no_active_work' },
      { type: 'agent_idle', at: 0, agentId: 'reviewer-1', reason: 'no_active_work' },
      { type: 'agent_stale', at: 60_000, agentId: 'dev-1', reason: 'heartbeat_ttl_elapsed' },
      { type: 'agent_stale', at: 60_000, agentId: 'reviewer-1', reason: 'heartbeat_ttl_elapsed' },
      {
        type: wakeAll ? 'operator_wake_all' : 'operator_wake_lead_only',
        at: 90_000,
        agentId: wakeAll ? undefined : 'lead-1',
        reason: 'operator_requested_recovery'
      },
      {
        type: wakeAll ? 'agent_returned' : 'lead_wake_requested',
        at: 95_000,
        agentId: wakeAll ? 'dev-1' : 'lead-1',
        reason: wakeAll ? 'wake_all_delivery' : 'lead_triage'
      },
      {
        type: wakeAll ? 'task_claimed' : 'lead_checkpoint_created',
        at: 100_000,
        taskId: wakeAll ? 'stale-return-api' : 'stale-return-lead-checkpoint',
        agentId: wakeAll ? 'dev-1' : 'lead-1',
        reason: wakeAll ? 'returned_agent_claimed' : 'lead_only_recovery_needs_split'
      }
    ],
    expectedKpis: {
      completed: false,
      stalled: false,
      tasksCompleted: 0,
      stalledStageCount: wakeAll ? 0 : 1,
      idleAgentMinutes: { min: 180_000 },
      wakeAttempts: { min: wakeAll ? 3 : 1 },
      wakeRefusals: { max: 1 },
      wakeSkips: { max: 1 },
      leadWakeCount: wakeAll ? 0 : 1,
      noAssignmentCount: { max: 1 },
      leadActionReasons: wakeAll ? {} : { stale_return_recovery: 1 }
    },
    notes: [
      'This fixture intentionally separates fake-runner semantics from later real-terminal benchmarks. The current in-memory runner can parse the scenario shape but does not yet expire or revive agents by heartbeat TTL.',
      wakeAll
        ? 'Wake-all mode expects the operator action to revive lead, dev, reviewer, and QA panes before role queues resume.'
        : 'Wake-lead-only mode expects only lead to return first; lead should receive an actionable checkpoint instead of pretending worker panes are available.',
      'The accelerated time settings compress the observed long idle/stale window into deterministic 5 second ticks.'
    ],
    integrationTodos: [
      'Runner core should add fake liveness state transitions for agent_stale and agent_returned events.',
      'Real-terminal benchmark wiring should replace agent_returned with terminal binding heartbeat and workspace_agent_prompt delivery evidence.',
      'Wake-lead-only mode should verify that worker queues remain protected until lead routes or wakes agents explicitly.'
    ]
  })
}

export function createRuntimeFailureFixtures(): RuntimeFailureFixture[] {
  return [
    createStageBacklogStallFixture(),
    createStageBacklogRecoveryFixture(),
    createStaleReturnRecoveryFixture('wake_all'),
    createStaleReturnRecoveryFixture('wake_lead_only')
  ]
}

function staleReturnScenario(idSuffix: string): SimulationScenario {
  return {
    id: `stale-return-recovery-${idSuffix}`,
    seed: 20260625,
    agents: [
      { id: 'lead-1', family: 'claude', model: 'fake-lead', roles: ['lead'], tier: 4, maxParallel: 1 },
      { id: 'dev-1', family: 'codex', model: 'fake-dev', roles: ['dev'], tier: 4, maxParallel: 1 },
      { id: 'reviewer-1', family: 'claude', model: 'fake-reviewer', roles: ['reviewer'], tier: 3, maxParallel: 1 },
      { id: 'qa-1', family: 'codex', model: 'fake-qa', roles: ['qa'], tier: 3, maxParallel: 1 }
    ],
    sprints: [
      {
        id: 'stale-return-sprint',
        title: 'Stale return recovery after long idle window',
        tasks: [
          {
            id: 'stale-return-api',
            title: 'Resume API work after agents return from stale state',
            status: 'ready',
            priority: 0,
            complexity: 3,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 15_000, review: 5_000, qa: 5_000, rework: 5_000 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0,
            assignedAgentId: 'dev-1'
          },
          {
            id: 'stale-return-review',
            title: 'Review work stranded by stale reviewer pane',
            status: 'ready_for_review',
            priority: 0,
            complexity: 2,
            requiredRoles: ['dev'],
            dependencies: [],
            estimatedDurations: { implementation: 10_000, review: 5_000, qa: 5_000, rework: 5_000 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0,
            assignedAgentId: 'reviewer-1'
          },
          {
            id: 'stale-return-lead-checkpoint',
            title: 'Lead recovery checkpoint when only lead wakes',
            status: 'ready',
            priority: 0,
            complexity: 1,
            requiredRoles: ['lead'],
            dependencies: [],
            estimatedDurations: { implementation: 5_000, review: 0, qa: 0, rework: 0 },
            failureRates: { implementation: 0, review: 0, qa: 0 },
            reworkLimit: 0,
            assignedAgentId: 'lead-1'
          }
        ]
      }
    ],
    options: {
      allowSodRelaxation: false,
      stageBacklogWakesEnabled: true,
      maxIterations: 1000
    }
  }
}
