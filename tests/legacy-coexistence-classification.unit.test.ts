import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { PostgresCredentialTransaction } from '../src/core/credentials/postgres-store.js'
import { hashIdentityProofToken } from '../src/core/identity-proofs.js'
import { classifyLegacyRequest, collectActorArguments, LEGACY_ACTOR_ARGUMENT_KEYS, legacyRequestResolver } from '../src/mcp/legacy-coexistence.js'

// Request classification and fence actor resolution for explicit legacy coexistence
// (accepted fit proposal 982bd68a with review changes C1-C5). Pure: a fake transaction
// answers the two queries the resolver issues.

const call = (name: string, args?: Record<string, unknown>, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...(args ? { arguments: args } : {}) } })
const rpc = (method: string, id = 1) => ({ jsonrpc: '2.0', id, method })
const post = (body: unknown, bound = false) => classifyLegacyRequest({ httpMethod: 'POST', body, bound })
const refused = (fn: () => unknown) => assert.throws(fn, /core_credential_required/)

test('C1: GET and DELETE are protocol before any binding and bound after; other methods refuse', () => {
  for (const httpMethod of ['GET', 'DELETE']) {
    assert.deepEqual(classifyLegacyRequest({ httpMethod, bound: false }), { argumentActors: [], proofTokens: [], allowEmpty: true })
    assert.equal(classifyLegacyRequest({ httpMethod, bound: true }).allowEmpty, false)
  }
  for (const httpMethod of ['PUT', 'PATCH', 'OPTIONS', 'HEAD']) refused(() => classifyLegacyRequest({ httpMethod, bound: false }))
})

test('unbound protocol methods and verified reads may name no actor; nothing else unbound may', () => {
  for (const method of ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'resources/list', 'prompts/list']) {
    assert.equal(post(rpc(method)).allowEmpty, true, method)
  }
  assert.equal(post(call('workspace_resolve_by_path', { projectPath: '/w' })).allowEmpty, true)
  assert.equal(post(call('codorq_capabilities')).allowEmpty, true)
  // Bound traffic never accepts an empty set.
  assert.equal(post(rpc('tools/list'), true).allowEmpty, false)
})

test('C2: an unbound tools/call outside the bind tools and the read-only allowlist refuses before dispatch', () => {
  for (const name of ['task_update', 'channel_post', 'review_finding_create', 'qa_result_add', 'memory_post_status', 'role_brief_get', 'task_get', 'unknown_tool']) {
    refused(() => post(call(name, { workspaceId: 'w' })))
  }
  // workspace_my_work binds only with a proof; without one it acknowledges and is refused unbound.
  refused(() => post(call('workspace_my_work', { workspaceId: 'w', agentId: 'a' })))
  // Other JSON-RPC methods and client responses need an established session.
  refused(() => post(rpc('resources/read')))
  refused(() => post({ jsonrpc: '2.0', id: 7, result: {} }))
  assert.doesNotThrow(() => post(rpc('resources/read'), true))
  assert.doesNotThrow(() => post(call('task_update', { taskId: 't' }), true))
})

test('bind calls must name their target; a fresh registration may not, and only alone', () => {
  assert.deepEqual(post(call('session_start', { agentId: 'legacy-a' })), { argumentActors: ['legacy-a'], proofTokens: [], allowEmpty: false })
  assert.equal(post(call('session_start', { workspaceId: 'w' })).allowEmpty, false)
  assert.equal(post(call('agent_register', { workspaceId: 'w', roles: ['dev'] })).allowEmpty, true)
  assert.equal(post([call('agent_register', { workspaceId: 'w' }, 1), call('session_start', { workspaceId: 'w' }, 2)]).allowEmpty, false)
  assert.deepEqual(post(call('workspace_my_work', { workspaceId: 'w', agentId: 'a', identityProof: 'tok' })), { argumentActors: ['a'], proofTokens: ['tok'], allowEmpty: false })
  refused(() => post(call('identity_adopt', { agentId: 'a', proof: 42 })))
})

test('registration reclaim aliases in metadata widen the fence; a pane-only registration is fenced at its writes', () => {
  for (const key of ['warmStartFrom', 'warmRestartFrom', 'previousId']) {
    assert.deepEqual(post(call('agent_register', { workspaceId: 'w', metadata: { [key]: 'prior-a' } })), { argumentActors: ['prior-a'], proofTokens: [], allowEmpty: false }, key)
  }
  // Pane coordinates name no actor here; registration's own write fence names the agent it
  // reclaims (see legacy-identity-write-fence static guard).
  assert.equal(post(call('agent_register', { workspaceId: 'w', primaryPaneId: '%900009', tmuxSessionName: 'tns-coexistence-classify', tmuxPaneIndex: 1 })).allowEmpty, true)
})

