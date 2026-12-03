# QA Strategy: Runtime Hardening and Startup Automation

This document outlines the validation strategy for Codorq runtime hardening, autonomous startup alignment, and session linkage improvements.

## 1. Validation Goals

- **Registration Correctness:** Deterministic lead election, active agent roster integrity, and fail-safe unregistration.
- **Task Executability:** Durable enforcement of the "execution contract" (acceptance criteria, test plan, role/owner assignment) before a task becomes actionable.
- **Session Linkage:** Reliable mapping between terminal execution (execution plane) and Codorq agent instances (control plane).
- **Workflow State:** Consistent summary-task workflow state using typed tables and stable phase/gate logic.
- **Observability:** Accurate reflection of autonomous run status, workspace health, and execution logs in the operator UI.

## 2. Validation Paths

### A. Core Runtime (Unit & Integration)

| Component | Test Case | Expected Outcome |
|-----------|-----------|------------------|
| **Agent Registration** | Concurrent `agent_register` in same workspace | Only one agent becomes `lead` (locked/provisional), others are participants. |
| **Lead Failover** | Lead agent unregisters or expires | Workspace lead state moves to `missing`; next registration or a human action can re-claim it. |
| **Task Status** | Move task to `ready` without `acceptanceCriteria` | Backend rejects transition with a clear error. |
| **Task Status** | Move task to `ready` without `requiredRoles` or `assignedAgentId` | Backend rejects transition with a clear error. |
| **Task Status** | Move task from `qa_failed` directly to `ready_for_qa` after a fix | Backend rejects transition with guidance to reopen `in_progress`, route to `ready_for_review`, then return to QA after review. |
| **Task Status** | Move task `ready_for_qa` -> `qa_in_progress` -> `done` | Backend accepts the active QA path; `qa_in_progress` is a real status exposed by the `task_update` tool schema (derived from `TASK_STATUSES`), so QA marks the active step before recording `done`. |
| **Workflow Gate** | `Approve Plan` with incomplete `plan_prep` tasks | Workflow gate blocks transition to next phase. |
| **Workflow Gate** | `Approve Plan` with incomplete `development` tasks | Workflow gate **does not block** (it should only block on planning prerequisites). |

### B. Startup Automation & Linkage (E2E/System)

| Scenario | Validation Step | Success Metric |
|----------|-----------------|----------------|
| **Manual Startup** | Agent starts in terminal and registers | `agent_register` succeeds and links to the current terminal session ID. |
| **Scheduler Startup** | Codorq scheduler launches an agent | Subprocess receives `AGENT_ID` and `SESSION_ID` and registers itself automatically. |
| **Session Continuity** | Agent restarts within an active session | Agent re-claims its existing `agent_id` and remains the lead (if applicable). |
| **Workspace Resolution** | CLI called without explicit list ID | CLI correctly resolves the active workspace list from repo path or current session. |

### C. Observability & UI (Functional/UX)

| View | Observation | Success Metric |
|------|-------------|----------------|
| **Workspace Board** | Workspace registration changes | UI updates active agent roster and lead indicator in real-time (via channels). |
| **Execution Panel** | Running autonomous plan | UI shows live run status, exit codes, and tailing logs. |
| **Workflow Gate** | Phase transition (e.g., Planning -> Execution) | Gate status reflects `Approved` and `Released` status accurately. |
| **Workspace Brief** | Bootstrap or brief request | Brief includes summary of execution plan state and active agent health. |

## 3. Regression Risks

1. **Stricter Validation Blocks Legacy Flows:** Existing automation or agents that were not populating `acceptanceCriteria` will be blocked from moving to `ready`.
   - *Mitigation:* Ensure existing task lists are migrated or existing tools are updated before enforcing strictly.
2. **Duplicate/Deadlocked Leads:** A race condition in lead election could result in two agents thinking they are lead.
   - *Mitigation:* Use atomic SQLite transactions for registration and lead state updates.
3. **Session Linkage Drift:** If `sessionId` is not reliably persisted or resolved, execution logs might be orphaned or linked to the wrong workspace.
   - *Mitigation:* Use durable session IDs and verify linkage in `workspace_bootstrap`.
