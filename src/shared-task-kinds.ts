export const TASK_KINDS = [
  'development',
  'bugfix',
  'refactor',
  'testing',
  'docs',
  'ops',
  'release_coordination',
  'pr_review',
  'doc_review',
  'plan_prep',
  'plan_review',
  'qa_strategy',
  'spec_prep',
  'approval',
  'qa_validation',
  'research',
  'coordination'
] as const

export type TaskKind = (typeof TASK_KINDS)[number]

export const DELIVERY_TASK_KINDS = [
  'development',
  'bugfix',
  'refactor',
  'testing',
  'docs',
  'ops',
  'release_coordination'
] as const satisfies readonly TaskKind[]

export const REVIEW_TASK_KINDS = [
  'pr_review',
  'doc_review'
] as const satisfies readonly TaskKind[]

export const ANALYSIS_TASK_KINDS = [
  'plan_prep',
  'plan_review',
  'qa_strategy',
  'spec_prep',
  'research',
  'coordination'
] as const satisfies readonly TaskKind[]

export const PLANNING_PREREQUISITE_TASK_KINDS = [
  'plan_prep',
  'plan_review',
  'qa_strategy',
  'spec_prep'
] as const satisfies readonly TaskKind[]

export function isTaskKind(value: unknown): value is TaskKind {
  return typeof value === 'string' && TASK_KINDS.includes(value as TaskKind)
}

export function normalizeTaskKind(value: unknown, fallback: TaskKind = 'development'): TaskKind {
  return isTaskKind(value) ? value : fallback
}

export function inferWorkflowFromTaskKind(value: unknown): 'delivery' | 'review' | 'analysis' {
  const kind = normalizeTaskKind(value)
  if ((REVIEW_TASK_KINDS as readonly string[]).includes(kind)) return 'review'
  if ((ANALYSIS_TASK_KINDS as readonly string[]).includes(kind)) return 'analysis'
  return 'delivery'
}

export function isPlanningPrerequisiteTaskKind(value: unknown): boolean {
  return isTaskKind(value) && (PLANNING_PREREQUISITE_TASK_KINDS as readonly string[]).includes(value)
}

export const LIVING_BRIEF_TEMPLATE = `
## Context
<!-- Why are we doing this? Background and goals. -->

## Current Plan
<!-- High-level steps to reach completion. -->

## Active Workstreams
<!-- What is happening right now? Which agents are on which tasks? -->

## Recent Decisions
<!-- Key technical or process choices made during delivery. -->

## Risks & Blockers
<!-- Known obstacles and how we are mitigating them. -->

## Progress
<!-- Concise summary of status vs. target. -->
`.trim()

export interface TaskKindTemplate {
  acceptanceCriteria: string
  testPlan: string
  summaryDescription: string
}

