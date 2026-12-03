import test from 'node:test'
import assert from 'node:assert/strict'
import { taskTransitionTool } from '../src/mcp/task-transition.js'
import { readFileSync } from 'node:fs'
import {
  PENDING_TOOL_NAMES,
  TOOL_CONTRACT_VERSION,
  TOOL_PROFILE_IDS,
  ToolProfileError,
  buildToolCatalogue,
  describeCapabilities,
  parseToolProfileId,
  selectProfileTools,
  type ToolDescriptor
} from '../src/mcp/tool-profiles.js'

// Static read of the served manifest's names; no server is started.
function sourceManifestNames(): string[] {
  const source = readFileSync(new URL('../src/mcp/server.ts', import.meta.url), 'utf8')
  const start = source.indexOf('const listTools = () => {')
  const end = source.indexOf('return response', start)
  assert.ok(start > 0 && end > start, 'listTools region not found')
  return [...source.slice(start, end).matchAll(/^ {6}name: '([a-z_]+)'/gm)].map((match) => match[1])
}

function fixtureManifest(names = sourceManifestNames()): ToolDescriptor[] {
  return names.map((name, index) => ({
    name,
    description: `private description ${index}`,
    inputSchema: { type: 'object', properties: { [`field${index}`]: { type: 'string' } } }
  }))
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof ToolProfileError)
    return error.code
  }
  return undefined
}

test('current source manifest is fully placed, with only contract-future tools pending', () => {
  const names = sourceManifestNames()
  assert.equal(names.length, 85)
  const catalogue = buildToolCatalogue(fixtureManifest(names))
  assert.deepEqual([...catalogue.pending], ['codorq_capabilities', 'task_transition'])
  assert.equal(catalogue.homes.size, names.length)
  assert.equal(names.filter(name => name === 'context_directive_protocol').length, 1)
  assert.equal(names.filter(name => name === 'task_release_held_qa_claim').length, 1)
  assert.equal(names.filter(name => name === 'task_recover_source_worktree').length, 1)
  assert.equal(catalogue.homes.get('context_directive_protocol'), 'core')
  assert.equal(catalogue.homes.get('task_release_held_qa_claim'), 'qa')
  assert.equal(catalogue.homes.get('task_recover_source_worktree'), 'lead')
  for (const profile of TOOL_PROFILE_IDS) {
    const served = selectProfileTools(catalogue, profile).map(tool => tool.name)
    assert.ok(served.includes('context_directive_protocol'), `${profile} retains the core protocol descriptor`)
    assert.equal(served.includes('task_release_held_qa_claim'), profile === 'qa' || profile === 'legacy-full',
      `${profile} retains the explicit QA home boundary`)
    assert.equal(served.filter(name => name === 'task_recover_source_worktree').length,
      profile === 'lead' || profile === 'legacy-full' ? 1 : 0,
      `${profile} retains the explicit source recovery home boundary`)
  }
  for (const pending of PENDING_TOOL_NAMES) {
    for (const profile of TOOL_PROFILE_IDS) {
      assert.ok(!selectProfileTools(catalogue, profile).some(({ name }) => name === pending))
    }
  }
})

test('legacy-full returns the given manifest unchanged', () => {
  const manifest = fixtureManifest()
  const before = JSON.stringify(manifest)
  const served = selectProfileTools(buildToolCatalogue(manifest), 'legacy-full')
  assert.equal(served, manifest)
  assert.equal(JSON.stringify(served), before)
})

test('named profiles serve core plus their home tools in manifest order', () => {
  const manifest = fixtureManifest()
  const catalogue = buildToolCatalogue(manifest)
  const order = new Map(manifest.map(({ name }, index) => [name, index]))
  const core = selectProfileTools(catalogue, 'core').map(({ name }) => name)
  assert.equal(core.length, 24)
  assert.ok(core.includes('workspace_my_work') && core.includes('qa_result_add'))
  assert.ok(!core.includes('agent_register') && !core.includes('workspace_claim_lead') && !core.includes('task_graph'))

  const expectedExtra: Record<string, number> = {
    core: 0, identity: 1, worker: 8, reviewer: 1, qa: 1, lead: 29, memory: 14, 'task-authoring': 2, release: 5
  }
  let advancedTotal = 0
  for (const profile of TOOL_PROFILE_IDS.filter((id) => id !== 'legacy-full')) {
    const served = selectProfileTools(catalogue, profile).map(({ name }) => name)
    assert.equal(served.length, core.length + expectedExtra[profile], profile)
    for (const name of core) assert.ok(served.includes(name), `${profile} lacks core ${name}`)
    const indexes = served.map((name) => order.get(name) as number)
    assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b), `${profile} order`)
    advancedTotal += expectedExtra[profile]
  }
  assert.equal(core.length + advancedTotal, manifest.length)
  assert.ok(selectProfileTools(catalogue, 'identity').some(({ name }) => name === 'agent_register'))
  assert.ok(selectProfileTools(catalogue, 'lead').some(({ name }) => name === 'workspace_claim_lead'))
})