4. **Metadata Sync Overwrite:** Automatic syncing from ad-hoc task metadata to `summary_task_workflows` could overwrite manual corrections.
   - *Mitigation:* Only sync if the metadata is the authoritative source or has changed.

## 4. Verification Checklist for Implementers

### Test runner resource budget

`npm test` and `npm run test:focused -- <files>` run at most two test files at once.
Each file remains process-isolated; the 60-second Node watchdog, Node 22 version
guard, SQLite ABI guard, and test assertions remain enabled. Do not add
`--test-force-exit`: on Node 22.21.1 it can truncate child result transport and
report exit zero with missing tests. Normal exit allows result streams to drain;
the file watchdog still fails unfinished tests, blocked event loops, and leaked
handles, rather than treating forced cleanup as success.

Node 22 otherwise defaults to `availableParallelism() - 1` file workers (nine on a
ten-core host). Multiple agent worktrees multiply that concurrency. Each TypeScript
test process loads its own runtime and may launch CLI, database, tmux, or browser
helpers, so using nearly every core per agent can delay unrelated files past their
watchdog. In Node 22 the global timeout also bounds the entire file wrapper: a longer
timeout on an individual subtest does not extend that file's deadline.

Two workers are a conservative per-run default; host-wide admission is the separate
campaign lease below. Keep your own full-suite runs sequential, record competing load,
and drain the jobs you start. Use `npm run test:focused -- --test-concurrency=1 <files>` when diagnosing
one file at a time. Do not remove the watchdog, retry away failures, skip assertions,
or raise the global timeout to manufacture a passing run. Compare total test counts,
failure names, and `testTimeoutFailure` entries across repeated full runs; a timed-out
file may suppress its remaining subtests and make a smaller count look deceptively good.
Missing results without an explicit timeout are also a failed gate, even if the
process exits zero. The runner regression suite checks result counts, assertion
failures, and the three watchdog cases above using bounded child fixtures.

### Host-wide test campaigns and resource supervision

Commands that go through `scripts/run-tests.mjs` (`npm test`, `npm run test:focused`, the
operator-holds lane) take one host-wide campaign lease from `~/.codorq/test-campaigns`
(`CODORQ_TEST_CAMPAIGN_DIR`, which must be a private directory of the current user, reached by
a canonical path with no symlink on the way). Every
worktree and workspace shares that directory, so by default only one wrapped campaign runs on
the host. Admission is one step under an exclusive admission lock: it counts every lease in
the directory, whatever slot policy wrote it, reclaims proven-stale ones, checks headroom and
publishes the new lease. A second campaign, or a caller that meets another admission in
progress, exits 75 at once and names the holder; it does not wait or retry. A wrapper started
inside a supervised campaign exits 3: its own process group would sit outside that campaign's
accounting, so nesting is refused rather than joined.

A campaign starts only under normal host memory pressure, and only when measured headroom
covers the preserved host reserve `CODORQ_TEST_HOST_RESERVE_MB` (12288) plus its own
`CODORQ_TEST_CAMPAIGN_RESERVE_MB` (at least its RSS limit, 4096 by default) plus the reserves of
every live lease, so the first campaign needs 16 GiB available. Pressure is only the alarm; the byte
budget is a separate estimate: `MemAvailable` on Linux, and on macOS free plus speculative plus
inactive pages from `vm_stat`, never active, wired or compressor-occupied pages.
`kern.memorystatus_level` is not used, because it counts active working sets as available. A
missing, duplicated or implausible counter, or an unknown page size, is unreadable. Inactive
anonymous pages are reclaimed only by compressing or swapping them, so the estimate is not
guaranteed allocatable memory, which is why the reserve exists and the run is also sampled. Elevated pressure, too little or unreadable headroom, an unsafe campaign
directory, or an unreadable or crashed admission lock refuses the launch with exit 3. A stale
admission lock is never taken over: it means an admission crashed within its few milliseconds,
and an operator removes it once no wrapper is running. `CODORQ_TEST_CAMPAIGN_SLOTS` (1 to 16)
opts into concurrent campaigns under the same headroom rule.

