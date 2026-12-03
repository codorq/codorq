# Task completion and delivery

Independent review and QA are the default. A [verified explicit task-stage exception](TOOLS_REFERENCE.md#explicit-task-stage-sod-exception) may authorize the named actor for the current candidate despite known participation conflicts. The resulting review/QA remains labelled as using an exception, never independent verification. A review grant does not authorize QA. Current-round QA results, accepted-result references, candidate freezes, integration and delivery gates remain required. `non_git` work without a candidate commit cannot use this candidate-scoped exception.

Choose a task's final destination before execution. The destination determines what happens after the required QA pass; the runtime does not infer it from whether the result is code, documentation, or a report.

## Local or non-repository result

Use `completionPolicy: "non_git"` when the accepted result stays outside a repository. This includes research, an investigation report, a generated local artifact, or code whose agreed destination is local. A valid current-round QA PASS and an accepted result reference for the same task let QA move `qa_in_progress -> done`. The result reference names the QA result or accepted finding. No integration, push, CI, deployment, or package receipt is invented for this path.

The lead or an authorized operator sets this policy. The implementer and QA agent cannot choose it to bypass repository delivery. If the destination is unclear, leave the policy unset and ask the lead before execution.

## Repository delivery

Use `completionPolicy: "git"` for work whose accepted result belongs in a repository. Before QA, the lead or authorized operator sets `deliveryPolicy: { repository: "workspace", targetRef, requires }`. The repository is the task workspace's configured repository; `requires` is an ordered list of `push`, `ci`, `deploy`, and `package` receipts. The default requires push then CI on `refs/heads/main`. Record actual semantic prerequisites as task dependency edges. The task detail projects these existing fields into an integration plan with destination, current owner, QA-accepted candidate, next step, receipts, and blocker; it does not create a second mutable plan.

A current-round QA PASS moves the task to `tested` and freezes the candidate. The original developer is the default integration owner; the lead can assign another eligible developer. The owner prepares local integration commits and checks on the serial integration lane, using the accepted SHA and recording the required evidence. Independent preparation may proceed in parallel, but only one owner writes a shared target branch at a time. The lead verifies final evidence and closes the task at `done` only when the selected gates pass. Task detail labels delivery receipts as recorded evidence; only the separate runtime-verified `sourceIntegration` record proves target inclusion when recorded. When the runtime has no repository access, or an external system integrated the work, the lead closes from reported evidence (`integration.verification` with `mode: "reported"`, the reporter, the time and PR or pipeline references). Task detail and the release report label such evidence as reported, with who reported and who recorded it, never as repository-verified. Target inclusion is distinct from push, CI, build, install, or live delivery.

Before any remote push, follow the workspace's configured delivery plan and actual authorizations. Preparing local commits and checks or reaching `tested` does not itself authorize a push. Independent acceptance and any explicit operator permissions remain in force.

A genuine current-round QA PASS can move Git work to `tested` even when the historical implementer is paused or its family is disabled in the workspace. Completion preserves source, reviewer and QA attribution. An explicit eligible delivery assignee or assignment clear takes precedence; otherwise an eligible live integration owner or implementer receives delivery work. If neither is eligible, delivery remains unassigned for lead routing. Disabled families still receive no new claims or automated wakes.

Local-only Git integration is valid when the agreed destination is a local target branch. Set the actual target ref and `deliveryPolicy.requires: []` (or include only gates that are genuinely required). This removes push, CI, deployment, and package receipts from the policy; it does not remove review, QA, the accepted candidate, the serial integration lane, or verification that the target branch contains the accepted commit.

## Planning and operator UI

Set the destination in the task create or edit form before work begins. Task detail shows the recorded destination, what QA will do, and any delivery gates still required. The policy information dialog describes the existing status and evidence contract.

Changing a destination after work starts is a lead decision. Do not rewrite historical `done` tasks or invent another completion status. Use the current `completionPolicy`, `deliveryPolicy`, `nonGitResultRef`, QA result, and delivery receipt fields.

For the durable MCP contract and exact transition requirements, see [Delivery completion contract](TOOLS_REFERENCE.md#delivery-completion-contract). The UI and the runtime share the same distinction: final destination, not artifact kind.
