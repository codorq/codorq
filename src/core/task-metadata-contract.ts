/**
 * Bounded state contract for `tasks.metadata_json`.
 *
 * The task row is mutable state with overwrite semantics. It is read and re-serialized on every
 * task read, dispatch decision, and workspace view, so its key space must be closed. Append-only
 * narrative — per-cycle evidence, verification transcripts, correction notes, handoff prose — is
 * history and belongs in `task_events`, which is already the append-only channel.
 *
 * Growth measured before this contract existed: 1676 tasks carried 3256 distinct metadata keys,
 * 2402 of which occurred on at most two tasks because each review/fix cycle invented a fresh key
 * (`fixCycle3`, `reviewCycle2`, `ac4FixEvidence`, `exitCriteriaForReReview`). A closed key set with
 * overwrite semantics converges instead of accumulating.
 */

/** Scope and classification of the record itself. */
const IDENTITY_KEYS = [
  'namespace',
  'workspaceId',
  'sensitivity',
  'kind',
  'memoryType',
  'type'
] as const

/** The specification an implementer executes against. */
const SPEC_KEYS = [
  'acceptanceCriteria',
  'testPlan',
  'executionHint',
  'executionMode',
  'executionConstraint',
  // External tracker references the task was created with. The opt-in Jira In Progress
  // synchronization reads these on every in_progress transition, so archiving them off the row
  // would silently disable the feature for tasks that carry their reference here.
  'primaryRef',
  'relatedRefs',
  'jiraTicket',
  // Stable external tracker key accepted by task_update. Keep it on the bounded row so later
  // metadata-only updates do not strand the integration reference in history.
  'external_key',
  // What the task is allowed to produce. The open-finding router reads these on every sweep to tell
  // an audit's commissioned findings from defects in the audit itself, so archiving them off the row
  // silently turns a design-only audit back into an ordinary task.
  'designOnly',
  'implementationForbidden',
  'deliverable',
  'deliverableFindingIds',
  'effort',
  'effortLevel',
  'capabilityTier',
  'effectiveTier',
  'model',
  'modelTier'
] as const

/** Ownership, role routing, and dispatch decisions the scheduler reads. */
const ROUTING_KEYS = [
  'routing',
  'assignedAgentId',
  'assignedDisplayName',
  'assignmentIntent',
  'forceAssignment',
  'requiredRoles',
  'requiredActor',
  'implementationAssignedAgentId',
  'implementationAssignedDisplayName',
  'implementationRequiredRoles',
  'reviewAssignedAgentId',
  'reviewRouting',
  'reviewerAgentId',
  'reviewerFamily',
  'implementerAgentId',
  'implementerFamily',
  // Integration tasks carry a derived, bounded snapshot of every implementer and reviewer from
  // their structured sourceTaskIds. Dispatch and direct-claim guards read this on every stage.
  'sourceSodActors',
  'qaAgentId',
  'qaAssignedAgentId',
  'qaAssignedDisplayName',
  // Lead-selected owner of a tested task's integration when the implementer cannot take it.
  'integrationOwnerAgentId',
  // Caller-declared scope assertion; never release membership or execution authority.
  'releaseIntent',
  'leadAssignment',
  'leadDecompositionAction',
  // Routing, not history: the scheduler reads this key back each tick to decide whether a stale pin
  // has already been escalated. Archived to historyRef like a non-contract key, the dedupe guard
  // would find nothing and re-escalate every tick, which is the opposite of what it exists for.
  'staleAssignmentEscalation',
  'sodOverride',
  'soloMode',
  'eligibility',
  'capabilityFloorOverride',
  'dispatchDecision',
  'backlogDecision',
  'checkpointAction',
  'curatedTarget',
  'curatedApplied',
  'openFindingRouting',
  'openFindingVerification',
  // Current unresolved decision, not an archived explanation of an old route.
  'openFindingRestorationPending',
  'openFindingTerminalAlert',
  'assignmentRecoveredAt',
  'assignmentRecoveredFrom',
  'assignmentRecoveredTo',
  'assignmentRecoveryKind',
  'assignmentRecoveryMode',
  'assignmentRecoveryReason',
  'assignmentRecoverySodBlocked'
] as const

/** Live claim, liveness, and wake bookkeeping. */
const PROGRESS_KEYS = [
  'schedulerActivity',
  'deliveryProgress',
  'assignedClaim',
  'assignedNotClaimed',
  'execution',
  'executionReady',
  'firstWorkEvidenceAt',
  'lastActionAt',
  'lastActivityAt',
  'lastActivityActorAgentId',
  'activityState',
  'activityReason',
  'activityUpdatedAt',
  'lastVerifiedAt',
  'lastImplementerAgentId',
  'lastImplementerDisplayName',
  'lastReviewerAgentId',
  'lastReviewerDisplayName',
  'lastQaAgentId',
  'lastQaDisplayName',
  'lastExecutionModel',
  'tokenUsage',
  'wakeBackoff',
  // Whether the wake we last inserted into this task's pane actually started a turn. Insertion is
  // not submission (task 1d517aed), and this has to be durable rather than a process-local map for
  // the same reason work conservation moved its grace windows out of one: a restart would lose it
  // and the runtime would re-select the same pane forever (finding 26aae3c4).
  'wakeSubmission',
  'directedWakeRedelivery',
  'directedWakeRedeliveryLast',
  'wakeDeliveryRecovery',
  'lastWakeDeliveryFailure',
  'sessionWatchdog',
  'durableFailure',
  'quotaBlocked'
] as const