test('administrative parking is served only by lead and legacy-full', () => {
  const catalogue = buildToolCatalogue(fixtureManifest())
  assert.equal(catalogue.homes.get('task_administrative_parking'), 'lead')
  const serving = TOOL_PROFILE_IDS.filter((profile) =>
    selectProfileTools(catalogue, profile).some(({ name }) => name === 'task_administrative_parking'))
  assert.deepEqual(serving, ['legacy-full', 'lead'])
})

test('memory_loop has one memory home and stays outside other named profiles', () => {
  const manifest = fixtureManifest()
  assert.equal(manifest.filter(({ name }) => name === 'memory_loop').length, 1)
  const catalogue = buildToolCatalogue(manifest)
  assert.equal(catalogue.homes.get('memory_loop'), 'memory')
  for (const profile of TOOL_PROFILE_IDS) {
    const count = selectProfileTools(catalogue, profile).filter(({ name }) => name === 'memory_loop').length
    assert.equal(count, profile === 'memory' || profile === 'legacy-full' ? 1 : 0, profile)
  }
  assert.deepEqual(describeCapabilities(catalogue, 'memory', { limit: 50 }).tools.filter(({ name }) => name === 'memory_loop'),
    [{ name: 'memory_loop', profile: 'memory' }])
})

test('unknown profiles fail explicitly', () => {
  assert.equal(parseToolProfileId('reviewer'), 'reviewer')
  for (const value of ['admin', 'Legacy-Full', '', undefined, 3]) {
    assert.equal(errorCode(() => parseToolProfileId(value)), 'unknown_tool_profile')
  }
})

test('duplicate, unmapped and missing manifest names are detected', () => {
  const manifest = fixtureManifest()
  assert.equal(errorCode(() => buildToolCatalogue([...manifest, manifest[0]])), 'duplicate_tool')

  try {
    buildToolCatalogue([...manifest, { name: 'brand_new_tool', inputSchema: { type: 'object' } }])
    assert.fail('expected unmapped_tool')
  } catch (error) {
    assert.ok(error instanceof ToolProfileError)
    assert.equal(error.code, 'unmapped_tool')
    assert.deepEqual(error.names, ['brand_new_tool'])
  }

  const withoutTaskGet = manifest.filter(({ name }) => name !== 'task_get')
  try {
    buildToolCatalogue(withoutTaskGet)
    assert.fail('expected missing_tool')
  } catch (error) {
    assert.ok(error instanceof ToolProfileError)
    assert.equal(error.code, 'missing_tool')
    assert.deepEqual(error.names, ['task_get'])
  }
})

test('capabilities input schema is closed and bounded', () => {
  const catalogue = buildToolCatalogue(fixtureManifest())
  const invalid = [
    { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '5' }, { cursor: '' },
    { includeSchemas: 'yes' }, { profile: 'lead' }, { agentId: 'x' }, { name: 'task_get', arguments: {} }, []
  ]
  for (const input of invalid) {
    assert.equal(errorCode(() => describeCapabilities(catalogue, 'core', input)), 'invalid_capabilities_input', JSON.stringify(input))
  }
  assert.equal(describeCapabilities(catalogue, 'core', { limit: 1 }).tools.length, 1)
  assert.equal(describeCapabilities(catalogue, 'core', { limit: 50 }).tools.length, 24)
  assert.equal(describeCapabilities(catalogue, 'core', undefined).tools.length, 20)
})

