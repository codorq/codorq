# Task Initiation Protocol

Use this protocol whenever a new summary task is created in Codorq.

The goal is to avoid three common failure modes:
- the task starts as a vague chat request with no durable source of truth
- planning discussion lives only in terminal history or channel traffic
- a repo markdown file is created too early, before the work actually has a stable shape

## Core Rule

Use this hierarchy:
- summary task in Codorq: operational source of truth
- terminal discussion and workspace channels: live coordination
- repo markdown: final or semi-final artifact only when the work genuinely needs one

Do not invert that order.

## 1. Create The Summary Task First

Every substantial piece of work should begin as a summary task in Codorq.

Agents participating in the workspace should typically be in **Presence Mode** until the work is decomposed and tasks are released into `ready`, at which point they transition to **Execution Mode** to claim and perform the work. See [Family-Specific Guidelines](FAMILY_GUIDELINES.md) for details.

Minimum summary task content:
- clear title
- initial description or spec
- workspace id or delivery scope
- task kind
- initial expected roles or starter roster
- optional external references in metadata, using `primaryRef` for the main ticket or issue this summary task implements
- optional external references in metadata, using `relatedRefs` for additional context, dependency, or background tickets
- keep the reference model system-agnostic so the same summary task shape works with Jira, Linear, GitHub Issues, or other trackers

Good examples:
- `Implement workspace roster flow across UI and API`
- `Review PR #218 for auth migration regressions`
- `Prepare rollout plan for new QA gate`

Bad examples:
- `Fix stuff`
- `Need help with auth`
- a channel message with no task

## 2. Pick The Correct Workflow

Choose the summary-task starter that matches the real work:

- `Start Planning`
  Use for delivery work such as features, bugfixes, refactors, and multi-repo implementation.

- `Start Review`
  Use for `pr_review` and `doc_review`.

- `Start Analysis`
  Use for planning, specification preparation, and research.

Do not start delivery work as review work just to skip planning gates.

## 3. Let The Lead Drive Planning In Terminal Sessions

Planning should happen through the lead and supporting agents in their normal terminal sessions.

For collaborative planning flow (lead + additional planners, shared markdown draft, alignment gate, and conversion to executable tasks), follow **[Collaborative Planning Protocol](PLANNING_PROTOCOL.md)** (and `docs/templates/PLAN_DRAFT_TEMPLATE.md` in the development repository).

That includes:
- interpreting the initial spec
- identifying missing information
- splitting work into planning subtasks
- drafting acceptance criteria
- drafting the test plan
- deciding which roles are needed next

Codorq should not pretend to replace that terminal workflow.

## 4. Use Channels For Live Coordination Only

Use workspace channel topics for:
- quick clarifications
- handovers
- blocker notifications
- “I reviewed this” or “QA failed this” signals

Do not treat channel traffic as the only durable record of planning.

Anything important that changes the real state of work must be reflected back into Codorq:
- task creation
- status transitions
- review findings
- QA results
- plan approval state
- durable lessons and decisions

## 5. Write Structured Planning Output Back To Codorq

The first planning phase should produce structured child tasks, not just a chat summary.

Typical delivery planning package:
- `Prepare implementation plan`
- `Review implementation plan`
- `Define QA strategy`
- `Clarify open spec questions`
- `Approve execution plan`

Typical review package:
- primary review task
- QA validation or secondary review
- synthesis task

Typical analysis package:
- research task
- clarification/spec task

The summary task remains the parent context.
The child tasks hold the actual execution structure.

## 6. Use Repo Markdown Only When It Is A Real Artifact

Do not create a repo markdown file by default at the start of every task.

Create a repo markdown artifact only when it is genuinely needed, for example:
- implementation plan to be reviewed by humans
- rollout plan
- ADR
- open specification document
- migration checklist

If a repo markdown file is created, it should be the result of a planning task, not the substitute for one.

See the **[Storage Policy for Summary-Task Briefs](SUMMARY_TASK_BRIEFS.md)** for detailed rules on where to store temporary execution scratchpads versus persistent canonical artifacts.

## 7. Approval Gate Before Delivery Execution

For delivery work:
- planning tasks must complete first
- plan review must happen
- QA strategy must exist
- human approval should be explicit where required

Only after that should the summary task move to execution readiness and allow implementation tasks to be released.

## 8. Memory Expectations

At task initiation time, capture durable memory only when it is actually reusable:
- major decision
- important clarification
- rule that will matter again
- known risk or recurring failure mode

Prefer structured metadata when writing memory:
- `memoryType`
- `topic`
- `sourceRef`
- `confidence`

Do not dump every planning conversation into durable memory.

## 9. Human Operator Checklist

When starting a new substantial task:
1. Create the summary task.
2. Pick the correct workflow starter.
3. Confirm the lead and expected supporting roles.
4. Let planning happen in terminal sessions and channels.
5. Require the lead to write the structured result back into Codorq.
6. Only create repo markdown if the work truly needs a stable document artifact.
7. Approve the plan before delivery execution is released.

## 10. Short Version

If you remember only one thing:

Start in Codorq, discuss in terminal sessions, signal in channels, and write repo markdown only when it becomes a real deliverable.