Both CI test steps use an explicit disposable-runner policy and set
`CODORQ_TEST_HOST_RESERVE_MB=1024` and `CODORQ_TEST_CAMPAIGN_RESERVE_MB=4096`. The pure-unit
lane scrubs its environment before it starts the wrapper; it passes exactly these two keys
through, each validated as a positive whole number of MiB (a malformed value refuses the lane),
and still drops every other caller setting, including any incoming campaign directory, the run
marker, `NODE_OPTIONS` and database variables. Its tests run with a private sandbox `HOME`, so the
lane sets the campaign directory itself to the caller's own default
(`$HOME/.codorq/test-campaigns`, derived before the sandbox replaces `HOME`); `npm run test:pure`
therefore takes the same host-wide lease as every other wrapped run instead of a private one. Started inside a
supervised campaign (`CODORQ_TEST_CAMPAIGN_RUN_ID` set), it refuses before creating its sandbox,
as the wrapper does, instead of scrubbing the marker and starting a second campaign. The runner is
disposable; admission still requires 5 GiB measured available after its services start.
This is a configured budget, not proof of capacity. Everything else is unchanged there: normal pressure,
measured `MemAvailable`, the 4 GiB group RSS cap, the process, growth and wall limits, and one
campaign at a time. Nominal runner RAM is not evidence of headroom; a runner that cannot show 5 GiB
available refuses with exit 3, and a run that crosses the cap stops with exit 70. Local defaults
stay as above. The full suite's RSS on a runner has not been measured, so the first runs are the
evidence.

While the run lasts, the wrapper samples its own process group (member count and summed RSS)
and host memory every `CODORQ_TEST_SAMPLE_MS` (1000). Every `ps` and `sysctl` probe has a short
deadline and a bounded output, and a probe that fails, times out or returns a malformed row is
unreadable, never empty or zero. The wrapper drains the group and exits 70 on the first of: more
than `CODORQ_TEST_MAX_PROCESSES` members (256), more than `CODORQ_TEST_MAX_RSS_MB` (4096), longer
than `CODORQ_TEST_MAX_WALL_MS` (one hour), at least three rising samples whose budget-aware policy rate would reach the RSS limit within
`CODORQ_TEST_PROJECTION_SECONDS` (10), critical host pressure, host headroom below the preserved
reserve, more than `CODORQ_TEST_MAX_OUTPUT_MB` (256) of child output, or an unreadable process
table or host reading. A full rising `CODORQ_TEST_GROWTH_WINDOW` (6 samples) exceeding
`CODORQ_TEST_GROWTH_MB` (512 MiB) labels an imminent-exhaustion stop `sustained_growth`;
its magnitude alone no longer stops a ramp far below its budget. Smaller rising trends still
stop as `projected_rss_exhaustion` when imminent, and hard RSS/host/process/wall/output checks
remain independent. The supported `CODORQ_TEST_GROWTH_WINDOW=2` still controls the sustained
label; prediction independently retains at least three samples so this lower-bound setting
cannot disable imminent-exhaustion protection. Interval weights are 1, 2, and so on from oldest
to newest in the retained ring, normalized by their sum and the configured sample duration.
Let W be that weighted interval rate, L the latest interval rate, and q the current RSS divided
by its unchanged cap. The policy rate is `L + q * max(0, W - L)`: history above the latest rate
carries more weight as the remaining budget shrinks, and the rate never falls below L. It equals
L when L >= W; a renewed increment after an older burst can still leave W > L. Constant growth
is unchanged. Discounting history during slowdown can delay a projected stop relative to W;
unobserved renewed spikes and inter-sample overshoot remain unknown. This is a policy estimate,
not a calibrated forecast or proof of future memory safety. There is no new startup waiting period,
and hard and fail-closed checks remain unconditional. No threshold is raised. The platform must be
macOS or Linux. An invalid limit exits 2. Child
output is forwarded with backpressure: a slow consumer pauses the child's stream rather than
growing the wrapper's buffers, and the stall watchdog bounds a consumer that never drains.

