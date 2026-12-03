import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MemoryConfig } from '../../src/config.js'
import { MemoryService } from '../../src/core/service.js'
import { MemoryDb } from '../../src/db/index.js'
import { startMcpHttpServer } from '../../src/mcp/server.js'
import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../../src/terminal/tmux-orchestrator.js'
import { identityProcesses } from './identity-process-fixture.js'

export const WORKFLOW_PANE = '%900041'
export const OTHER_WORKFLOW_PANE = '%900042'
const paneRoots: Record<string, number> = {
  [WORKFLOW_PANE]: identityProcesses.ids.paneRoot,
  [OTHER_WORKFLOW_PANE]: identityProcesses.ids.otherPaneRoot
}
const paneCallers: Record<string, number> = {
  [WORKFLOW_PANE]: identityProcesses.ids.inPane,
  [OTHER_WORKFLOW_PANE]: identityProcesses.ids.otherInPane
}

// All terminal and process inspection is injected. This fixture never runs tmux or a CLI.
const tmuxRunner: TmuxRunner = (args) => {
  if (args[0] === 'list-panes') {
    return {
      status: 0, stderr: '',
      stdout: Object.entries(paneRoots).map(([pane, pid], index) => args.includes(IDENTITY_PANE_FORMAT)
        ? `${pane}|1|${index}|${pid}|0|tns-workflow-auth`
        : `${pane}\ttns-workflow-auth\t1\t${index}\tpane\t/tmp/workflow-fixture\tclaude\t${pid}\t0`).join('\n')
    }
  }
  if (args[0] === 'display-message' && args.includes('#{pane_pid}')) {
    const pid = paneRoots[args[args.indexOf('-t') + 1]]
    return { status: pid ? 0 : 1, stdout: pid ? `${pid}\n` : '', stderr: '' }
  }
  return { status: 0, stdout: '', stderr: '' }
}

export async function withSummaryWorkflowRuntime<T>(fn: (h: {
  base: string
  service: MemoryService
  workspaceId: string
  leadId: string
  leadSessionId: string
  leadTransport: string
  openTransport: () => Promise<string>
  adopt: (agentId: string, sessionId: string, pane?: string, workspaceId?: string) => Promise<string>
  tool: (transport: string, name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string; payload: any }>
}) => Promise<T>): Promise<T> {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-summary-workflow-auth-'))
  const paths = { dataDir, memoryDir: join(dataDir, 'memory'), longTermMemoryPath: join(dataDir, 'MEMORY.md') }
  // MemoryDb only consumes these three fields for SQLite. Avoid the generic fixture-root
  // helper and its stale-root reaper; all mirrors are private before service construction.
  const db = new MemoryDb({ dbEngine: 'sqlite', dbPath: ':memory:', dataDir } as MemoryConfig)
  await db.init()
  const service = new MemoryService(db, {
    ...paths,
    namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private',
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    tmuxRunner,
    processLister: (root) => identityProcesses.processTable(root, 'claude'),
    processStartTimeReader: () => new Date(1792010000000).toISOString(),
    hostMachineIdReader: () => 'machine-workflow-fixture',
    schedulerDisabled: true, autoContinueDisabled: true, backgroundTimersDisabled: true,
    agentWorktree: { enabled: false }
  })
  // MCP loads logging/channel configuration from the environment as well as paths.
  // Keep those effects in this private root even when run from a bound production pane.
  const isolatedEnv = {
    NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite', CODORQ_DIR: dataDir,
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_LOGGING_DIR: join(dataDir, 'logs'),
    CODORQ_CHANNEL_SOCKET: join(dataDir, 'channel.sock'), CODORQ_CHANNEL_STATE_DIR: join(dataDir, 'channel-state'),
    CODORQ_NAMESPACE: 'work'
  }
  const previousEnv = Object.fromEntries(Object.keys(isolatedEnv).map(key => [key, process.env[key]]))
  const previousUmask = process.umask()
  Object.assign(process.env, isolatedEnv)
  let runtime: Awaited<ReturnType<typeof startMcpHttpServer>> | undefined
  try {
    runtime = await startMcpHttpServer(service, paths, { host: '127.0.0.1', port: 0, path: '/mcp', healthPath: '/health', namespace: 'work' })
    const base = `http://${runtime.host}:${runtime.port}${runtime.path}`
    let requestId = 0
    const rpc = async (transport: string | undefined, method: string, params: Record<string, unknown>) => {
      const response = await fetch(base, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Connection: 'close', Accept: 'application/json, text/event-stream',
          ...(transport ? { 'Mcp-Session-Id': transport } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params })
      })
      assert.equal(response.status, 200)
      const body = await response.text()
      const data = body.split('\n').find(line => line.startsWith('data: '))
      const json = JSON.parse(data ? data.slice(6) : body)
      assert.equal(json.error, undefined, body)
      return { json, transport: response.headers.get('mcp-session-id') || transport }
    }
    const openTransport = async () => {
      const result = await rpc(undefined, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'summary-workflow-auth', version: '1' } })
      assert.ok(result.transport)
      return result.transport
    }
    const tool = async (transport: string, name: string, args: Record<string, unknown>) => {
      const result = await rpc(transport, 'tools/call', { name, arguments: args })
      const text: string = result.json.result.content[0].text
      const isError = result.json.result.isError === true
      return { isError, text, payload: isError ? undefined : JSON.parse(text) }
    }
    const workspaceId = 'ws1'
    const adopt = async (agentId: string, sessionId: string, pane = WORKFLOW_PANE, workspace = workspaceId) => {
      const proof = await service.mintIdentityProofAsync({ workspaceId: workspace, agentId, tmuxPaneId: pane, hookSessionId: sessionId, callerPid: paneCallers[pane] })
      assert.ok(proof.ok, JSON.stringify(proof))
      const transport = await openTransport()
      const result = await tool(transport, 'identity_adopt', { workspaceId: workspace, agentId, proof: proof.proof })
      assert.equal(result.isError, false, result.text)
      assert.equal(result.payload.ok, true, result.text)
      return transport
    }
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Workflow fixture', paths: [dataDir] })
    const leadSessionId = 'summary-workflow-lead'
    const lead = await service.registerAgentInstance({ workspaceId, family: 'claude', model: 'claude-opus-5-5', roles: ['lead'], sessionId: leadSessionId, claimLeadIfMissing: true })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: lead.id, sessionId: leadSessionId, primaryPaneId: WORKFLOW_PANE, tmuxSessionName: 'tns-workflow-auth', primaryWindowIndex: 1 })
    await service.setWorkspaceLeadAsync({ workspaceId, agentId: lead.id, actorAgentId: 'operator' })
    const leadTransport = await adopt(lead.id, leadSessionId)
    return await fn({ base, service, workspaceId, leadId: lead.id, leadSessionId, leadTransport, openTransport, adopt, tool })
  } finally {
    try {
      await runtime?.close()
    } finally {
      try {
        await service.close()
        await db.close()
      } finally {
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        process.umask(previousUmask)
        rmSync(dataDir, { recursive: true, force: true })
      }
    }
  }
}
