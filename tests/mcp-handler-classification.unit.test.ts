import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  MCP_HANDLER_CLASSIFICATION,
  McpHandlerCoverageError,
  assertMcpHandlerCoverage,
  mcpHandlerClassification
} from '../src/mcp/handler-classification.js'

// Read actual registration source without importing the MCP server, its services,
// native DB adapters or transports. These boundaries deliberately fail if renamed.
const serverSource = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8')
const transitionSource = readFileSync(new URL('../src/mcp/task-transition.ts', import.meta.url), 'utf8')
function region(source: string, start: string, end: string): string {
  const a = source.indexOf(start)
  const b = source.indexOf(end, a)
  assert.ok(a >= 0 && b > a, `registration source boundary missing: ${start}`)
  return source.slice(a, b)
}
function names(source: string): string[] {
  return [...source.matchAll(/\bname: '([a-z_]+)'/g)].map(match => match[1])
}
function registeredNames(): string[] {
  return [
    ...names(region(serverSource, 'const listTools = () => {', 'return response')),
    ...names(region(serverSource, 'const capabilitiesTool = {', 'function mcpRegistrationDescriptors()')),
    ...names(region(transitionSource, 'export const taskTransitionTool = {', 'export class TaskTransitionRefusal'))
  ]
}
const descriptors = () => registeredNames().map(name => ({ name }))

test('handler coverage enumerates every legacy and profiled-only registration', () => {
  const union = region(serverSource, 'function mcpRegistrationDescriptors()', 'let handlerCoverageValidated')
  assert.match(union, /return \[\.\.\.listTools\(\)\.tools, taskTransitionTool, capabilitiesTool\]/)
  const all = registeredNames()
  assert.equal(new Set(all).size, all.length, 'actual descriptors have no duplicate names')
  assert.deepEqual(Object.keys(MCP_HANDLER_CLASSIFICATION).sort(), [...all].sort())
  assert.doesNotThrow(() => assertMcpHandlerCoverage(descriptors()))
  for (const name of ['task_administrative_parking', 'task_transition', 'codorq_capabilities']) {
    assert.ok(all.includes(name), `${name} participates in complete coverage`)
  }
})

test('the workspace memory loop is registered once without adopting mixed credential side effects', () => {
  assert.equal(registeredNames().filter(name => name === 'memory_loop').length, 1)
  assert.deepEqual(mcpHandlerClassification('memory_loop'), { denied: 'unclassified-side-effects' })
  assert.doesNotThrow(() => assertMcpHandlerCoverage(descriptors()))
})

test('new legacy or profiled-only registrations fail coverage with precise missing names', () => {
  for (const name of ['fixture_legacy_new', 'fixture_profiled_new']) {
    assert.throws(() => assertMcpHandlerCoverage([...descriptors(), { name }]), (error: unknown) => {
      assert.ok(error instanceof McpHandlerCoverageError)
      assert.deepEqual(error.missing, [name])
      assert.deepEqual(error.stale, [])
      assert.deepEqual(error.duplicates, [])
      assert.match(error.message, /mcp_handler_classification_invalid/)
      return true
    })
  }
})

test('omitted and duplicated registrations fail instead of hiding stale policy entries', () => {
  assert.throws(() => assertMcpHandlerCoverage(descriptors().filter(({ name }) => name !== 'task_transition')), (error: unknown) => {
    assert.ok(error instanceof McpHandlerCoverageError)
    assert.deepEqual(error.stale, ['task_transition'])
    return true
  })
  assert.throws(() => assertMcpHandlerCoverage([...descriptors(), { name: 'task_get' }]), (error: unknown) => {
    assert.ok(error instanceof McpHandlerCoverageError)
    assert.deepEqual(error.duplicates, ['task_get'])
    return true
  })
})

