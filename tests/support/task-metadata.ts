// The scheduler and the routing paths write their decision records into `metadata`, which is typed
// `Record<string, unknown>` on both TaskRecord and the channel rows because metadata is an open bag
// with no single shape. Reading `task.metadata?.dispatchDecision?.reasonCode` therefore lands on
// `unknown`, and every such assertion is a type error once tests are type-checked.
//
// Declaring the shapes the tests actually assert on keeps the assertions readable and does the cast
// exactly once, here, instead of scattering per-site casts. These are test-side views, deliberately
// all-optional: they describe what a test may read, not what the writer guarantees.

export interface SchedulerDecisionView {
  reasonCode?: string
  outcome?: string
  at?: string
  assignedAgentId?: string
  previousAssignedAgentId?: string
}

export interface AssignedClaimView {
  state?: string
  retries?: number
  lastActionAt?: string
}

export interface AssignedNotClaimedView {
  action?: string
  bindingResult?: string
  classification?: string
  cycleCount?: number
  roleLane?: string
  roleMismatch?: string
  unreachable?: boolean
}

export interface MetadataView {
  dispatchDecision?: SchedulerDecisionView
  backlogDecision?: SchedulerDecisionView
  assignedClaim?: AssignedClaimView
  assignedNotClaimed?: AssignedNotClaimedView
  routing?: { assignedAgentId?: string, claimMode?: string, previousAssignedAgentId?: string }
  delivery?: { attempts?: number }
  diagnostic?: { reason?: string }
  lastWakeDeliveryFailure?: { failedAgentId?: string, failedReason?: string }
  leadDecompositionAction?: { neededRoles?: string[] }
  requiredRoles?: string[]
}

export const metadataView = (
  record?: { metadata?: Record<string, unknown> } | null
): MetadataView => (record?.metadata ?? {}) as MetadataView
