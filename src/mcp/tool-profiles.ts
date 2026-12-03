/**
 * Tool profiles and the static `codorq_capabilities` discovery model
 * (docs/architecture/MCP_TOOL_GUIDANCE_CONTRACT_2026-10-15.md).
 *
 * The MCP server filters `tools/list` through this catalogue for an opted-in profile and answers
 * `codorq_capabilities` from `describeCapabilities` in those sessions only. It selects among
 * descriptors the caller already built, so `legacy-full` hands back the exact manifest it was
 * given. A profile controls discovery only — it never grants an actor, role, workspace or
 * approval; every other call still goes through the existing handler authorization.
 */
import { z } from 'zod'

export const TOOL_CONTRACT_VERSION = '2026-10-15'

export interface ToolDescriptor {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

export const TOOL_PROFILE_IDS = [
  'legacy-full',
  'core',
  'identity',
  'worker',
  'reviewer',
  'qa',
  'lead',
  'memory',
  'task-authoring',
  'release'
] as const

export type ToolProfileId = (typeof TOOL_PROFILE_IDS)[number]
type HomeProfileId = Exclude<ToolProfileId, 'legacy-full'>

export const TOOL_PROFILE_DESCRIPTIONS: Readonly<Record<ToolProfileId, string>> = Object.freeze({
  'legacy-full': 'Every current tool with its current schema; the default during migration.',
  core: 'Identity, check-in, task, review, QA, continuation and channel work.',
  identity: 'Core plus trusted new-agent enrollment.',
  worker: 'Core plus task dependency, readiness, list and agent-capacity maintenance.',
  reviewer: 'Core plus pull request review coordination.',
  qa: 'Core only; QA needs no advanced tools.',
  lead: 'Core plus lead claim, approvals, holds, summary workflow, workspace and lifecycle administration.',
  memory: 'Core plus memory search, capture, candidates and lessons.',
  'task-authoring': 'Core plus task creation and graph decomposition.',
  release: 'Core plus release administration.'
})

// Contract entries the legacy manifest intentionally lacks. Both handlers are appended only
// for opted-in profile sessions; legacy discovery retains these pending slots unchanged.
export const PENDING_TOOL_NAMES: readonly string[] = Object.freeze(['task_transition', 'codorq_capabilities'])

// Each current tool has exactly one home. Advanced profiles serve core plus their own home tools.
const TOOL_HOMES: Readonly<Record<HomeProfileId, readonly string[]>> = Object.freeze({
  core: [
    'workspace_bootstrap', 'workspace_my_work', 'agent_brief_get', 'role_brief_get', 'agent_update',
    'identity_adopt', 'session_start', 'session_heartbeat', 'agent_checkpoint_get', 'context_directive_protocol', 'capture_checkpoint',
    'memory_post_status', 'context_lifecycle_resolve', 'task_get', 'task_update', 'task_activity_ping',
    'task_transition', 'review_finding_create', 'review_finding_list', 'review_finding_update',
    'qa_result_add', 'qa_result_list', 'channel_read', 'channel_post', 'summary_task_brief_get',
    'codorq_capabilities'
  ],
  identity: ['agent_register'],
  worker: [
    'task_dep_add', 'task_dep_remove', 'task_list_by_status', 'task_list_upsert', 'task_ready',
    'task_release_move', 'agent_capacity_report', 'agent_capacity_clear'
  ],
  reviewer: ['pr_review_start'],
  qa: ['task_release_held_qa_claim'],
  lead: [
    'workspace_claim_lead', 'workspace_clear_lead', 'approval_create', 'approval_list_pending',
    'approval_resolve', 'operator_hold_end', 'operator_hold_list', 'operator_hold_set',
    'summary_task_brief_update', 'summary_workflow_approve', 'summary_workflow_release',
    'summary_workflow_start', 'workspace_agent_prompt', 'workspace_brief_get',
    'workspace_consistency_check', 'workspace_group_list', 'workspace_idle_report',
    'workspace_lead_transitions', 'workspace_list', 'workspace_resolve_by_path', 'workspace_set_status',
    'workspace_upsert', 'agent_family_policy_get', 'agent_family_policy_set', 'agent_unregister',
    'session_attach', 'session_plan_attach', 'task_administrative_parking', 'task_recover_source_worktree'
  ],
  memory: [
    'memory_loop',
    'memory_candidate_create', 'memory_candidate_get', 'memory_candidate_list', 'memory_candidate_update',
    'memory_consistency_check', 'memory_flush', 'memory_get', 'memory_upsert', 'save_memory',
    'save_lesson', 'search_memory', 'get_context', 'forget'
  ],
  'task-authoring': ['task_create', 'task_graph'],
  release: ['release_create', 'release_get', 'release_list', 'release_reorder', 'release_update']
})

export type ToolProfileErrorCode =
  | 'unknown_tool_profile'
  | 'duplicate_tool'
  | 'unmapped_tool'
  | 'missing_tool'
  | 'invalid_capabilities_input'
  | 'invalid_cursor'

export class ToolProfileError extends Error {
  constructor(
    readonly code: ToolProfileErrorCode,
    message: string,
    readonly names: readonly string[] = []
  ) {
    super(message)
    this.name = 'ToolProfileError'
  }
}

export interface ToolCatalogue {
  readonly descriptors: readonly ToolDescriptor[]
  readonly homes: ReadonlyMap<string, HomeProfileId>
  // Declared by the contract but absent from the manifest.
  readonly pending: readonly string[]
}

export function isToolProfileId(value: unknown): value is ToolProfileId {
  return typeof value === 'string' && (TOOL_PROFILE_IDS as readonly string[]).includes(value)
}

export function parseToolProfileId(value: unknown): ToolProfileId {
  if (isToolProfileId(value)) return value
  throw new ToolProfileError('unknown_tool_profile', `Unknown tool profile; expected one of ${TOOL_PROFILE_IDS.join(', ')}.`)
}

/**
 * Reads the optional `profile` query parameter of an MCP HTTP request. Omitted returns undefined;
 * a repeated, empty or unknown value fails as `unknown_tool_profile`.
 */
export function parseToolProfileQuery(searchParams: URLSearchParams): ToolProfileId | undefined {
  const values = searchParams.getAll('profile')
  if (values.length === 0) return undefined
  if (values.length > 1) {
    throw new ToolProfileError('unknown_tool_profile', 'The profile query parameter may be given only once.')
  }
  return parseToolProfileId(values[0])
}

function homeIndex(): Map<string, HomeProfileId> {
  const homes = new Map<string, HomeProfileId>()
  const duplicates: string[] = []
  for (const [profile, names] of Object.entries(TOOL_HOMES) as [HomeProfileId, readonly string[]][]) {
    for (const name of names) {
      if (homes.has(name)) duplicates.push(name)
      homes.set(name, profile)
    }
  }
  if (duplicates.length) {
    throw new ToolProfileError('duplicate_tool', 'Tool placed in more than one profile.', duplicates.sort())
  }
  return homes
}

/**
 * Validates the manifest against the profile placement. Fails on a duplicate descriptor name, a
 * descriptor with no home profile, or a placed tool that is neither present nor declared pending.
 */
export function buildToolCatalogue(descriptors: readonly ToolDescriptor[]): ToolCatalogue {
  const seen = new Set<string>()
  const duplicates: string[] = []
  for (const { name } of descriptors) {
    if (seen.has(name)) duplicates.push(name)
    seen.add(name)
  }
  if (duplicates.length) {
    throw new ToolProfileError('duplicate_tool', 'Manifest contains duplicate tool names.', duplicates.sort())
  }

  const homes = homeIndex()
  const unmapped = [...seen].filter((name) => !homes.has(name))
  if (unmapped.length) {
    throw new ToolProfileError('unmapped_tool', 'Manifest tool has no profile placement.', unmapped.sort())
  }
  const absent = [...homes.keys()].filter((name) => !seen.has(name))
  const missing = absent.filter((name) => !PENDING_TOOL_NAMES.includes(name))
  if (missing.length) {
    throw new ToolProfileError('missing_tool', 'Placed tool is not in the manifest and is not declared pending.', missing.sort())
  }

  const servedHomes = new Map([...homes].filter(([name]) => seen.has(name)))
  return Object.freeze({ descriptors, homes: servedHomes, pending: Object.freeze(absent.sort()) })
}

/** Descriptors a profile serves, in manifest order. `legacy-full` returns the manifest itself. */
export function selectProfileTools(catalogue: ToolCatalogue, profile: ToolProfileId): readonly ToolDescriptor[] {
  if (profile === 'legacy-full') return catalogue.descriptors
  return catalogue.descriptors.filter(({ name }) => {
    const home = catalogue.homes.get(name)
    return home === 'core' || home === profile
  })
}

export const CAPABILITIES_MAX_LIMIT = 50
export const CAPABILITIES_DEFAULT_LIMIT = 20

export const capabilitiesInputSchema = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(CAPABILITIES_MAX_LIMIT).optional(),
    includeSchemas: z.boolean().optional()
  })
  .strict()

