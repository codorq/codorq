/**
 * Closed handler classification for registration coverage. Canonical dispatch does not
 * consult credential scopes here. The held credential boundary may adopt this contract
 * only through its separately reviewed compatibility/composition gate.
 */
export type McpCredentialScope =
  | 'work:read' | 'task:write' | 'memory:read' | 'memory:write' | 'review:write'
  | 'qa:write' | 'channel:read' | 'channel:write' | 'continuation:write' | 'self:write'

export type McpHandlerClassification =
  | { readonly scope: McpCredentialScope; readonly target?: 'task' | 'finding' | 'memory' | 'agent' | 'summary'; readonly terminal?: false }
  | { readonly denied: 'operator' | 'terminal' | 'legacy-enrollment' | 'unscoped-memory' | 'unclassified-side-effects' }
  | { readonly public: 'static-metadata' }

// The 80 held rules keep their original values. Additional entries reconcile current
// legacy + profiled-only registration; no new administrative credential scope exists.
export const MCP_HANDLER_CLASSIFICATION: Readonly<Record<string, McpHandlerClassification>> = Object.freeze({
  search_memory: { scope: 'memory:read' }, save_memory: { denied: 'unscoped-memory' },
  get_context: { denied: 'unscoped-memory' }, save_lesson: { denied: 'unscoped-memory' },
  forget: { denied: 'unscoped-memory' }, memory_get: { scope: 'memory:read' },
  memory_flush: { denied: 'unscoped-memory' }, memory_post_status: { scope: 'memory:write' },
  memory_upsert: { denied: 'unscoped-memory' }, memory_candidate_create: { denied: 'unscoped-memory' },
  memory_candidate_list: { denied: 'unscoped-memory' }, memory_candidate_get: { denied: 'unscoped-memory' },
  memory_candidate_update: { denied: 'unscoped-memory' },
  // Mixed capture/review/publication actions have no adopted credential-boundary rule.
  memory_loop: { denied: 'unclassified-side-effects' },
  approval_create: { denied: 'operator' }, approval_resolve: { denied: 'operator' }, approval_list_pending: { denied: 'operator' },
  task_list_upsert: { denied: 'operator' }, task_create: { scope: 'task:write' },
  task_update: { scope: 'task:write', target: 'task' }, task_dep_add: { denied: 'operator' }, task_dep_remove: { denied: 'operator' },
  task_get: { scope: 'work:read', target: 'task' }, task_ready: { scope: 'work:read' },
  task_graph: { scope: 'work:read' }, task_list_by_status: { scope: 'work:read' },
  release_create: { denied: 'operator' }, release_update: { denied: 'operator' }, release_reorder: { denied: 'operator' },
  release_list: { denied: 'operator' }, release_get: { denied: 'operator' }, task_release_move: { denied: 'operator' },
  channel_post: { scope: 'channel:write' }, channel_read: { scope: 'channel:read' },
  workspace_upsert: { denied: 'operator' }, workspace_set_status: { denied: 'operator' },
  operator_hold_set: { denied: 'operator' }, workspace_group_list: { denied: 'operator' },
  operator_hold_end: { denied: 'operator' }, operator_hold_list: { denied: 'operator' }, workspace_list: { denied: 'operator' },
  agent_family_policy_get: { denied: 'operator' }, agent_family_policy_set: { denied: 'operator' },
  agent_register: { scope: 'work:read' }, session_start: { denied: 'legacy-enrollment' },
  session_heartbeat: { scope: 'self:write' }, task_activity_ping: { scope: 'task:write', target: 'task' },
  session_plan_attach: { denied: 'terminal' }, session_attach: { denied: 'terminal' }, agent_unregister: { denied: 'operator' },
  agent_update: { scope: 'self:write', target: 'agent' }, agent_capacity_report: { scope: 'self:write' }, agent_capacity_clear: { denied: 'operator' },
  workspace_bootstrap: { scope: 'work:read' }, pr_review_start: { denied: 'unclassified-side-effects' },
  workspace_resolve_by_path: { denied: 'operator' }, workspace_my_work: { scope: 'work:read' },
  agent_checkpoint_get: { scope: 'work:read', target: 'agent' }, workspace_brief_get: { scope: 'work:read' },
  workspace_agent_prompt: { denied: 'terminal' }, workspace_lead_transitions: { denied: 'operator' },
  summary_task_brief_get: { scope: 'work:read', target: 'summary' }, summary_task_brief_update: { denied: 'operator' },
  summary_workflow_start: { denied: 'operator' }, summary_workflow_approve: { denied: 'operator' }, summary_workflow_release: { denied: 'operator' },
  role_brief_get: { scope: 'work:read' }, workspace_consistency_check: { denied: 'operator' }, workspace_idle_report: { denied: 'operator' },
  memory_consistency_check: { denied: 'unscoped-memory' }, agent_brief_get: { scope: 'work:read', target: 'agent' },
  workspace_claim_lead: { denied: 'operator' }, workspace_clear_lead: { denied: 'operator' }, identity_adopt: { denied: 'legacy-enrollment' },
  context_directive_protocol: { denied: 'legacy-enrollment' },
  capture_checkpoint: { scope: 'continuation:write' }, context_lifecycle_resolve: { denied: 'terminal' },
  review_finding_create: { scope: 'review:write', target: 'task' }, review_finding_update: { scope: 'review:write', target: 'finding' },
  review_finding_list: { scope: 'work:read' }, qa_result_add: { scope: 'qa:write', target: 'task' }, qa_result_list: { scope: 'work:read' },
  task_administrative_parking: { denied: 'operator' },
  task_recover_source_worktree: { denied: 'operator' },
  task_release_held_qa_claim: { scope: 'qa:write', target: 'task' },
  task_transition: { scope: 'task:write', target: 'task' },
  codorq_capabilities: { public: 'static-metadata' }
})

// Unknown names, including Object.prototype properties, have no classification.
export function mcpHandlerClassification(name: string): McpHandlerClassification | undefined {
  return Object.hasOwn(MCP_HANDLER_CLASSIFICATION, name) ? MCP_HANDLER_CLASSIFICATION[name] : undefined
}

export class McpHandlerCoverageError extends Error {
  constructor(
    readonly missing: readonly string[],
    readonly stale: readonly string[],
    readonly duplicates: readonly string[]
  ) {
    super(`mcp_handler_classification_invalid: missing=[${missing.join(', ')}]; stale=[${stale.join(', ')}]; duplicates=[${duplicates.join(', ')}]`)
    this.name = 'McpHandlerCoverageError'
  }
}

// Call on the complete registration union, not a selected discovery profile. This
// validates construction only; it is never an authorization decision for tools/call.
export function assertMcpHandlerCoverage(descriptors: readonly { readonly name: string }[]): void {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { name } of descriptors) {
    if (seen.has(name)) duplicates.add(name)
    seen.add(name)
  }
  const missing = [...seen].filter(name => !mcpHandlerClassification(name)).sort()
  const stale = Object.keys(MCP_HANDLER_CLASSIFICATION).filter(name => !seen.has(name)).sort()
  if (missing.length || stale.length || duplicates.size) {
    throw new McpHandlerCoverageError(missing, stale, [...duplicates].sort())
  }
}
