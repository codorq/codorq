import { z } from 'zod'
import {
  AllowedAgentSchema,
  AgentRoleSchema
} from '../agents.js'
import { TaskStatusSchema } from '../tasks/status.js'
import { TASK_RELEASE_EXECUTIONS } from './releases.js'

export const MessageInputSchema = z.object({
  sessionId: z.string().min(1),
  role: z.string().min(1),
  content: z.string().min(1),
  timestamp: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
})

export const TaskListInputSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  agent: AllowedAgentSchema.optional(),
  projectPath: z.string().optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional()
})

export const TaskCreateInputSchema = z.object({
  id: z.string().optional(),
  listId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  status: TaskStatusSchema.optional(),
  priority: z.number().int().min(0).max(4).optional(),
  complexity: z.number().int().min(0).max(5).optional(),
  ownerAgent: AllowedAgentSchema.optional(),
  actorAgent: AllowedAgentSchema.optional(),
  actorAgentId: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  releaseId: z.string().min(1).nullable().optional(),
  releaseExecution: z.enum(TASK_RELEASE_EXECUTIONS).nullable().optional(),
  metadata: z.record(z.unknown()).optional()
})

export const TaskUpdateInputSchema = z.object({
  id: z.string().min(1),
  // Internal opt-in condition; deliberately absent from the legacy MCP task_update schema.
  expectedVersion: z.string().min(1).optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  status: TaskStatusSchema.optional(),
  priority: z.number().int().min(0).max(4).optional(),
  complexity: z.number().int().min(0).max(5).optional(),
  ownerAgent: AllowedAgentSchema.optional(),
  actorAgent: AllowedAgentSchema.optional(),
  actorAgentId: z.string().min(1).optional(),
  releaseGateOverride: z.boolean().optional(),
  releaseExecution: z.enum(TASK_RELEASE_EXECUTIONS).nullable().optional(),
  assignedAgentId: z.string().min(1).nullable().optional(),
  external_key: z.string().min(1).nullable().optional(),
  tags: z.array(z.string()).optional(),
  assignmentRecovery: z.union([
    z.boolean(),
    z.object({
      enabled: z.boolean().optional(),
      replacementAgentId: z.string().min(1).optional(),
      reason: z.string().min(1).optional()
    })
  ]).optional(),
  metadata: z.record(z.unknown()).optional()
})

export const AgentInstanceRegisterInputSchema = z.object({
  workspaceId: z.string().min(1),
  family: AllowedAgentSchema,
  roles: z.array(AgentRoleSchema).min(1).optional(),
  sessionId: z.string().optional(),
  model: z.string().min(1).optional(),
  effortLevel: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  claimLeadIfMissing: z.boolean().optional(),
  projectPath: z.string().optional(),
  tmuxSessionName: z.string().optional(),
  tmuxWindowIndex: z.number().int().optional(),
  primaryWindowIndex: z.number().int().optional(),
  tmuxPaneIndex: z.number().int().optional(),
  // The MCP handler already spreads this in, but the schema stripped it, so the register path
  // never saw the one pane signal the documented minimal call actually sends. Without it the
  // pane-coordinate predecessor lookup cannot run and a same-pane successor mints a new id,
  // dropping the predecessor's roles (task c9f2e14d).
  primaryPaneId: z.string().min(1).optional(),
  // An operator-exported role set (CODORQ_AGENT_ROLES) is a restriction, so on reclaim it replaces
  // the row's roles instead of merging into them (task 136b2a3b).
  replaceRoles: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional()
})

export const AgentInstanceUpdateInputSchema = z.object({
  agentId: z.string().min(1),
  // Internal observation writers fence the metadata and session they actually captured.
  expectedState: z.object({ metadataJson: z.string(), sessionId: z.string().min(1) }).optional(),
  model: z.string().min(1).optional(),
  effortLevel: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  roles: z.array(AgentRoleSchema).min(1).optional(),
  metadata: z.record(z.unknown()).optional(),
  // A label update is treated as an operator rename by default, so it lands as one canonical
  // write across displayName/logicalDisplayName/operatorLabel/operatorCallsign and a single
  // call clears duplicate_identity. Internal callers that already decide each field for
  // themselves opt out: the pane-title reconcile must not have logicalDisplayName rewritten
  // under it, since that is the stable identity the stale_self_identity redirect resolves a
  // restarted session against.
  canonicalizeIdentityLabels: z.boolean().optional()
})

export const WorkspaceMyWorkSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  identityProof: z.string().min(1).optional(),
  channelLimit: z.number().int().min(0).max(100).optional()
})

export const PrReviewStartInputSchema = z.object({
  workspaceId: z.string().min(1),
  prUrl: z.string().url().min(1),
  reviewerCount: z.number().int().min(1).max(5).optional(),
  actorAgentId: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
  headBranch: z.string().min(1).optional(),
  commitRange: z.string().min(1).optional(),
  mergeBase: z.string().min(1).optional(),
  relatedTickets: z.array(z.string().min(1)).optional()
})

export type PrReviewStartInput = z.infer<typeof PrReviewStartInputSchema>
