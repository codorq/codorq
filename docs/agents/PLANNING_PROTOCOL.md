# Collaborative Planning Protocol

Use this protocol when the operator asks the lead to prepare a plan, and planning must include at least one additional agent.

## Goal

Produce one aligned plan draft in markdown first, then translate it into executable Codorq tasks only after cross-agent alignment.

## Scope

Apply this protocol to:
- multi-step delivery planning
- architectural or migration planning
- cross-repo or cross-team rollout planning
- any plan with non-trivial risk, sequencing, or approvals

## Roles

- Lead: owns orchestration, conflict resolution, and final plan lock.
- Planner A (required): proposes implementation approach and dependency graph.
- Planner B (required): challenges assumptions, identifies risks, rollout constraints, and rollback shape.
- Optional Planner C: QA/test strategy and release validation depth.

Minimum participation is lead + 1 supporting planner.

## Workflow

1. Create one parent planning task.
- `kind: planning`
- include objective, constraints, out-of-scope, deadline, and decision owner

2. Create child planning tasks with explicit split.
- `Plan-A`: architecture, slices, dependencies
- `Plan-B`: risk, rollback, operations
- optional `Plan-C`: QA strategy and acceptance gates

3. Produce one shared plan draft in repo markdown.
- path: `docs/plans/PLAN_<topic>_draft.md`
- all planners contribute to the same draft
- each major decision must include: `Context`, `Options`, `Decision`, `Why`, `Risk`

4. Run review alignment before execution decomposition.
- move plan task to `review_in_progress`
- reviewers validate consistency, sequencing, and testability
- unresolved conflicts are logged in the draft under `Open Questions`

5. Lock Plan v1.
- lead resolves final conflicts
- mark draft section `Plan Status: Locked v1`
- move planning task to `ready_for_qa` only when task decomposition is complete

6. Convert plan to executable tasks.
- create implementation/review/QA tasks with dependencies
- each task must include acceptance criteria + test plan
- only after this step can execution tasks move to `ready`

## Required Gates

- No execution tasks are released before `Plan Status: Locked v1`.
- Each planner must provide at least one explicit risk/tradeoff statement.
- If consensus is not reached by deadline, lead decides and records rationale in the draft.
- SLA gate times are **latest-by limits** (maximum window), not mandatory wait times. If prerequisites are complete earlier, proceed immediately.

## Durable Outputs

- Parent planning task with status history.
- Child planning tasks for each planner.
- Shared draft markdown (`docs/plans/...`).
- Task graph derived from locked plan.
- Key decisions captured via `save_lesson` (category: `decision`) when reusable.

## Anti-Patterns

- Planning only in chat/channel with no task updates.
- Creating execution tasks before plan lock.
- Keeping separate private drafts with no merged result.
- Marking planning done without dependency-aware task decomposition.