test('unknown and prototype names have no public or private classification', () => {
  for (const name of ['fixture_unknown', '__proto__', 'constructor', 'toString']) {
    assert.equal(mcpHandlerClassification(name), undefined)
    assert.throws(() => assertMcpHandlerCoverage([...descriptors(), { name }]), McpHandlerCoverageError)
  }
})

test('all held rules retain exact scope target and denial values', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/mcp-held-policy-80.json', import.meta.url), 'utf8')) as {
    sourceCommit: string
    rules: Record<string, unknown>
  }
  assert.equal(fixture.sourceCommit, '25b65b3afe9fa85533952f92ff2f8ba34c7c446b')
  assert.equal(Object.keys(fixture.rules).length, 80, 'historical preimage size, not current registration size')
  for (const [name, rule] of Object.entries(fixture.rules)) assert.deepEqual(mcpHandlerClassification(name), rule, name)
  assert.deepEqual(Object.keys(MCP_HANDLER_CLASSIFICATION).filter(name => !Object.hasOwn(fixture.rules, name)).sort(), [
    'codorq_capabilities', 'context_directive_protocol', 'memory_loop', 'task_administrative_parking', 'task_recover_source_worktree', 'task_release_held_qa_claim', 'task_transition'
  ])
})

test('static discovery task write and administrative parking remain distinct classifications', () => {
  assert.deepEqual(mcpHandlerClassification('codorq_capabilities'), { public: 'static-metadata' })
  assert.deepEqual(mcpHandlerClassification('task_transition'), { scope: 'task:write', target: 'task' })
  assert.deepEqual(mcpHandlerClassification('task_administrative_parking'), { denied: 'operator' })
  assert.deepEqual(mcpHandlerClassification('context_directive_protocol'), { denied: 'legacy-enrollment' })
  assert.deepEqual(mcpHandlerClassification('task_release_held_qa_claim'), { scope: 'qa:write', target: 'task' })
  assert.deepEqual(mcpHandlerClassification('task_recover_source_worktree'), { denied: 'operator' })
  assert.deepEqual(Object.entries(MCP_HANDLER_CLASSIFICATION).filter(([, rule]) => 'public' in rule).map(([name]) => name), ['codorq_capabilities'])
})

test('canonical coverage module has no service transport database or credential imports', () => {
  const source = readFileSync(new URL('../src/mcp/handler-classification.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /^import /m)
  const call = region(serverSource, 'server.setRequestHandler(CallToolRequestSchema', 'return server')
  assert.doesNotMatch(call, /assertMcpHandlerCoverage|mcpHandlerClassification|MCP_HANDLER_CLASSIFICATION/)
  assert.match(call, /toolProfile !== 'legacy-full' && request.params.name === 'codorq_capabilities'/)
  assert.ok(call.indexOf('return capabilitiesCallResult') < call.indexOf('trackMemoryToolCall'))
})

test('coverage runs once before runtime effects and never in session or call handlers', () => {
  for (const name of ['startMcpServer', 'startMcpHttpServer']) {
    const start = serverSource.indexOf(`export async function ${name}(`)
    const body = serverSource.indexOf('  assertMcpRegistrationCoverageOnce()', start)
    const memory = serverSource.indexOf('  ensureMemoryFiles(', start)
    const watcher = serverSource.indexOf('  const watcher = startMemorySyncWatcher(', start)
    assert.ok(start >= 0 && body > start && body < memory && body < watcher, name)
  }
  const guard = region(serverSource, 'let handlerCoverageValidated', 'export async function startMcpServer')
  assert.ok(guard.indexOf('if (handlerCoverageValidated) return') < guard.indexOf('assertMcpHandlerCoverage('))
  assert.ok(guard.indexOf('handlerCoverageValidated = true') > guard.indexOf('assertMcpHandlerCoverage('))
  const factory = serverSource.slice(serverSource.indexOf('export function createConfiguredMcpServer('))
  assert.doesNotMatch(factory, /assertMcpRegistrationCoverageOnce|assertMcpHandlerCoverage/)
})