/** Why the task cannot move, and what human decision it waits on. */
const BLOCKING_KEYS = [
  'blockedReason',
  'blockedBy',
  'waitingFor',
  'waitingForHumanReason',
  'waitingForHumanApprovalId',
  'approval',
  'notifyOperator',
  'operatorAttention',
  'operatorNote',
  'operatorNotification',
  'paused',
  'nonTerminal',
  'reason',
  'severity',
  'status',
  'taskState',
  'taskStatus',
  'cancelReason'
] as const

/** Position in the plan graph. */
const HIERARCHY_KEYS = [
  'parentTaskId',
  'parentSummaryTaskId',
  'summaryTask',
  'summaryTaskId',
  'isSummaryTask',
  'workflow',
  'workflowMode',
  'portfolio',
  'criticalPath',
  'driftRisk',
  'planStatus',
  'analysisStatus',
  'delivery',
  'livingBrief',
  'relatedTasks',
  // Unlike relatedTasks (informational), sourceTaskIds participates in separation-of-duties.
  'sourceTaskIds',
  'candidateTaskIds',
  'preparableTaskIds',
  'readyExecutableCount',
  'readyLowWatermark',
  'checkpointRefreshedAt',
  'predecessorId',
  'previousId',
  'replacedByAgentId'
] as const

/**
 * The current-cycle handoff surface. These are overwritten by each handoff rather than appended to,
 * so they stay bounded, and workflow gates plus the next stage owner read them straight off the row.
 * Superseded values are archived to history by the next write that replaces them.
 */
const HANDOFF_KEYS = [
  'evidence',
  'handoff',
  'implementationNotes',
  'reviewInstructions',
  'reviewStatus',
  'worktreeDisciplineWarning',
  'qaResultId',
  // Delivery completion (task f83b1e7b): the task's completion policy ('git' | 'non_git'), the
  // durable non-Git result reference, and the bounded integration/push/CI/cleanup receipt the lead
  // checks before closing tested work as done.
  'completionPolicy',
  'nonGitResultRef',
  'deliveryReceipt',
  // Lead-owned delivery requirements, the runtime's snapshots of the review-approved and QA-accepted
  // candidates, and the workspace serial integration lane a tested task holds.
  'deliveryPolicy',
  'reviewedCandidate',
  'acceptedCandidate',
  'integrationLane',
  // The lead's git-verified record that a tested task's accepted candidate is integrated, which
  // opens source_integrated dependency edges (task b1e30014).
  'sourceIntegration',
  // Audited server-only provenance when a missing top-level metadata.worktreePath is recovered
  // for a tested Git task from verified original evidence and present Git state (task e92b24bc).
  'sourceWorktreeRecovery',
  // Opt-in Jira In Progress synchronization: the structured requirement written on an enabled
  // in_progress transition plus the acting agent's durable outcome evidence. Overwritten by each
  // new requirement, so it stays bounded like the rest of the handoff surface.
  'jiraSync'
] as const

/**
 * Bounded pointer to archived history. Carries key names and a counter only, never payloads.
 */
export const TASK_METADATA_HISTORY_REF_KEY = 'historyRef'

/**
 * Metadata names that runtime helpers read from agent, session, and workspace records as well as
 * tasks. They are retained defensively so a shared helper that happens to receive a task record
 * keeps reading the same field it reads today.
 */
const SHARED_RUNTIME_KEYS = [
  'action',
  'agentFamilyPolicy',
  'agentId',
  'agentDisplayName',
  'audience',
  'autoLogicalResume',
  'backend',
  'displayName',
  'event',
  'familyPauses',
  'final',
  'hostId',
  'json',
  'launchRosterRole',
  'launchRosterRoles',
  'leadWakeIntervalSec',
  'logicalDisplayName',
  'onboarding',
  'operatorApprovedRotation',
  'operatorCallsign',
  'operatorLabel',
  'ownerAgent',
  'paneId',
  'phase',
  'pid',
  'primaryPaneId',
  'primaryWindowIndex',
  'priorAgentId',
  'projectPath',
  'rosterStartupPolicy',
  'runtimeState',
  'sourceDisplayName',
  'starterRoster',
  'starterSpec',
  'starterTitle',
  'target',
  'taskId',
  'taskTitle',
  'terminalMode',
  'tmuxPane',
  'tmuxSession',
  'tmuxSessionName',
  'tmuxWindowIndex',
  'topic',
  'warmRestartFrom',
  'warmStart',
  'warmStartFrom',
  'windowIndex',
  'workerWakeIntervalSec',
  'worktreePath'
] as const