test('capabilities paging is deterministic and covers the profile exactly once', () => {
  const manifest = fixtureManifest()
  const catalogue = buildToolCatalogue(manifest)
  const collected: string[] = []
  let cursor: string | undefined
  let pages = 0
  do {
    const page = describeCapabilities(catalogue, 'legacy-full', { limit: 50, ...(cursor ? { cursor } : {}) })
    assert.deepEqual(page, describeCapabilities(catalogue, 'legacy-full', { limit: 50, ...(cursor ? { cursor } : {}) }))
    collected.push(...page.tools.map(({ name }) => name))
    cursor = page.nextCursor
    pages += 1
  } while (cursor)
  assert.equal(pages, 2)
  assert.deepEqual(collected, manifest.map(({ name }) => name))
})

test('capabilities cursors fail on garbage, profile switch and overrun', () => {
  const catalogue = buildToolCatalogue(fixtureManifest())
  const first = describeCapabilities(catalogue, 'lead', { limit: 10 })
  assert.ok(first.nextCursor)
  assert.equal(errorCode(() => describeCapabilities(catalogue, 'core', { cursor: first.nextCursor })), 'invalid_cursor')
  for (const cursor of ['not-a-cursor', Buffer.from('{"p":"lead","o":0}').toString('base64url'),
    Buffer.from('{"p":"lead","o":999}').toString('base64url'), Buffer.from('{"p":"lead","o":5,"x":1}').toString('base64url')]) {
    assert.equal(errorCode(() => describeCapabilities(catalogue, 'lead', { cursor })), 'invalid_cursor', cursor)
  }
})

test('capabilities results carry static metadata only', () => {
  const manifest = fixtureManifest()
  const catalogue = buildToolCatalogue(manifest)
  const page = describeCapabilities(catalogue, 'worker', { limit: 50 })
  assert.deepEqual(Object.keys(page).sort(), ['contractVersion', 'profiles', 'tools'])
  assert.equal(page.contractVersion, TOOL_CONTRACT_VERSION)
  assert.deepEqual(page.profiles.map(({ id }) => id), [...TOOL_PROFILE_IDS])
  for (const tool of page.tools) assert.deepEqual(Object.keys(tool).sort(), ['name', 'profile'])
  assert.ok(!JSON.stringify(page).includes('private description'))

  const withSchemas = describeCapabilities(catalogue, 'worker', { limit: 50, includeSchemas: true })
  for (const tool of withSchemas.tools) {
    const source = manifest.find(({ name }) => name === tool.name) as ToolDescriptor
    assert.deepEqual(tool.inputSchema, source.inputSchema)
    assert.notEqual(tool.inputSchema, source.inputSchema)
  }
  ;(withSchemas.tools[0].inputSchema as Record<string, unknown>).type = 'mutated'
  assert.equal(manifest.find(({ name }) => name === withSchemas.tools[0].name)?.inputSchema.type, 'object')
})

// Profile-only task-write plus static discovery, without changing legacy fixtures.
function profiledFixtureManifest(): ToolDescriptor[] {
  return [...fixtureManifest(), taskTransitionTool, { name: 'codorq_capabilities', inputSchema: { type: 'object', additionalProperties: false } }]
}

test('a profiled manifest serves authenticated task_transition and static discovery without pending slots', () => {
  const catalogue = buildToolCatalogue(profiledFixtureManifest())
  assert.deepEqual([...catalogue.pending], [])
  assert.equal(catalogue.homes.get('codorq_capabilities'), 'core')
  assert.equal(selectProfileTools(catalogue, 'core').length, 26)
  for (const profile of TOOL_PROFILE_IDS.filter((id) => id !== 'legacy-full')) {
    const served = selectProfileTools(catalogue, profile).map(({ name }) => name)
    assert.equal(served.at(-1), 'codorq_capabilities', profile)
    assert.equal(served.filter((name) => name === 'codorq_capabilities').length, 1, profile)
    assert.equal(served.filter(name => name === 'task_transition').length, 1, profile)
  }
})

test('capabilities over a profiled manifest page through codorq_capabilities exactly once', () => {
  const catalogue = buildToolCatalogue(profiledFixtureManifest())
  const names: string[] = []
  let cursor: string | undefined
  do {
    const page = describeCapabilities(catalogue, 'qa', { limit: 10, ...(cursor ? { cursor } : {}) })
    names.push(...page.tools.map(({ name }) => name))
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(names, selectProfileTools(catalogue, 'qa').map(({ name }) => name))
  assert.equal(names.filter((name) => name === 'codorq_capabilities').length, 1)
})