export type CapabilitiesInput = z.infer<typeof capabilitiesInputSchema>

export interface CapabilitiesResult {
  contractVersion: string
  profiles: { id: ToolProfileId; description: string }[]
  tools: { name: string; profile: HomeProfileId; inputSchema?: Record<string, unknown> }[]
  nextCursor?: string
}

const cursorSchema = z.object({ p: z.enum(TOOL_PROFILE_IDS), o: z.number().int().min(1) }).strict()

function encodeCursor(profile: ToolProfileId, offset: number): string {
  return Buffer.from(JSON.stringify({ p: profile, o: offset })).toString('base64url')
}

function decodeCursor(cursor: string, profile: ToolProfileId, total: number): number {
  let parsed: z.infer<typeof cursorSchema>
  try {
    parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')))
  } catch {
    throw new ToolProfileError('invalid_cursor', 'Cursor is not a capabilities cursor.')
  }
  if (parsed.p !== profile) throw new ToolProfileError('invalid_cursor', 'Cursor belongs to a different profile.')
  if (parsed.o >= total) throw new ToolProfileError('invalid_cursor', 'Cursor is past the end of the tool list.')
  return parsed.o
}

/**
 * The `codorq_capabilities` result for the profile the connection selected out of band. Static
 * metadata only: profile ids, tool names, home profiles and (on request) input schemas.
 */