/**
 * PR-review identity: written once by startPrReviewAsync at creation and read by
 * every review child and the web UI. Current-state identity fields, not per-cycle
 * scratch - archiving them (which the contract silently did) stripped
 * provider/repo/number off the summary row at creation time and broke the whole
 * pr_review flow (task 73315d0c; pre-existing, hidden by the blind CI).
 */
const PR_REVIEW_KEYS = [
  'prUrl',
  'prProvider',
  'prOrg',
  'prRepo',
  'prNumber',
  'prBaseBranch',
  'prHeadBranch',
  'prCommitRange',
  'prMergeBase',
  'prRelatedTickets'
] as const

/**
 * Terminal transcript audit: the bounded snapshot (maxLinesPerPane/maxBytesPerPane
 * capped at capture time) IS the analysis task's input - the analyzer reads it off
 * the row. Archiving it (which the contract silently did) handed the analyzer an
 * empty task and broke the audit flow end to end (task 73315d0c).
 */
const TRANSCRIPT_AUDIT_KEYS = ['terminalTranscriptAudit'] as const

export const TASK_STATE_KEY_GROUPS = {
  identity: IDENTITY_KEYS,
  prReview: PR_REVIEW_KEYS,
  transcriptAudit: TRANSCRIPT_AUDIT_KEYS,
  spec: SPEC_KEYS,
  routing: ROUTING_KEYS,
  progress: PROGRESS_KEYS,
  blocking: BLOCKING_KEYS,
  hierarchy: HIERARCHY_KEYS,
  handoff: HANDOFF_KEYS,
  sharedRuntime: SHARED_RUNTIME_KEYS
} as const

export const TASK_STATE_KEYS: ReadonlySet<string> = new Set<string>([
  ...Object.values(TASK_STATE_KEY_GROUPS).flatMap((group) => [...group]),
  TASK_METADATA_HISTORY_REF_KEY
])

/** Event types that carry archived task metadata. */
export const TASK_METADATA_HISTORY_EVENT = 'task_metadata_history'
export const TASK_METADATA_ARCHIVED_EVENT = 'task_metadata_archived'

/** Upper bound on key names kept in the pointer; the events keep the full record. */
const HISTORY_REF_KEY_LIMIT = 40

export interface TaskMetadataHistoryRef {
  lastArchivedAt: string
  archivedEvents: number
  archivedKeys: string[]
  read: string
}

export interface TaskMetadataPartition {
  /** Bounded state to persist on the task row. */
  state: Record<string, unknown>
  /** Non-contract fields to archive as one history event. */
  history: Record<string, unknown>
  archivedKeys: string[]
}

export function isTaskStateKey(key: string): boolean {
  return TASK_STATE_KEYS.has(key)
}

/**
 * Splits a metadata object into the bounded state kept on the row and the history to archive.
 * Applied on every write, so a legacy record is compacted the first time it is touched.
 */
export function partitionTaskMetadata(
  metadata: Record<string, unknown> | undefined,
  now: string
): TaskMetadataPartition {
  const state: Record<string, unknown> = {}
  const history: Record<string, unknown> = {}
  if (!metadata) return { state, history, archivedKeys: [] }

  for (const [key, value] of Object.entries(metadata)) {
    if (isTaskStateKey(key)) {
      state[key] = value
    } else {
      history[key] = value
    }
  }

  const archivedKeys = Object.keys(history)
  if (archivedKeys.length > 0) {
    state[TASK_METADATA_HISTORY_REF_KEY] = nextHistoryRef(
      metadata[TASK_METADATA_HISTORY_REF_KEY],
      archivedKeys,
      now
    )
  }
  return { state, history, archivedKeys }
}

function nextHistoryRef(
  current: unknown,
  archivedKeys: string[],
  now: string
): TaskMetadataHistoryRef {
  const previous = readHistoryRef(current)
  const keys = [...new Set([...(previous?.archivedKeys || []), ...archivedKeys])]
  return {
    lastArchivedAt: now,
    archivedEvents: (previous?.archivedEvents || 0) + 1,
    archivedKeys: keys.slice(-HISTORY_REF_KEY_LIMIT),
    read: 'task_get includeHistory:true'
  }
}

function readHistoryRef(value: unknown): TaskMetadataHistoryRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  return {
    lastArchivedAt: typeof record.lastArchivedAt === 'string' ? record.lastArchivedAt : '',
    archivedEvents: typeof record.archivedEvents === 'number' ? record.archivedEvents : 0,
    archivedKeys: Array.isArray(record.archivedKeys)
      ? record.archivedKeys.filter((entry): entry is string => typeof entry === 'string')
      : [],
    read: typeof record.read === 'string' ? record.read : ''
  }
}