Teardown signals only a group it can prove it owns. Members are recorded by pid and start time,
and only while the group leader is unreaped, when every member of that group is provably ours.
Before SIGTERM and again before SIGKILL, the group must still hold a recorded member; a group
that cannot be read, or that no longer holds one, is not signalled and its closure is unknown.
A lease is born `launching` and becomes `active` once its process group is recorded; if that
record fails, the run is stopped at once. A lease is reclaimed only when its owner is provably
gone (ESRCH, or a pid whose start time changed), it is `active`, and its recorded process group
is empty. A `launching` lease of a gone owner, and anything unreadable, unparseable or
symlinked, is held. The lease is released only after the owned group is verified empty;
otherwise it stays held and later campaigns are refused until it is resolved. A passing run
exits 72 instead of 0 when closure, the lease release or the receipt could not be verified.

Lease, lock and receipt files are read only when they are small, private, single-link regular
files of the current user, opened without following a symlink and without blocking, so a FIFO
or an oversized file is treated as unreadable rather than read.

Each run writes one receipt under `receipts/`, exclusively and without following symlinks:
run and task identity, a command identity (argument count, a hash of the exact arguments, and
only flag names, numeric flag values and script paths, with everything else redacted), process
group, peak and trend, stop reason, child and final exit status, drain result and closure, with
at most 120 samples. Only routine receipts (passing runs and busy refusals) are pruned, to the
newest 20 of the same checkout and task; receipts of other checkouts or tasks and all failure
receipts are kept as evidence. Child output is forwarded to the caller as a stream and is not
stored.

The real-wrapper cases in `tests/test-process-teardown.test.ts` start the wrapper itself, whose
fixture group would sit outside an enclosing campaign's accounting. They are skipped in the
default suite and run only with `CODORQ_TEST_REAL_WRAPPER=1` outside a supervised campaign
(`CODORQ_TEST_REAL_WRAPPER=1 node --import tsx --test tests/test-process-teardown.test.ts`), where
each fixture wrapper takes the real host lease with its full reservation.

Limits: this is cooperative sampling, not a sandbox. Descendants that leave the process
group, unwrapped commands such as a bare `node --test`, and bursts between two samples are
not covered. Container memory and PID limits are a separate, hard control.

A resource abort before final TAP totals is an incomplete failed run, even if a log collector
finds no assertion failure blocks. The wrapper prints a bounded resource-stop frame (limits,
peak, latest host reading and up to twelve recent RSS values), then uses the same owned drain
and receipt path. CI retains only the guard's `receipts/run-*.json` files from both jobs with
`always()`, including failed runs; the receipt holds up to 120 samples and closure/release evidence.
If receipts are unavailable, keep the console frame and that evidence gap explicit. A growth
alarm alone does not identify a leaking test or distinguish runaway growth from normal worker
startup. Inspect that telemetry before proposing any policy change; do not disable the guard,
raise its limits or call an incomplete run green to bypass the alarm.

Fixtures with a synchronous simulated `tmuxRunner` can pair it with
`MemoryServiceOptions.tmuxDeliverySleeper` to record settle requests without waiting
for a nonexistent terminal. Keep assertions on delivery verification and retry paths;
real-terminal tests must retain the default sleeper. Payload-only fixtures should
disable autonomous scheduling while seeding bulk data so setup does not launch
unrelated wake scans. Wake/scheduler behavior tests must keep scheduling enabled.

- [ ] `MemoryService.createTask` and `MemoryService.updateTask` enforce criteria/plan for `ready`.
- [ ] `MemoryService.registerAgentInstance` handles lead election atomically.
- [ ] `scheduler.ts` and launchers pass `AGENT_ID`/`SESSION_ID` to subprocesses.
- [ ] `workspace_bootstrap` includes execution summary.
- [ ] `summary_task_workflows` table is updated and used as the source of truth for phase/gates.
- [ ] UI reflects these changes accurately without stale states.