export const TASK_KIND_TEMPLATES: Partial<Record<TaskKind, TaskKindTemplate>> = {
  development: {
    acceptanceCriteria: '- Feature works as specified\n- No regressions in existing functionality\n- Code passes typecheck and build',
    testPlan: '- Run typecheck and build\n- Test the golden path manually\n- Verify edge cases',
    summaryDescription: '**Goal:** [Describe the feature or component to be built]\n**Context:** [Why is this needed?]\n**Expected Output:** A working implementation, fully tested and integrated.'
  },
  bugfix: {
    acceptanceCriteria: '- Root cause identified and fixed\n- Bug no longer reproducible\n- No regressions introduced',
    testPlan: '- Reproduce the bug before the fix\n- Verify the fix resolves the issue\n- Run existing tests',
    summaryDescription: '**Issue:** [Describe the bug, linking to issue if available]\n**Reproduction:** [Steps to reproduce the bug]\n**Expected Output:** Root cause identified and fixed, with tests preventing regression.'
  },
  refactor: {
    acceptanceCriteria: '- Behavior unchanged\n- Code is cleaner or better structured\n- All existing tests pass',
    testPlan: '- Run full test suite before and after\n- Verify no behavior changes',
    summaryDescription: '**Target:** [Describe the component or module to refactor]\n**Reason:** [Why refactor? e.g., tech debt, performance]\n**Expected Output:** Cleaner code with preserved functionality.'
  },
  docs: {
    acceptanceCriteria: '- Documentation is accurate and complete\n- Examples and references are current\n- Changelog or release notes are updated when relevant',
    testPlan: '- Cross-check documentation against implementation\n- Verify links, commands, and examples\n- Run docs-specific checks if available',
    summaryDescription: '**Target:** [Which docs, guides, tutorials, skills, templates, release notes, or terminology need work?]\n**Scope:** [What should change and what should stay out of scope?]\n**Expected Output:** Documentation-ready changes routed to `docs_dev` when available.'
  },
  pr_review: {
    acceptanceCriteria: '- All changes reviewed against acceptance criteria\n- Structured findings created for issues\n- Clear pass/fail verdict with evidence',
    testPlan: '- Read every changed file\n- Verify acceptance criteria are met\n- Check for regressions and edge cases',
    summaryDescription: '**PR Link:** [Insert Link Here]\n**Scope:** [Describe what is being reviewed]\n**Focus Areas:** [e.g., security, performance, architecture]\n**Expected Output:** Structured review findings and a clear pass/fail verdict.'
  },
  doc_review: {
    acceptanceCriteria: '- Documentation is accurate and complete\n- Examples work as shown\n- No stale references',
    testPlan: '- Cross-reference docs with actual code\n- Verify all examples\n- Check for broken links',
    summaryDescription: '**Target:** [Which docs to review?]\n**Scope:** [What aspects to check? e.g., API reference, tutorials]\n**Expected Output:** Verified documentation or findings detailing inaccuracies.'
  },
  testing: {
    acceptanceCriteria: '- Tests cover the specified scenarios\n- All tests pass\n- No flaky tests introduced',
    testPlan: '- Run the new tests\n- Verify coverage of specified scenarios\n- Check for flakiness with repeated runs',
    summaryDescription: '**Target:** [Which component or flow needs tests?]\n**Scenarios:** [List critical paths to cover]\n**Expected Output:** Comprehensive test suite additions.'
  },
  research: {
    acceptanceCriteria: '- Research question answered with evidence\n- Findings documented durably\n- Actionable recommendations provided',
    testPlan: '- Verify findings against source material\n- Cross-reference with existing knowledge',
    summaryDescription: '**Topic:** [What are we researching?]\n**Questions:**\n- [Question 1]\n- [Question 2]\n**Expected Output:** A durable summary of findings and actionable recommendations.'
  },
  plan_prep: {
    acceptanceCriteria: '- Plan covers all requirements\n- Tasks are small and verifiable\n- Dependencies identified',
    testPlan: '- Review plan completeness\n- Verify task granularity\n- Check dependency graph for gaps',
    summaryDescription: '**Goal:** [What are we planning for?]\n**Constraints:** [Any technical or timeline constraints?]\n**Expected Output:** An implementation plan with structured tasks, acceptance criteria, and dependencies.'
  },
  qa_validation: {
    acceptanceCriteria: '- All acceptance criteria verified\n- QA result recorded with evidence\n- Clear pass/fail verdict',
    testPlan: '- Execute each acceptance criterion check\n- Record evidence for each\n- Flag any failures with context',
    summaryDescription: '**Target:** [What feature or fix is being validated?]\n**Scope:** [What environments or edges cases to check?]\n**Expected Output:** A structured QA result with clear evidence.'
  }
}

export function getTaskKindTemplate(kind: unknown): TaskKindTemplate {
  const normalized = normalizeTaskKind(kind)
  return TASK_KIND_TEMPLATES[normalized] || TASK_KIND_TEMPLATES.development!
}
