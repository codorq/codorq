import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createConfiguredMcpServer, isLoopbackRemoteAddress, resolveVerifiedLocalCliEntry, startMcpHttpServer } from '../src/mcp/server.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDbWithConfig } from './support/memory-db.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runNativeAntigravityHook } from '../scripts/antigravity-native-hook.mjs'
import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

test('isLoopbackRemoteAddress and resolveVerifiedLocalCliEntry fail closed', () => {
  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true)
  assert.equal(isLoopbackRemoteAddress('::1'), true)
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackRemoteAddress('192.168.1.50'), false)
  assert.equal(isLoopbackRemoteAddress(undefined), false)

  const dir = mkdtempSync(join(tmpdir(), 'codorq-cli-entry-'))
  try {
    const distDir = join(dir, 'dist')
    mkdirSync(distDir, { recursive: true })
    const distIndex = join(distDir, 'index.js')
    writeFileSync(distIndex, '// stub\n')
    assert.equal(resolveVerifiedLocalCliEntry({ argv1: distIndex, exists: (p) => p === distIndex }), distIndex)
    assert.equal(resolveVerifiedLocalCliEntry({ argv1: '/missing/dist/index.js', moduleUrl: 'file:///missing/src/mcp/server.ts', exists: () => false }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unbound_caller exposes structured recoveryCli only on bindable local transports, never on remote or sessionless stdio transports', async () => {
  const { db, config } = await createTestMemoryDbWithConfig()
  const service = new MemoryService(db, config)
  const dir = mkdtempSync(join(tmpdir(), `co'dorq "local" `))
  try {
    const distEntry = join(dir, 'dist', 'index.js')
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(distEntry, '// stub\n')
    const paths = {
      dataDir: dir,
      memoryDir: join(dir, 'memory'),
      longTermMemoryPath: join(dir, 'MEMORY.md')
    }
    const wsId = `ws' "1"`
    const agentId = `ag' "1"`
    await service.upsertWorkspace({ id: wsId, title: 'WS Local', paths: [dir], primaryPath: dir })

    // Local bindable transport with spaces and quotes in path/IDs
    {
      const server = createConfiguredMcpServer(service, paths, 'work', () => 't-local', () => new Set(['t-local']), {
        isLocalTransport: true,
        localCliEntry: distEntry
      })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '1.0.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const res = await client.callTool({ name: 'workspace_my_work', arguments: { workspaceId: wsId, agentId } })
      assert.equal(res.isError, true)
      const body = JSON.parse((res.content as any[])[0].text)
      assert.equal(body.error, 'unbound_caller')
      assert.equal(body.recoveryCli?.entry, distEntry)
      assert.deepEqual(body.recoveryCli?.args, [
        distEntry,
        'identity-proof-mint',
        '--workspace', wsId,
        '--agent-id', agentId,
        '--tmux-pane', '$TMUX_PANE',
        '--session', '<runtime session id>'
      ])
      assert.ok(body.message.includes(`'${distEntry.replace(/'/g, `'\\''`)}'`))
      assert.ok(body.message.includes(`--workspace 'ws'\\'' "1"'`))
      assert.ok(body.message.includes(`--agent-id 'ag'\\'' "1"'`))
      await client.close()
      await server.close()
    }

    // Sessionless transport (e.g. stdio where getSessionId() is undefined)
    {
      const server = createConfiguredMcpServer(service, paths, 'work', () => undefined, () => new Set(), {
        isLocalTransport: true,
        localCliEntry: distEntry
      })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '1.0.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const res = await client.callTool({ name: 'workspace_my_work', arguments: { workspaceId: wsId, agentId } })
      assert.equal(res.isError, true)
      const body = JSON.parse((res.content as any[])[0].text)
      assert.equal(body.error, 'unbound_caller')
      assert.equal(body.recoveryCli, undefined)
      assert.ok(!body.message.includes(distEntry))
      await client.close()
      await server.close()
    }

    // Remote transport (isLocalTransport: false)
    {
      const server = createConfiguredMcpServer(service, paths, 'work', () => 't-remote', () => new Set(['t-remote']), {
        isLocalTransport: false,
        localCliEntry: distEntry
      })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '1.0.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const res = await client.callTool({ name: 'workspace_my_work', arguments: { workspaceId: wsId, agentId } })
      assert.equal(res.isError, true)
      const body = JSON.parse((res.content as any[])[0].text)
      assert.equal(body.error, 'unbound_caller')
      assert.equal(body.recoveryCli, undefined)
      assert.ok(!body.message.includes(dir))
      await client.close()
      await server.close()
    }

    // Late sessionId assignment (assigned after server construction, before first tool call)
    {
      let lateSessionId: string | undefined
      const server = createConfiguredMcpServer(service, paths, 'work', () => lateSessionId, () => new Set(lateSessionId ? [lateSessionId] : []), {
        isLocalTransport: true,
        localCliEntry: distEntry
      })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test-client', version: '1.0.0' })
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      lateSessionId = 't-late-assigned'
      const res = await client.callTool({ name: 'workspace_my_work', arguments: { workspaceId: wsId, agentId } })
      assert.equal(res.isError, true)
      const body = JSON.parse((res.content as any[])[0].text)
      assert.equal(body.error, 'unbound_caller')
      assert.equal(body.recoveryCli?.entry, distEntry)
      await client.close()
      await server.close()
    }
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('slow-summary timeout with no prior agentId recovers via pane-agent-resolve, mint, adopt, and workspace_my_work while wrong pane stays refused', async () => {
  const { db, config } = await createTestMemoryDbWithConfig()
  const paneId = '%900042'
  const tmuxSessionName = 'tns-ag-slow-startup'
  const otherPaneId = '%999999'
  const tmuxRunner: TmuxRunner = (args: ReadonlyArray<string>) => {
    if (args[0] === 'list-panes') {
      if (args.includes(IDENTITY_PANE_FORMAT)) {
        return { status: 0, stderr: '', stdout: `${paneId}|1|0|${process.pid}|0|${tmuxSessionName}\n${otherPaneId}|1|1|${process.pid + 10000}|0|${tmuxSessionName}` }
      }
      return { status: 0, stderr: '', stdout: `${paneId}\t${tmuxSessionName}\t1\t0\tpane\t/tmp\tagy\t${process.pid}\t0` }
    }
    if (args[0] === 'display-message' && args.includes('#{pane_pid}')) {
      const target = args[args.indexOf('-t') + 1]
      return target === paneId
        ? { status: 0, stdout: `${process.pid}\n`, stderr: '' }
        : { status: 0, stdout: `${process.pid + 10000}\n`, stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, {
    ...config,
    tmuxRunner,
    processLister: () => [{ pid: process.pid, ppid: 1, command: 'agy' }],
    processStartTimeReader: () => new Date(1792010000000).toISOString()
  })
  const dir = mkdtempSync(join(tmpdir(), 'codorq-ag-timeout-e2e-'))
  try {
    const distEntry = join(dir, 'dist', 'index.js')
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(distEntry, '// stub\n')
    const paths = { dataDir: dir, memoryDir: join(dir, 'memory'), longTermMemoryPath: join(dir, 'MEMORY.md') }
    await service.upsertWorkspace({ id: 'ws-ag', title: 'WS AG', paths: [dir], primaryPath: dir })

    const reg = await service.registerAgentInstance({
      workspaceId: 'ws-ag',
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'conv-ag-1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: 'ws-ag',
      agentId: reg.id,
      sessionId: 'conv-ag-1',
      primaryPaneId: paneId,
      tmuxSessionName,
      primaryWindowIndex: 1
    })

    // 1. Hook times out on startup_summary with no prior agentId in caller context
    const hookOut = runNativeAntigravityHook(
      { invocationNum: 0, conversationId: 'conv-ag-1' },
      'start',
      {
        owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 },
        resolveProject: () => ({ ok: true, projectPath: dir, source: 'client_cwd' }),
        diagnostic: () => {},
        cwd: '/unrelated-cwd',
        rootDir: dir,
        env: {},
        exists: (p: string) => p === distEntry,
        probe: (_cmd: string, args: string[]) => {
          if (args.includes('workspace-resolve')) return { status: 0, stdout: JSON.stringify({ ok: true, workspace: { id: 'ws-ag' } }) }
          if (args[0].endsWith('session-start-summary.mjs')) {
            return { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' }
          }
          return { status: 0, stdout: '' }
        }
      }
    ) as any
    const msg = hookOut.injectSteps[0].ephemeralMessage
    assert.match(msg, /pane-agent-resolve --workspace ws-ag --family antigravity --tmux-pane '%900042'/)

    // 2. Caller resolves canonical agentId from pane evidence
    const resolved = await service.resolveAgentForPaneEvidenceAsync({
      workspaceId: 'ws-ag',
      family: 'antigravity',
      tmuxPane: '%900042'
    })
    assert.equal(resolved.agentId, reg.id)

    // 3. Wrong pane cannot mint proof
    const wrongPaneMint = await service.mintIdentityProofAsync({
      workspaceId: 'ws-ag',
      agentId: resolved.agentId!,
      tmuxPaneId: '%999999',
      hookSessionId: 'conv-ag-1',
      callerPid: process.pid
    })
    assert.equal(wrongPaneMint.ok, false)

    // 4. Correct pane mints single-use proof, adopts transport, and reaches authenticated workspace_my_work
    const minted = await service.mintIdentityProofAsync({
      workspaceId: 'ws-ag',
      agentId: resolved.agentId!,
      tmuxPaneId: '%900042',
      hookSessionId: 'conv-ag-1',
      callerPid: process.pid
    })
    assert.equal(minted.ok, true)
    if (!minted.ok) throw new Error('expected minted proof')

    const server = createConfiguredMcpServer(service, paths, 'work', () => 't-ag-1', () => new Set(['t-ag-1']), {
      isLocalTransport: true,
      localCliEntry: distEntry
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    const adoptRes = await client.callTool({
      name: 'identity_adopt',
      arguments: { workspaceId: 'ws-ag', agentId: resolved.agentId!, proof: minted.proof }
    })
    assert.equal(adoptRes.isError, undefined)

    const workRes = await client.callTool({
      name: 'workspace_my_work',
      arguments: { workspaceId: 'ws-ag', agentId: resolved.agentId!, cursor: 'full' }
    })
    assert.equal(workRes.isError, undefined)
    await client.close()
    await server.close()
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fresh loopback HTTP initialize followed by unbound workspace_my_work includes verified recoveryCli', async () => {
  const { db, config } = await createTestMemoryDbWithConfig()
  const service = new MemoryService(db, config)
  const dir = mkdtempSync(join(tmpdir(), 'codorq-http-fresh-'))
  const paths = { dataDir: dir, memoryDir: join(dir, 'memory'), longTermMemoryPath: join(dir, 'MEMORY.md') }
  const runtime = await startMcpHttpServer(service, paths, { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health' })
  try {
    const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    const initRes = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ag-test', version: '1.0.0' } }
      })
    })
    assert.equal(initRes.status, 200)
    const mcpSessionId = initRes.headers.get('mcp-session-id')
    assert.ok(mcpSessionId)

    const callRes = await fetch(base, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId! },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'workspace_my_work', arguments: { workspaceId: 'ws-fresh', agentId: 'antigravity-ws-fresh-1' } }
      })
    })
    assert.equal(callRes.status, 200)
    const rawText = await callRes.text()
    const payloadLine = rawText.split('\n').find((line) => line.startsWith('data: '))
    const rpc = JSON.parse(payloadLine ? payloadLine.slice('data: '.length) : rawText)
    assert.equal(rpc.result.isError, true)
    const body = JSON.parse(rpc.result.content[0].text)
    assert.equal(body.error, 'unbound_caller')
    assert.ok(body.recoveryCli?.entry.endsWith('/dist/index.js'))
    assert.match(body.message, /Verified local serving CLI:/)
  } finally {
    await runtime.close()
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
