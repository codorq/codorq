import type { PostgresCredentialTransaction } from '../core/credentials/postgres-store.js'
import { CoreCredentialRequiredError } from '../core/credentials/legacy-fence.js'
import { legacyBindingActors } from '../core/credentials/legacy-context.js'
import { hashIdentityProofToken } from '../core/identity-proofs.js'

// Explicit legacy coexistence for the guarded HTTP transport (task 94812358, accepted fit
// proposal 982bd68a with review changes C1-C5). The fence is a mode/generation fence, never
// authentication: every legacy request names every actor it can affect, and names none only
// when that is a positive fact about the request. Argument and proof ids only widen the set.

// Protocol methods with no durable effect, served before any binding.
const PROTOCOL_METHODS: ReadonlySet<string> = new Set([
  'initialize', 'notifications/initialized', 'notifications/cancelled', 'ping', 'tools/list', 'resources/list', 'prompts/list'
])

// Tools that establish a binding. Their targets are named by arguments or a stored proof.
const BIND_TOOLS: ReadonlySet<string> = new Set(['agent_register', 'identity_adopt', 'session_start', 'session_attach', 'workspace_my_work'])

// Verified effect-free reads an unbound transport may call. Default deny: a tool is listed
// only after its handler was read and found to write nothing durable.
const UNBOUND_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['codorq_capabilities', 'workspace_resolve_by_path'])

// Every tool-argument key that names an agent, at any depth, including registration's reclaim
// aliases in metadata. Over-collection only widens the fence; a key added to a tool schema or to
// the reclaim alias chain must be listed here (static guard tests).
export const LEGACY_ACTOR_ARGUMENT_KEYS: ReadonlySet<string> = new Set([
  'agentId', 'actorAgentId', 'assignedAgentId', 'authorAgentId', 'replacementAgentId', 'replacedByAgentId',
  'priorAgentId', 'warmStartFrom', 'warmRestartFrom', 'previousId', 'sender', 'agentIds'
])

const PROOF_ARGUMENT: Readonly<Record<string, string>> = { identity_adopt: 'proof', workspace_my_work: 'identityProof' }

export interface LegacyRequestActors {
  argumentActors: string[]
  proofTokens: string[]
  // True only for an unbound transport whose request provably affects no actor.
  allowEmpty: boolean
}

function refuse(): never { throw new CoreCredentialRequiredError() }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function collectActorArguments(value: unknown, into = new Set<string>(), depth = 0): Set<string> {
  if (depth > 4) refuse()
  if (Array.isArray(value)) { for (const item of value) collectActorArguments(item, into, depth + 1); return into }
  if (!isRecord(value)) return into
  for (const [key, child] of Object.entries(value)) {
    if (LEGACY_ACTOR_ARGUMENT_KEYS.has(key)) {
      for (const id of Array.isArray(child) ? child : [child]) if (typeof id === 'string' && id.trim()) into.add(id.trim())
    }
    if (typeof child === 'object' && child !== null) collectActorArguments(child, into, depth + 1)
  }
  return into
}

// C1: every HTTP method is classified explicitly; P2/C2: every JSON-RPC element of a POST is.
export function classifyLegacyRequest(input: { httpMethod: string; body?: unknown; bound: boolean }): LegacyRequestActors {
  const method = input.httpMethod.toUpperCase()
  if (method === 'GET' || method === 'DELETE') return { argumentActors: [], proofTokens: [], allowEmpty: !input.bound }
  if (method !== 'POST') refuse()
  const messages = Array.isArray(input.body) ? input.body : [input.body]
  if (!messages.length) refuse()
  const actors = new Set<string>()
  const proofs = new Set<string>()
  const binds = new Set<string>()
  for (const message of messages) {
    if (!isRecord(message) || message.jsonrpc !== '2.0') refuse()
    if (typeof message.method !== 'string') {
      // A client response to a server request belongs to an established session only.
      if (!input.bound) refuse()
      continue
    }
    if (PROTOCOL_METHODS.has(message.method)) continue
    if (message.method !== 'tools/call') {
      if (!input.bound) refuse()
      continue
    }
    const params = isRecord(message.params) ? message.params : refuse()
    const name = typeof params.name === 'string' ? params.name : refuse()
    const args = params.arguments === undefined ? {} : isRecord(params.arguments) ? params.arguments : refuse()
    const proofKey = PROOF_ARGUMENT[name]
    const proof = proofKey ? args[proofKey] : undefined
    if (proof !== undefined && (typeof proof !== 'string' || !proof)) refuse()
    if (!input.bound) {
      const bind = BIND_TOOLS.has(name) && (name !== 'workspace_my_work' || typeof proof === 'string')
      if (!bind && !UNBOUND_READ_ONLY_TOOLS.has(name)) refuse()
      if (bind) binds.add(name)
    }
    collectActorArguments(args, actors)
    if (typeof proof === 'string') proofs.add(proof)
  }
  // Unbound and naming no actor: protocol and verified reads affect none. A registration that
  // names no actor may still reclaim one by pane coordinates, so this exception is not a "no
  // actor" fact for the effect: registration's row writes run in the mode fence and name the
  // agent actually reclaimed and every occupant of the target session. Any other bind call must
  // name its target.
  const allowEmpty = !input.bound && !actors.size && !proofs.size && [...binds].every(name => name === 'agent_register')
  return { argumentActors: [...actors].sort(), proofTokens: [...proofs].sort(), allowEmpty }
}

// P3/P4: the fence resolver for one request or output enqueue. The binding is sticky: once a
// transport resolved an actor, an empty binding (cutover cleared the row) never reads as unbound.
export function legacyRequestResolver(input: {
  transportId: string | undefined
  runtimeSessionIds: () => string[]
  everBound: Set<string>
  request: LegacyRequestActors
}): (tx: PostgresCredentialTransaction) => Promise<string[]> {
  return async tx => {
    const bound = await legacyBindingActors(tx, { runtimeSessionIds: input.runtimeSessionIds(), transportId: input.transportId })
    const proofAgents: string[] = []
    for (const token of input.request.proofTokens) {
      const row = await tx.query<{ agentId: string }>('SELECT agent_id AS "agentId" FROM identity_proofs WHERE token_hash = $1', [hashIdentityProofToken(token)])
      if (row.rows.length !== 1 || !row.rows[0].agentId) refuse()
      proofAgents.push(row.rows[0].agentId)
    }
    for (const id of bound) input.everBound.add(id)
    const actors = [...new Set([...input.everBound, ...input.request.argumentActors, ...proofAgents])].sort()
    if (!actors.length && !input.request.allowEmpty) refuse()
    return actors
  }
}
