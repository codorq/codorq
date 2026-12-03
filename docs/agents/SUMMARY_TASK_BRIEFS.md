# Storage Policy for Summary-Task Markdown Briefs

Summary-task markdown briefs serve as living documents that sit above child tasks and below top-level architecture docs. Because they vary in lifespan and importance, they must be stored according to whether they are **persistent canonical delivery context** or **temporary execution scratchpads**.

## 1. Temporary Working Briefs (Execution Scratchpads)

When a summary task is short-lived, exploratory, or its brief is only needed to coordinate active agents during a sprint, the brief is considered a temporary working artifact.

- **Location:** `.codorq/briefs/` (or a similarly git-ignored local directory).
- **Naming:** `.codorq/briefs/TASK_ID_OR_SLUG.md` (e.g., `.codorq/briefs/auth-migration.md`).
- **Commit Expectation:** **NEVER committed**. The `.codorq/briefs/` directory must be in `.gitignore`.
- **Cleanup Rule:** Temporary briefs should be deleted or archived locally when the summary task transitions to a terminal state (`done` or `cancelled`).
- **Purpose:** Used for fast read/write coordination, sharing scratchpad notes between Lead and Worker agents, and avoiding repo pollution for routine operational work.

## 2. Persistent Canonical Briefs (Stable Documentation)

When a summary task represents a major architectural shift, a significant feature delivery, an ADR (Architecture Decision Record), or an open specification, the brief must be preserved as canonical history.

- **Location:** `docs/briefs/` or `docs/rfcs/` (committed directly to the repository).
- **Naming:** `docs/briefs/YYYY-MM-DD-task-slug.md` (e.g., `docs/briefs/2026-04-14-auth-migration-plan.md`).
- **Commit Expectation:** **Must be committed** to version control. Updates should be staged and committed alongside the code changes they describe.
- **Cleanup Rule:** Never automatically deleted. They become permanent architectural history.
- **Purpose:** Used for long-term historical context, human operator review, and onboarding future agents to why a major change was made.

## 3. Promotion Policy

A temporary brief **must be promoted** into a persistent canonical brief if:
1. The work expands from a routine task into a major architectural change.
2. The brief contains critical decisions, rationale, or system context that isn't captured in the main architecture docs.
3. The human operator explicitly requests the brief be preserved as an ADR or specification.

**How to promote:**
1. Move the file from `.codorq/briefs/` to `docs/briefs/`.
2. Rename it to match the canonical naming convention (`YYYY-MM-DD-slug.md`).
3. Stage and commit the file to git.
4. Update the summary task metadata or description to link to the new canonical path.

## 4. Distinction Rule

Agents must distinguish between operational work artifacts (temporary) and stable documentation (persistent). 
- If the brief only answers "what are we doing right now?", it is temporary. 
- If the brief answers "why did we build the system this way?", it is persistent.