export function describeCapabilities(
  catalogue: ToolCatalogue,
  profile: ToolProfileId,
  rawInput: unknown
): CapabilitiesResult {
  const parsed = capabilitiesInputSchema.safeParse(rawInput ?? {})
  if (!parsed.success) {
    throw new ToolProfileError('invalid_capabilities_input', 'Capabilities input accepts only cursor, limit (1-50) and includeSchemas.')
  }
  const { cursor, limit = CAPABILITIES_DEFAULT_LIMIT, includeSchemas = false } = parsed.data
  const served = selectProfileTools(catalogue, profile)
  const offset = cursor === undefined ? 0 : decodeCursor(cursor, profile, served.length)
  const end = Math.min(offset + limit, served.length)

  const result: CapabilitiesResult = {
    contractVersion: TOOL_CONTRACT_VERSION,
    profiles: TOOL_PROFILE_IDS.map((id) => ({ id, description: TOOL_PROFILE_DESCRIPTIONS[id] })),
    tools: served.slice(offset, end).map(({ name, inputSchema }) => ({
      name,
      profile: catalogue.homes.get(name) as HomeProfileId,
      ...(includeSchemas ? { inputSchema: structuredClone(inputSchema) } : {})
    }))
  }
  if (end < served.length) result.nextCursor = encodeCursor(profile, end)
  return result
}
