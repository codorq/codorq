import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ApprovalRequestRecord } from './approvals.js'
import { TAKEOVER_APPROVAL_TYPE } from './service.js'

// What an agent hands the operator when it asks for a decision (task 3f6ec8e2): the exact Cockpit
// location of this approval and the operator CLI that resolves it, so a bare short id is never the
// whole request.

export const APPROVAL_ID_PREFIX_MIN_LENGTH = 8

// Families whose client runs a line typed as `! <command>` in a local shell, checked against the
// installed clients: Claude Code's bash mode, Codex's "Prefix a command with ! to run it locally",
// and OpenCode switching its prompt to shell mode on a leading `!`. Antigravity has no such mode.
const SHELL_MODE_FAMILIES = new Set(['claude', 'codex', 'opencode'])

export interface ApprovalOperatorLinks {
  url: string
  approveCommand?: string
  denyCommand?: string
  /** True when the commands carry the requesting client's `! ` operator shell prefix. */
  shellModePrefix: boolean
  commandsUnavailableReason?: string
  note: string
}

export function approvalCockpitPath(approval: Pick<ApprovalRequestRecord, 'id' | 'workspaceId'>, namespace?: string): string {
  const params = new URLSearchParams({ ...(namespace ? { namespace } : {}), workspaceId: approval.workspaceId, approvalId: approval.id })
  return `/app?${params.toString()}#home/needs-you`
}

/**
 * The serving runtime's own CLI entry. The build bundles this module into dist/, next to the
 * dist/index.js CLI; run from source there is no built CLI beside it to point at.
 */
export function servingCliEntry(moduleUrl = import.meta.url): string | undefined {
  const entry = join(dirname(fileURLToPath(moduleUrl)), 'index.js')
  return existsSync(entry) ? entry : undefined
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildApprovalOperatorLinks(input: {
  approval: Pick<ApprovalRequestRecord, 'id' | 'workspaceId' | 'requestType'>
  family?: string
  webBaseUrl?: string
  namespace?: string
  cliEntry?: string
}): ApprovalOperatorLinks {
  const path = approvalCockpitPath(input.approval, input.namespace)
  const url = input.webBaseUrl ? `${input.webBaseUrl.replace(/\/+$/, '')}${path}` : path
  const note = 'This is a Codorq workflow approval. It does not grant the client a native command permission.'
  if (input.approval.requestType === TAKEOVER_APPROVAL_TYPE) {
    return { url, shellModePrefix: false, commandsUnavailableReason: 'Identity takeovers are decided in the Cockpit only.', note }
  }
  if (!input.cliEntry) {
    return { url, shellModePrefix: false, commandsUnavailableReason: 'The serving runtime has no built CLI entry; use the Cockpit link.', note }
  }
  // The command decides through this runtime's own API, so it reaches this runtime's backend and
  // namespace whatever store the operator's shell environment would select.
  if (!input.webBaseUrl) {
    return { url, shellModePrefix: false, commandsUnavailableReason: 'The runtime does not know its Cockpit address, so no command can be bound to it; use the Cockpit link.', note }
  }
  const runtime = input.webBaseUrl.replace(/\/+$/, '')
  const shellModePrefix = SHELL_MODE_FAMILIES.has((input.family || '').toLowerCase())
  const command = (verb: 'approve' | 'deny') =>
    `${shellModePrefix ? '! ' : ''}node ${shellQuote(input.cliEntry!)} approval-${verb} ${input.approval.id} --workspace ${shellQuote(input.approval.workspaceId)} --runtime ${shellQuote(runtime)}` +
    (input.namespace ? ` --namespace ${shellQuote(input.namespace)}` : '')
  return { url, approveCommand: command('approve'), denyCommand: command('deny'), shellModePrefix, note }
}

/** A browsable base URL for the Cockpit a server bound to `host` serves. */
export function cockpitBaseUrl(host: string, port: number): string {
  const linkHost = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host
  return `http://${linkHost}:${port}`
}

export type ApprovalReferenceRefusal = 'invalid_reference' | 'not_found' | 'wrong_workspace' | 'ambiguous'

export class ApprovalReferenceError extends Error {
  constructor(readonly code: ApprovalReferenceRefusal, message: string) {
    super(message)
  }
}

type ApprovalHistoryReader = {
  listApprovalHistoryAsync(filters: { workspaceId?: string; idPrefix?: string; limit?: number }): Promise<{ items: ApprovalRequestRecord[]; total: number }>
}

/** Resolves a full id or a unique prefix to exactly one approval of `workspaceId`, or refuses. */
export async function findApprovalForOperator(
  reader: ApprovalHistoryReader,
  input: { workspaceId: string; reference: string }
): Promise<ApprovalRequestRecord> {
  const reference = input.reference.trim().toLowerCase()
  if (!/^[0-9a-f-]+$/.test(reference) || reference.length < APPROVAL_ID_PREFIX_MIN_LENGTH) {
    throw new ApprovalReferenceError('invalid_reference', `Approval reference "${input.reference}" must be a full approval id or at least ${APPROVAL_ID_PREFIX_MIN_LENGTH} leading characters of one.`)
  }
  const inWorkspace = await reader.listApprovalHistoryAsync({ workspaceId: input.workspaceId, idPrefix: reference, limit: 10 })
  if (inWorkspace.total === 1) return inWorkspace.items[0]
  if (inWorkspace.total > 1) {
    throw new ApprovalReferenceError('ambiguous', `Approval reference "${reference}" matches ${inWorkspace.total} approvals in workspace ${input.workspaceId}: ${inWorkspace.items.map((item) => item.id).join(', ')}. Use the full id.`)
  }
  const elsewhere = await reader.listApprovalHistoryAsync({ idPrefix: reference, limit: 10 })
  if (elsewhere.total > 0) {
    const workspaces = [...new Set(elsewhere.items.map((item) => item.workspaceId))].join(', ')
    throw new ApprovalReferenceError('wrong_workspace', `Approval reference "${reference}" is not in workspace ${input.workspaceId}; it matches an approval in ${workspaces}. Nothing was decided.`)
  }
  throw new ApprovalReferenceError('not_found', `No approval matches "${reference}" in workspace ${input.workspaceId}.`)
}

type OperatorApprovalResolver = ApprovalHistoryReader & {
  resolveApprovalRequestAsync(input: unknown, context: { route: 'operator_cli' }): Promise<ApprovalRequestRecord>
}

/** The runtime side of approval-approve/approval-deny: one exact approval of the workspace, or a refusal. */
export async function resolveApprovalForOperator(
  service: OperatorApprovalResolver,
  input: { workspaceId: string; reference: string; status: 'approved' | 'denied'; decidedBy: string; osUser?: string }
): Promise<ApprovalRequestRecord> {
  const approval = await findApprovalForOperator(service, input)
  if (approval.requestType === TAKEOVER_APPROVAL_TYPE) {
    throw new ApprovalReferenceError('invalid_reference', `Approval ${approval.id} is an identity takeover; decide it in the Cockpit. Nothing was decided.`)
  }
  return service.resolveApprovalRequestAsync({
    id: approval.id,
    status: input.status,
    decidedBy: input.decidedBy,
    metadata: { resolvedFrom: 'operator_cli', ...(input.osUser ? { osUser: input.osUser } : {}) }
  }, { route: 'operator_cli' })
}