test('static: every reclaim alias registration reads from metadata widens the fence', () => {
  const source = readFileSync(new URL('../src/core/service.ts', import.meta.url), 'utf8')
  const aliasLines = source.split('\n').filter(line => line.includes('metadata?.warmStartFrom'))
  const keys = new Set(aliasLines.flatMap(line => [...line.matchAll(/metadata\?\.(\w+)/g)].map(match => match[1])))
  assert.ok(keys.has('warmRestartFrom') && keys.has('previousId'), 'positive control: the alias chain is found')
  for (const key of keys) assert.ok(LEGACY_ACTOR_ARGUMENT_KEYS.has(key), `${key} must widen the legacy fence`)
})

test('batches are classified element by element: one refused element refuses the batch', () => {
  refused(() => post([rpc('initialize', 1), call('task_update', { taskId: 't' }, 2)]))
  refused(() => post([call('agent_register', { workspaceId: 'w' }, 1), call('channel_post', { sender: 'x' }, 2)]))
  refused(() => post([]))
  refused(() => post([{ id: 1, method: 'ping' }]))
})

test('C3: every actor-attributing argument widens the fence, nested and on bound transports', () => {
  const request = post(call('task_update', {
    taskId: 't', actorAgentId: 'actor-b', assignedAgentId: 'assignee-c',
    assignmentRecovery: { replacementAgentId: 'replacement-d' }, metadata: { warmStartFrom: 'prior-e' }
  }), true)
  assert.deepEqual(request.argumentActors, ['actor-b', 'assignee-c', 'prior-e', 'replacement-d'])
  assert.deepEqual([...collectActorArguments({ agentIds: ['p', 'q', ''], sender: ' s ', agentId: null })].sort(), ['p', 'q', 's'])
})

test('static: every agent-naming key in the MCP tool schemas is collected by the fence', () => {
  const source = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8')
  // Both the zod schemas and the advertised JSON input schemas (`key: { type: ... }`).
  const keys = new Set([...source.matchAll(/\b([A-Za-z]*(?:AgentId|agentId|AgentIds|agentIds)|sender|warmStartFrom)\b\s*:\s*(?:z\.|\{\s*type:)/g)].map(match => match[1]))
  assert.ok(keys.size >= 8, 'positive control: the schema scan finds the known keys')
  for (const key of keys) assert.ok(LEGACY_ACTOR_ARGUMENT_KEYS.has(key), `${key} must widen the legacy fence`)
})

function fakeTx(rows: { binding?: string[]; proofs?: Record<string, string> }) {
  const queries: string[] = []
  const tx = {
    query: async (sql: string, params: unknown[]) => {
      queries.push(sql)
      if (sql.includes('FROM identity_proofs')) {
        const hit = Object.entries(rows.proofs ?? {}).find(([token]) => hashIdentityProofToken(token) === params[0])
        return { rows: hit ? [{ agentId: hit[1] }] : [] }
      }
      return { rows: (rows.binding ?? []).map(agentId => ({ agentId })) }
    }
  } as unknown as PostgresCredentialTransaction
  return { tx, queries }
}

test('P3: an unbound transport with an allowed empty request resolves no actor; bound needs one', async () => {
  const everBound = new Set<string>()
  const empty = legacyRequestResolver({ transportId: 't1', runtimeSessionIds: () => [], everBound, request: post(rpc('initialize')) })
  assert.deepEqual(await empty(fakeTx({}).tx), [])
  const boundRequest = legacyRequestResolver({ transportId: 't1', runtimeSessionIds: () => [], everBound, request: post(rpc('tools/list'), true) })
  await assert.rejects(boundRequest(fakeTx({}).tx), /core_credential_required/)
})

test('P3 sticky binding: once bound, a cleared row is fenced by the remembered actor, never unbound', async () => {
  const everBound = new Set<string>()
  const first = legacyRequestResolver({ transportId: 't1', runtimeSessionIds: () => ['rs-1'], everBound, request: post(rpc('tools/list'), true) })
  assert.deepEqual(await first(fakeTx({ binding: ['legacy-a'] }).tx), ['legacy-a'])
  // Cutover cleared mcp_transport_session_id; the next request still names legacy-a, even if the
  // caller misclassified it as unbound.
  const later = legacyRequestResolver({ transportId: 't1', runtimeSessionIds: () => [], everBound, request: post(rpc('initialize')) })
  assert.deepEqual(await later(fakeTx({}).tx), ['legacy-a'])
})

test('P4: proof-row and argument agents are both fenced; a missing proof row refuses', async () => {
  const request = post(call('identity_adopt', { workspaceId: 'w', agentId: 'claimed-a', proof: 'tok-1' }))
  const resolve = legacyRequestResolver({ transportId: 't1', runtimeSessionIds: () => [], everBound: new Set(), request })
  assert.deepEqual(await resolve(fakeTx({ proofs: { 'tok-1': 'stored-b' } }).tx), ['claimed-a', 'stored-b'])
  await assert.rejects(resolve(fakeTx({ proofs: {} }).tx), /core_credential_required/)
})
