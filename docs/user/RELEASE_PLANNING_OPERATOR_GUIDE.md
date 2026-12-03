# Release Planning: Operator Guide

Use **Work → Tasks → Releases** to plan scope, order releases and control what starts.
Check the release's execution mode before moving work into or out of it. The
[execution policy](#execution-policy-what-actually-gates-dispatch) applies when a task
first starts, and the [task completion guide](TASK_COMPLETION_AND_DELIVERY.md) covers
how accepted work is delivered.

## The model in one paragraph

A **release** is an optional, workspace-scoped container for work. A task either belongs
to exactly one release or belongs to none, and "none" is the **Backlog**. Backlog is a
view over unscheduled work, not a real release row, so you never create it, rank it or
close it. Work can be organised as Release → Summary → Task or as Release → Task; there
is no sprint or epic entity, and no new nesting was introduced.

## Backlog

Every task starts in Backlog. On upgrade, every task you already had stays in Backlog:
the migration adds the membership column but performs no backfill, so nothing is
silently swept into a release you did not choose.

Backlog is not a holding pen for blocked work. It is simply the set of tasks nobody has
scheduled yet, and **work in Backlog is executable**. That surprises people, so state it
plainly: a task in no release has no release policy to consult, so the release-wide gate does
not apply. An explicit task hold still applies. Unscheduled work is not frozen work.

Allocating work out of Backlog into a release is therefore a decision that can *stop*
that work dispatching, because the release it lands in has a policy and Backlog did not.
A new release defaults to Hold, so moving tasks into one you just created parks them.
That is usually what you want when planning, and surprising when you were only
tidying — see [Execution policy](#execution-policy-what-actually-gates-dispatch).

## Rank

Releases carry a `rank` that is unique per workspace, smaller meaning earlier. Selecting a
release in the Releases view opens its page, which has keyboard-reachable **Earlier** and
**Later** controls, disabled at the ends.

The Releases view is a URL state: the Tasks tab writes `view=releases` (or `view=triage`) and
`release=<id>`, so a reload or a shared link opens the same view, and switching between Triage
and Releases adds a history entry that Back returns from. The rail on the left is a plain
keyboard list: each release appears once with its version and state, and its `done/total`
and tested counts. Its page carries the target date, the execution mode and the order. A task
opened from it shows a breadcrumb through its real release and summary, each link an exact
scoped URL.

Rank is **ordering for humans**. It is not a dependency, it does not gate anything, and
promoting a release above another does not make either one start or stop. If you want
sequencing that actually constrains work, use task dependencies or the optional
`predecessor_release_id`, and note that even a predecessor does not gate activation.

Reordering submits the whole workspace order at once with the revisions it read. If
someone else reordered in between, your submission is rejected rather than applied over
theirs; reload and redo it.

## Lifecycle state and execution policy are two different things

A release starts in `planned` and also supports `active`, `released` and `cancelled`.
Its stored execution policy controls dispatch. A planned release can start work if its
policy allows it, and an active release can hold new work.

A **new execution claim** — the first `ready → in_progress` on a task — is permitted when
the task's release policy allows it (next section). Everything after that first claim
(review, QA, `changes_required → in_progress`, `qa_failed → in_progress`) is continuation
of running work and remains subject to its own workflow, authority and dependency checks.

Changing state does still move policy, once, as a convenience. When you transition a
release without naming a mode, the transition writes an implied one: `planned`,
`released` and `cancelled` imply Hold (`planning_only`), and `active` implies Open
(`open`). It is written as an explicit audited change, not inferred later, so the stored
policy remains the single source of dispatch truth and may diverge from the state
afterwards. That is the mechanism behind "activating a release makes its work claimable"
— still true by default, but now because activation *sets a policy*, not because
dispatch consults the state.

Three consequences worth internalising:

1. **Assignment does not beat the gate.** There is no exemption for assigned tasks. If
   you assign work in a release whose policy denies it, the assignee still cannot start
   it; the refusal names the reason code for the rule that denied it. The way to start
   held work is to change the policy, not to assign harder.
2. **Leads are gated too.** A lead keeps *seeing* gated tasks in coordination views,
   briefs and idle reports, because visibility is coordination rather than execution. A
   lead starting one is still refused. The only way past is the explicit, event-recorded
   `releaseGateOverride: true`, which requires a lead actor and is recorded as a
   deliberate act rather than a silent exception.
3. **Deactivating gives work back rather than stranding it.** When a release leaves
   `active`, the same transaction clears *scheduler-written* assignments on its `ready`
   tasks and records a `release_gate_unassigned` event. Assignments a lead or operator
   made by hand are deliberately left alone: they stay gated, and they surface in
   `releaseHeld` so you can see exactly what will resume when you open it again.

Activating emits one `release_state_changed` event and a lead-channel message listing the
newly eligible `ready` tasks. **Activation never starts anything by itself** — it only
makes work claimable.

A workspace is meant to have one active release. Activating a second is refused unless
you deliberately pass `allowParallel: true`. Note that this constrains the *lifecycle
state* only: running several releases concurrently no longer requires activating them,
because policy is what dispatches. See
[Running 0.5 and 1.0 at the same time](#running-05-and-10-at-the-same-time).

## Draft, ready and dispatchable are three different questions

People use "ready" to mean all three of these, and the distinction matters because each
one is refused by a different mechanism with a different fix.

**Draft → ready is a validation of the task itself**, and it is not about releases at all.
A task cannot become `ready` until its execution contract is complete: it needs at least
one acceptance criterion, at least one test-plan entry, and at least one of
`ownerAgent`, `requiredRoles` or an assigned agent. The refusal names the missing field.
This is deliberately separate from release policy — a release can be wide Open and a task
still cannot reach `ready` because nobody wrote its acceptance criteria.

**Ready means queued, not running.** A `ready` task is one the scheduler is allowed to
consider. It says nothing about whether anyone can currently start it.

**Dispatchable is the question the scheduler actually asks**, and it is a conjunction:
release policy allows it, its dependencies are satisfied, its status is claimable, a live
agent's roles match, separation of duties permits that agent, the workspace is not paused
or draining, and claim safety is satisfied. Release policy is one term in that
conjunction. When a `ready` task is not moving, work out which term is false before
changing anything — the reason-code table below covers the release term only.

## Execution policy: what actually gates dispatch

Two settings decide whether a task in a release may start. One lives on the release, one
on the task.

**Release execution mode** — the release-wide default:

| Stored value | UI label | Meaning |
| --- | --- | --- |
| `planning_only` | **Hold** | Nothing in this release dispatches. The default for a new release. |
| `selective` | **Selective** | Only tasks individually opted in dispatch. |
| `open` | **Open** | Everything dispatches unless a task opts out. |

**Task release execution** — the per-task override, on the task inspector:

| Stored value | UI label | Meaning |
| --- | --- | --- |
| `inherit` | **Inherit from release** | Follow the release's mode. The default. |
| `allow_early` | **Allow early dispatch** | Opt this one task in. |
| `hold` | **Hold in release** | Opt this one task out. |

The complete matrix, which is decided in exactly one place in the code:

|  | inherit | allow_early | hold |
| --- | --- | --- | --- |
| **Hold** (`planning_only`) | denied | denied | denied |
| **Selective** (`selective`) | denied | **allowed** | denied |
| **Open** (`open`) | **allowed** | **allowed** | denied |

Read the matrix rather than memorising rules, but three properties are worth stating
because they are the ones people get wrong:

- **`hold` always wins.** A task held in an Open release does not dispatch. There is no
  mode that overrides a task-level hold, and a held task outside every release stays out of
  dispatch too. The hold covers every waiting stage: dev rework (`changes_required`,
  `qa_failed`), review, QA and `tested` are not dispatched either. Work already claimed
  continues.
- **`allow_early` is weaker than it looks.** It crosses exactly one gate — the Selective
  one — and nothing else. It does not defeat a release-level Hold, and it does not defeat
  dependencies, status, role matching, separation of duties, a paused or draining
  workspace, family policy or claim safety. Release policy is applied *in addition to*
  all of those, never instead of them, so a task marked Allow early dispatch can still
  sit unstarted for any of a dozen unrelated reasons.
- **Backlog has no release policy.** A task in no release has no release-wide execution gate. An explicit task hold still applies. It
  is not "allowed by policy"; there is no policy to consult. Unscheduled work stays
  executable, which is the same conclusion the Backlog section reaches, now for a
  precise reason.

### Mind the two different "Hold"s

The UI labels release `planning_only` as **Hold** and task `hold` as **Hold in release**.
They are not the same switch and they do not behave the same way:

- **Hold** on a *release* stops new implementation claims in it, including tasks
  marked Allow early dispatch. Already-started work can continue.
- **Hold in release** on a *task* stops that one task, even when the release is Open.

If you are trying to stop one task, use the task setting. If you are trying to stop a
whole release, use the release mode. Reaching for the wrong one is the most likely
operator mistake in this feature, which is why both are named here.

### Effective reasons

When a task cannot dispatch for a release-policy reason, the refusal carries a reason
code rather than a generic failure, and the task inspector shows the same decision inline:

| Reason code | What it means | What to do |
| --- | --- | --- |
| `release_planning_only` | The release is on Hold. | Move the release to Selective or Open. |
| `release_selective_not_opted` | The release is Selective and this task is not opted in. | Mark the task Allow early dispatch, or open the release. |
| `release_task_held` | The task is individually held. | Clear the task's Hold in release. |

A task with no reason code shown is not necessarily dispatchable — it means release policy
is not what is stopping it. Look at dependencies and status next.

## Running 0.5 and 1.0 at the same time

The point of separating policy from state is that you can plan the next release while
shipping the current one, and let a small amount of next-release work start early without
opening the floodgates. Here is the whole pattern.

You have **0.5** in flight and **1.0** being planned.

1. **0.5** — state `active`, mode **Open**. Everything in it dispatches normally. This is
   the ordinary case and needs no per-task settings.
2. **1.0** — state `planned`, mode **Selective**. Nothing in it dispatches by default, so
   planning 1.0 does not pull agents away from shipping 0.5.
3. Inside 1.0 you have a migration that must land early because 0.5 work will build on
   it. Set that task to **Allow early dispatch**. It now dispatches while everything else
   in 1.0 stays put.
4. Inside 1.0 you also have a risky refactor you want nobody touching yet, even by
   accident. Set it to **Hold in release**. If 1.0 later goes Open, that task still will
   not dispatch until you clear the hold — which is the point of using Hold rather than
   just relying on the mode.

What this looks like in the matrix, per task in 1.0:

| Task in 1.0 | Setting | Dispatches while 1.0 is Selective? |
| --- | --- | --- |
| Schema migration | Allow early dispatch | yes |
| Ordinary 1.0 feature | Inherit from release | no |
| Risky refactor | Hold in release | no, and still no when 1.0 goes Open |

**Dependencies still apply on top of all of this**, and this is the part worth testing
your understanding on. If the schema migration is marked Allow early dispatch but depends
on a task that is not done, it does not dispatch — and the reason will not be a release
reason code, because release policy allowed it. Policy answers "may this run as far as
the release is concerned"; the dependency graph, status and role matching answer the rest.
An operator who expects Allow early dispatch to force a start will misread this, so
expect to explain it once.

### The trap at the end of this example

**Marking 1.0 `active` without naming a mode silently rewrites your Selective to Open.**

This is the next thing most operators do, so it is worth stopping on. A state transition
that does not name an execution mode writes the implied one, and `active` implies Open. So
when 0.5 ships and you mark 1.0 `active` as ordinary lifecycle bookkeeping, every task in
1.0 still set to Inherit from release becomes dispatchable in that one un-prompted step.
The individually-held refactor still holds, which is exactly what makes this easy to miss:
the release does not obviously "open", it just quietly starts more work than you intended.

Two ways to avoid it:

- Name the execution mode in the same call that changes the state, so the implied write
  never applies. This is the habit worth forming.
- Or leave 1.0 `planned` and simply widen its mode when you want work to flow. The point
  of policy being independent of state is that you never have to change state to make work
  run.

When 0.5 ships, move it to `released` — which freezes its scope permanently, see
[Issued (released) release protection](#issued-released-release-protection) — and widen
1.0 when you actually want its remaining work to flow, naming the mode rather than letting
a state transition imply it. You do not have to change the individually-held refactor
until you are ready.

## Recovering from a mistaken policy change

Policy changes are cheap to reverse, and nothing is destroyed by getting one wrong. The
failure modes differ, so treat them differently:

- **You opened a release too early** and agents started work you meant to defer. Set the
  mode back to Hold. Work already claimed keeps running: the gate governs the *first*
  claim only, so nothing in flight is interrupted or rolled back. Narrowing the mode
  clears scheduler-written assignments on `ready` tasks just as deactivating does, and
  hand-made assignments stay put and show up in `releaseHeld`, so you can see what will
  resume.

  **Check first whether anyone actually touched the mode.** If a release widened and
  nobody remembers changing the policy, the likelier cause is a bare state transition:
  moving a release to `active` without naming a mode writes the implied Open over
  whatever you had set. The fix is the same — set the mode back — but the habit that
  prevents a repeat is naming the mode in the call that changes the state.
- **You put a release on Hold and work stopped that you needed.** Set the mode back. No
  state was lost; the tasks were refused, not cancelled or reset.
- **You held the wrong task.** Clear its Hold in release. If you cannot see why a task
  will not start, read its reason code before changing anything: `release_task_held`
  means the task setting, `release_planning_only` means the release mode, and changing
  the wrong one will look like it did nothing.
- **You moved tasks into the wrong release.** Move them back; membership is a planning
  change that does not stop work or alter assignments. The exception is a `released`
  release, whose scope is locked in both directions on purpose.

The thing you cannot undo is `released`. Freezing scope is what makes "what shipped in
0.4.0" answerable months later, so the lock is deliberate and there is no unlock.

## Bulk moves and summary inheritance

Membership belongs to a whole subtree. A summary and its descendants are always in the
same release, and that is enforced rather than merely encouraged:

- Only **roots** are selectable. Descendant rows show a disabled checkbox labelled
  "moves with `<root>`", so you cannot move a child out from under its summary.
- Moving a summary moves its entire subtree in **one atomic operation**. Either the whole
  subtree moves or nothing does; a partial subtree is not a state the system can reach.
- A descendant carries no membership of its own. It inherits from its root, and the
  Releases view labels it "Inherited from `<root>`".

Because membership is inherited, **progress is counted over leaves, resolved through
inheritance**. A release whose only direct member is a summary still reports its
children's progress; the rail reads `2/3 done`, not `0/1`. Summaries and
cancelled tasks are excluded from the count so a parent cannot inflate its own progress.

Each row you move is submitted with the `updatedAt` you last read. If another operator
changed one of those tasks in between, the move is refused as a conflict and **no part of
it is applied**; reload and resubmit. If any selected task is being worked on right now,
the move bar says so before you confirm. Moving membership is a planning change: it does
not stop the work and does not change any assignment.

## Issued (released) release protection

A release in the `released` state is **frozen scope, in both directions**. You cannot add
a task to it and you cannot remove one; the attempt is refused with
`RELEASE_SCOPE_LOCKED`. This is what makes "what shipped in 0.4.0" a question with a
stable answer months later.

The UI shows a released release in the move target list, but disabled and marked
`(locked)`, so its immutability is visible rather than mysterious.

`planned → released` is not a legal transition: a release reaches `released` through
`active`. Cancelled releases are hidden behind a "Show cancelled" toggle; cancelling is
for scope you abandoned, and cancelled membership does not make its tasks claimable.

## Verification in your installation

Open **Work → Tasks → Releases** and verify the release state, execution mode and task
membership before expecting dispatch. For a source checkout, record the build with
`git rev-parse HEAD` and run the focused release execution policy tests from that checkout.

Not verified by these source checks are browser interaction, screen-reader behavior and
dispatch on your running workspace. Use a dedicated test workspace for an end-to-end check.
