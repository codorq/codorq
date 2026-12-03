import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createConfiguredMcpServer } from '../src/mcp/server.js'
import type { CoreMcpRequestGuard } from '../src/mcp/core-dispatch.js'

test('real SDK core profile keeps static capabilities before guard and every private protocol inside it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'core-sdk-subset-'))
  const keys = ['CODORQ_DIR', 'CODORQ_LOGGING_ENABLED'] as const
  const old = keys.map(key => process.env[key])
  process.env.CODORQ_DIR = dataDir
  process.env.CODORQ_LOGGING_ENABLED = 'false'
  let serviceReads = 0
  const service = new Proxy({}, { get: (_target, key) => {
    serviceReads++
    if (key === 'getAdapter') return () => ({ engine: 'postgres', requirePostgres: () => ({}) })
    throw new Error(`unported service access ${String(key)}`)
  } })
  const protocols: string[] = []
  let tools = 0
  let revoked = false
  const guard: CoreMcpRequestGuard = {
    protocol: async (method, read) => {
      protocols.push(method)
      if (revoked) throw new Error('authentication_required')
      return read()
    },
    tool: async (request, invoke) => {
      tools++
      return invoke(request)
    }
  }
  const server = createConfiguredMcpServer(service as any, { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') }, 'work', () => 'synthetic-transport', () => new Set(), { toolProfile: 'core', coreGuard: guard })
  const afterConstruction = serviceReads
  const client = new Client({ name: 'subset-fixture', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const listed = await client.listTools()
    assert.equal(new Set(listed.tools.map(tool => tool.name)).size, listed.tools.length)
    assert.equal(listed.tools.filter(tool => tool.name === 'task_transition').length, 1)
    assert.equal(listed.tools.filter(tool => tool.name === 'codorq_capabilities').length, 1)
    await client.listResources()
    await client.listPrompts()
    await client.setLoggingLevel('info')
    assert.deepEqual(protocols, ['tools/list', 'resources/list', 'prompts/list', 'logging/setLevel'])
    const capabilities = await client.callTool({ name: 'codorq_capabilities', arguments: {} })
    assert.notEqual(capabilities.isError, true)
    assert.equal(tools, 0, 'static capabilities must not enter private guard.tool')
    for (const name of ['workspace_my_work', 'unknown-private-tool']) {
      const refused = await client.callTool({ name, arguments: {} })
      assert.equal(refused.isError, true)
      assert.deepEqual(refused.content, [{ type: 'text', text: 'core_request_refused' }])
    }
    assert.equal(tools, 2)
    assert.equal(serviceReads, afterConstruction, 'no legacy service lookup after construction')
    revoked = true
    await assert.rejects(client.listTools(), /authentication_required/)
    await assert.rejects(client.listResources(), /authentication_required/)
    await assert.rejects(client.listPrompts(), /authentication_required/)
    await assert.rejects(client.setLoggingLevel('info'), /authentication_required/)
    assert.equal(serviceReads, afterConstruction)
  } finally {
    await client.close()
    await server.close()
    keys.forEach((key, index) => { if (old[index] === undefined) delete process.env[key]; else process.env[key] = old[index] })
    // Fixture evidence is retained; resource-owner cleanup is separately scoped.
  }
})
