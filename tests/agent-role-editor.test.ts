import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { createOperatorControlAuth, stripOperatorControlEnv } from '../src/core/operator-auth.js'
import { startWebServer } from '../src/web/server.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'
import { authorizeAgentLifecycleCall } from '../src/mcp/server.js'
import { reconcileAgentList, reconcileSelectedAgent } from '../web/src/agents/reconcileAgentUpdate.js'
import { canTransferWorkspaceLead } from '../web/src/agents/AgentRoleEditor.js'

async function setup(overrides: Parameters<typeof partialServiceOptions>[0] = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'codorq-role-editor-test-'))
  const isolatedEnv: Record<string, string> = {
    CODORQ_DIR: dataDir,
    CODORQ_LOGGING_DIR: join(dataDir, 'runtime-logs'),
    CODORQ_LOGGING_CONSOLE: 'false',
    CODORQ_EVENTS_DIR: join(dataDir, 'events'),
    CODORQ_CHANNEL_SOCKET: join(dataDir, 'channel.sock')
  }
  const previousEnv = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(isolatedEnv)) {
    previousEnv.set(key, process.env[key])
    process.env[key] = value
  }

  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work', dataDir, ...overrides }))

  const cleanup = async () => {
    for (const [key, value] of previousEnv.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try {
      rmSync(dataDir, { recursive: true, force: true })
    } catch {}
  }

  return { db, service, cleanup }
}

test('POST /api/workspaces/agents/update updates roles including lead without mutating workspace lead pointer', async () => {
  const { db, service, cleanup } = await setup()
  const wsId = 'ws-role-editor'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Role Editor WS', paths: ['/tmp/ws-role-editor'] })

  // Agent 1 is initial workspace lead
  const initialLead = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'codex',
    roles: ['lead'],
    claimLeadIfMissing: true
  })
  assert.equal(initialLead.isLead, true)

  // Agent 2 is a dev
  const targetAgent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'antigravity',
    roles: ['dev']
  })
  assert.equal(targetAgent.isLead, false)

  const operatorSecret = 'test-isolated-operator-secret-value'
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false, operatorControlSecret: operatorSecret })
    // 1. Update targetAgent roles to include 'lead' and 'reviewer'
    const res = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: targetAgent.id,
        roles: ['lead', 'reviewer']
      })
    })

    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.equal(body.ok, true)
    assert.deepEqual(body.agent.roles.sort(), ['lead', 'reviewer'])

    // Verify DB state
    const loadedTarget = await service.getAgentInstanceByIdAsync(targetAgent.id)
    assert.deepEqual(loadedTarget?.roles.sort(), ['lead', 'reviewer'])

    // CRITICAL: Granting the 'lead' role must NOT make targetAgent the workspace leader
    assert.equal(loadedTarget?.isLead, false)

    // Initial lead must remain the workspace leader
    const loadedInitialLead = await service.getAgentInstanceByIdAsync(initialLead.id)
    assert.equal(loadedInitialLead?.isLead, true)

    const workspace = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(workspace?.leadAgentId, initialLead.id)

    // 2. Explicit lead transfer is a separate action via /api/workspaces/lead
    const leadTransferRes = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/lead`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: wsId,
        agentId: targetAgent.id,
        operatorOverride: true
      })
    })
    assert.equal(leadTransferRes.status, 200)

    const workspaceAfterTransfer = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(workspaceAfterTransfer?.leadAgentId, targetAgent.id)

    const targetAfterTransfer = await service.getAgentInstanceByIdAsync(targetAgent.id)
    assert.equal(targetAfterTransfer?.isLead, true)

    const initialLeadAfterTransfer = await service.getAgentInstanceByIdAsync(initialLead.id)
    assert.equal(initialLeadAfterTransfer?.isLead, false)
  } finally {
    await runtime?.close()
    await db.close()
    await cleanup()
  }
})

test('Cockpit roster names survive session start with stale titles on the same owned panes', async () => {
  const workspaceId = 'ws-roster-rename'
  const workspacePath = '/tmp/ws-roster-rename'
  const tmuxSessionName = 'tns-roster-rename'
  const panes: Array<{ id: string; title: string }> = []
  const tmuxRunner = (args: readonly string[]) => {
    if (args[0] !== 'list-panes') return { status: 1, stdout: '', stderr: 'title repaint unavailable in fixture' }
    const identityFormat = args.some(arg => arg.includes('#{pane_pid}|#{pane_dead}'))
    const stdout = panes.map(({ id, title }, index) => identityFormat
      ? `${id}|0|${index}|${process.pid}|0|${tmuxSessionName}`
      : `${id}\t${tmuxSessionName}\t0\t${index}\t${title}\t${workspacePath}\tclaude\t${process.pid}\t0`).join('\n')
    return { status: 0, stdout, stderr: '' }
  }
  const { db, service, cleanup } = await setup({
    tmuxRunner,
    processLister: () => [{ pid: process.pid, ppid: 1, command: 'claude' }],
    processStartTimeReader: () => '2020-01-01T00:00:00.000Z'
  })
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Roster Rename', paths: [workspacePath] })
    runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false, tmuxRunner })
    const url = `http://${runtime.host}:${runtime.port}/api/workspaces/agents`
    const post = (body: { agentId: string; displayName: string }) => fetch(`${url}/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    const identities = new Map<string, { name: string; sessionId: string }>()
    for (const role of ['lead', 'dev', 'reviewer', 'qa'] as const) {
      const sessionId = `fixture-${role}`
      const agent = await service.registerAgentInstance({
        workspaceId,
        sessionId,
        family: 'claude',
        roles: [role]
      })
      const pane = { id: `%${900900 + panes.length}`, title: `${agent.displayName} ${role} · idle` }
      panes.push(pane)
      const start = { workspaceId, agentId: agent.id, sessionId, primaryPaneId: pane.id, tmuxSessionName }
      await service.startRuntimeSessionAsync(start)
      const name = `trial-${role}`
      assert.notEqual(agent.displayName, name)
      const response = await post({ agentId: agent.id, displayName: ` ${name} ` })
      assert.equal(response.status, 200)
      const { agent: renamed } = await response.json() as { agent: typeof agent }
      assert.equal(renamed.id, agent.id)
      assert.equal(renamed.displayName, name)
      assert.equal(renamed.logicalName, name)
      assert.equal(renamed.sessionId, sessionId)
      assert.deepEqual(renamed.roles, [role])
      assert.equal(renamed.metadata?.operatorCallsign, name)
      assert.equal(pane.title.split(' ')[0], agent.displayName, 'the native title still contains the original callsign')
      await service.startRuntimeSessionAsync(start)
      const binding = await service.getTerminalBinding(agent.id, workspaceId)
      assert.equal(binding?.tmuxPaneId, pane.id)
      assert.equal(binding?.sessionId, sessionId)
      assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.displayName, name)
      identities.set(agent.id, { name, sessionId })

      if (role === 'qa') {
        const invalid = await post({ agentId: agent.id, displayName: 'trial qa' })
        assert.equal(invalid.status, 400)
        assert.match((await invalid.json() as { error: string }).error, /letters, digits and hyphens/)
      }
    }

    const response = await fetch(`${url}?workspaceId=${workspaceId}`)
    assert.equal(response.status, 200)
    const { agents } = await response.json() as {
      agents: Array<{ id: string; displayName: string; operatorCallsign: string; sessionId: string }>
    }
    assert.equal(agents.length, identities.size)
    for (const agent of agents) {
      const expected = identities.get(agent.id)
      assert.ok(expected)
      assert.equal(agent.displayName, expected.name)
      assert.equal(agent.operatorCallsign, expected.name)
      assert.equal(agent.sessionId, expected.sessionId)
    }
  } finally {
    await runtime?.close()
    await db.close()
    await cleanup()
  }
})

test('POST /api/workspaces/agents/update handles validation errors honestly', async () => {
  const { db, service, cleanup } = await setup()
  const wsId = 'ws-validation-test'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'Validation WS', paths: ['/tmp/ws-validation'] })
  const agent = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'codex',
    roles: ['dev']
  })

  const operatorSecret = 'test-isolated-operator-secret-value'
  let runtime: Awaited<ReturnType<typeof startWebServer>> | undefined
  try {
    runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false, operatorControlSecret: operatorSecret })
    // 1. Missing agentId -> 400
    const resNoAgent = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roles: ['reviewer'] })
    })
    assert.equal(resNoAgent.status, 400)
    const bodyNoAgent = await resNoAgent.json() as any
    assert.equal(bodyNoAgent.ok, false)
    assert.match(bodyNoAgent.error, /agentId is required/)

    // 2. Empty roles array -> 400
    const resEmptyRoles = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, roles: [] })
    })
    assert.equal(resEmptyRoles.status, 400)
    const bodyEmptyRoles = await resEmptyRoles.json() as any
    assert.equal(bodyEmptyRoles.ok, false)
    assert.match(bodyEmptyRoles.error, /Agent must have at least one role/)

    // 3. Non-string role element -> 400
    const resNonStringRole = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, roles: [123] })
    })
    assert.equal(resNonStringRole.status, 400)
    const bodyNonString = await resNonStringRole.json() as any
    assert.equal(bodyNonString.ok, false)
    assert.match(bodyNonString.error, /All roles must be non-empty strings/)

    // 4. Unknown role value -> 400
    const resUnknownRole = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, roles: ['wizard'] })
    })
    assert.equal(resUnknownRole.status, 400)
    const bodyUnknown = await resUnknownRole.json() as any
    assert.equal(bodyUnknown.ok, false)
    assert.match(bodyUnknown.error, /Invalid enum value/)

    // 5. Non-existent agentId -> 404
    const resNotFound = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'non-existent-agent-id', roles: ['qa'] })
    })
    assert.equal(resNotFound.status, 404)
    const bodyNotFound = await resNotFound.json() as any
    assert.equal(bodyNotFound.ok, false)
    assert.match(bodyNotFound.error, /Agent instance not found/)

    // 6. Generic /api/workspaces/agents/update refuses reserved prReviewAuthorization / prReviewAspects
    const resForge = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: agent.id,
        roles: ['reviewer'],
        metadata: { prReviewAuthorization: { workspaceId: 'ws-role-errors', aspects: ['*'], designatedBy: 'operator', source: 'operator_web' } }
      })
    })
    assert.equal(resForge.status, 403)

    // 7. Verified operator session / secret required; caller-asserted boolean headers are rejected for grant AND revoke.
    await service.updateAgentInstanceAsync({ agentId: agent.id, roles: ['reviewer'] })
    const resNoAuth = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/agents/pr-review-authorization`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, aspects: ['correctness'] })
    })
    assert.equal(resNoAuth.status, 403)

    const resSpoofedHeader = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/agents/pr-review-authorization`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-operator-authority': 'true',
        'x-codorq-operator': 'true'
      },
      body: JSON.stringify({ agentId: agent.id, aspects: ['correctness'] })
    })
    assert.equal(resSpoofedHeader.status, 403)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.metadata?.prReviewAuthorization, undefined)

    // Wrong operator token -> 403
    const resBadSession = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-operator-token' })
    })
    assert.equal(resBadSession.status, 403)

    const configResponse = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/session`)
    assert.deepEqual(await configResponse.json(), { ok: true, configured: true, authenticated: false })

    // No on-disk secret file is ever written inside CODORQ_DIR
    assert.equal(existsSync(join(process.env.CODORQ_DIR!, 'operator-control.secret')), false)

    // Valid isolated operator secret -> 200 + HttpOnly session cookie
    const resSession = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: operatorSecret })
    })
    assert.equal(resSession.status, 200)
    const setCookie = resSession.headers.get('set-cookie')
    assert.ok(setCookie && setCookie.includes('codorq_operator_session='))
    const sessionCookie = setCookie.split(';')[0]

    const resGrant = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/agents/pr-review-authorization`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ agentId: agent.id, aspects: ['correctness'] })
    })
    assert.equal(resGrant.status, 200)
    const granted = await resGrant.json() as any
    assert.deepEqual(granted.agent.metadata.prReviewAuthorization.aspects, ['correctness'])
    assert.deepEqual(granted.effectiveAuthorization, {
      workspaceId: 'ws-validation-test',
      aspects: ['correctness'],
      source: 'operator_web'
    })

    // Unverified caller claiming operator authority cannot revoke either, leaving persisted grant intact
    const resSpoofedRevoke = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/agents/pr-review-authorization`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-operator-authority': 'true',
        'x-codorq-operator': 'true'
      },
      body: JSON.stringify({ agentId: agent.id, aspects: null })
    })
    assert.equal(resSpoofedRevoke.status, 403)
    assert.deepEqual(((await service.getAgentInstanceByIdAsync(agent.id))?.metadata?.prReviewAuthorization as { aspects?: string[] } | undefined)?.aspects, ['correctness'])

    // Ordinary update preserves grant, while unprivileged metadata.prReviewAuthorization writes are rejected
    await service.updateAgentInstanceAsync({ agentId: agent.id, metadata: { note: 'ordinary-update' } })
    assert.deepEqual(((await service.getAgentInstanceByIdAsync(agent.id))?.metadata?.prReviewAuthorization as { aspects?: string[] } | undefined)?.aspects, ['correctness'])
    await assert.rejects(
      service.updateAgentInstanceAsync({
        agentId: agent.id,
        allowPrReviewAuthorizationWrite: true,
        metadata: { prReviewAuthorization: { workspaceId: 'ws-validation-test', aspects: ['*'], designatedBy: 'operator', source: 'operator_web' } }
      }),
      /verified operator authority/
    )

    // Verified revoke atomically clears both agent metadata and workspace policy fallback while preserving unrelated metadata and paths
    const ordinaryWorkspace = {
      id: 'ws-validation-test',
      title: 'Validation Test Workspace',
      paths: ['/tmp/ws-validation-test', '/tmp/ws-validation-test-secondary'],
      metadata: { unrelatedSetting: 'keep-me' }
    }
    await service.upsertWorkspaceAsync(ordinaryWorkspace)
    // Seed a policy already stored by an older version.
    const previousPolicy = { [agent.id]: ['security'], 'other-reviewer-id': ['integration'] }
    db.getAdapter().requireSqlite().prepare(`UPDATE workspaces
      SET metadata_json = json_set(metadata_json, '$.exceptionalUsePrReviewers', json(?)) WHERE id = ?`)
      .run(JSON.stringify(previousPolicy), ordinaryWorkspace.id)
    const resAgentsList = await fetch(`http://${runtime.host}:${runtime.port}/api/workspaces/agents?workspaceId=ws-validation-test`)
    assert.equal(resAgentsList.status, 200)
    const listedAgents = await resAgentsList.json() as any
    const listedAgent = listedAgents.agents.find((entry: any) => entry.id === agent.id)
    assert.deepEqual(listedAgent.effectivePrReviewAuthorization, {
      workspaceId: 'ws-validation-test',
      aspects: ['correctness'],
      source: 'operator_web'
    })

    const resRevoke = await fetch(`http://${runtime.host}:${runtime.port}/api/operator/agents/pr-review-authorization`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ agentId: agent.id, aspects: null })
    })
    assert.equal(resRevoke.status, 200)
    const revoked = await resRevoke.json() as any
    assert.equal(revoked.effectiveAuthorization, null)
    assert.equal((await service.getAgentInstanceByIdAsync(agent.id))?.metadata?.prReviewAuthorization, undefined)
    // A later write carrying older workspace metadata still uses the current protected policy.
    await service.upsertWorkspaceAsync({
      ...ordinaryWorkspace,
      metadata: { ...ordinaryWorkspace.metadata, exceptionalUsePrReviewers: previousPolicy }
    })
    await service.updateWorkspaceSettingsAsync(ordinaryWorkspace.id, { leadWakeIntervalSec: 20 })
    const wsAfterRevoke = await service.getWorkspaceByIdAsync('ws-validation-test')
    assert.equal(wsAfterRevoke?.metadata?.unrelatedSetting, 'keep-me')
    assert.deepEqual(wsAfterRevoke?.paths, ['/tmp/ws-validation-test', '/tmp/ws-validation-test-secondary'])
    assert.deepEqual(wsAfterRevoke?.metadata?.exceptionalUsePrReviewers, { 'other-reviewer-id': ['integration'] })
    assert.equal(wsAfterRevoke?.metadata?.leadWakeIntervalSec, 20)

    const otherReviewer = { agentId: 'other-reviewer-id', aspects: ['integration'] }
    db.getAdapter().requireSqlite().prepare(`UPDATE workspaces
      SET metadata_json = json_set(metadata_json, '$.exceptionalUsePrReviewers', json(?)) WHERE id = ?`)
      .run(JSON.stringify([{ agentId: agent.id, aspects: ['security'] }, otherReviewer]), ordinaryWorkspace.id)
    const afterArrayRevoke = await service.revokePrReviewerAuthorizationAsync(agent.id)
    assert.deepEqual(afterArrayRevoke.workspace?.metadata?.exceptionalUsePrReviewers, [otherReviewer])
  } finally {
    await runtime?.close()
    await db.close()
    await cleanup()
  }
})

test('operator control requires a configured digest and managed child environments omit operator settings', () => {
  const token = 'fixture-operator-control-token'
  const hash = createHash('sha256').update(token).digest('hex')
  const previousHash = process.env.CODORQ_OPERATOR_TOKEN_HASH
  const previousToken = process.env.CODORQ_OPERATOR_TOKEN
  try {
    delete process.env.CODORQ_OPERATOR_TOKEN_HASH
    process.env.CODORQ_OPERATOR_TOKEN = token
    const unconfigured = createOperatorControlAuth()
    assert.equal(unconfigured.configured, false)
    assert.equal(unconfigured.verifyToken(token), false)
    process.env.CODORQ_OPERATOR_TOKEN_HASH = 'invalid'
    assert.equal(createOperatorControlAuth().configured, false)
    process.env.CODORQ_OPERATOR_TOKEN_HASH = hash
    const configured = createOperatorControlAuth()
    assert.equal(configured.configured, true)
    assert.equal(configured.verifyToken(token), true)
    assert.equal(configured.verifyToken(hash), false)
    assert.deepEqual(stripOperatorControlEnv({
      CODORQ_OPERATOR_TOKEN: token,
      CODORQ_OPERATOR_TOKEN_HASH: hash,
      CODORQ_AGENT_ID: 'fixture-agent'
    }), { CODORQ_AGENT_ID: 'fixture-agent' })
  } finally {
    if (previousHash === undefined) delete process.env.CODORQ_OPERATOR_TOKEN_HASH
    else process.env.CODORQ_OPERATOR_TOKEN_HASH = previousHash
    if (previousToken === undefined) delete process.env.CODORQ_OPERATOR_TOKEN
    else process.env.CODORQ_OPERATOR_TOKEN = previousToken
  }
})

test('MCP authorizeAgentLifecycleCall retains lead_role_grant guard', () => {
  const caller = { id: 'agent-1', workspaceId: 'ws-1' }
  const target = { id: 'agent-1', workspaceId: 'ws-1', roles: ['dev'] }

  // MCP caller trying to grant 'lead' role is refused with lead_role_grant
  const refusal = authorizeAgentLifecycleCall({
    tool: 'agent_update',
    caller,
    target,
    workspaceLeadAgentId: null,
    requestedRoles: ['dev', 'lead']
  })

  assert.ok(refusal)
  assert.equal(refusal.reason, 'lead_role_grant')
  assert.match(refusal.message, /operator decision/)
})

test('reconcileAgentList and reconcileSelectedAgent clear prior lead on transfer within workspace', () => {
  const agent1: any = {
    id: 'agent-1',
    workspaceId: 'ws-a',
    displayName: 'Agent 1',
    roles: ['lead'],
    isLead: true,
    leadState: 'locked'
  }
  const agent2: any = {
    id: 'agent-2',
    workspaceId: 'ws-a',
    displayName: 'Agent 2',
    roles: ['dev'],
    isLead: false
  }
  const agent3: any = {
    id: 'agent-3',
    workspaceId: 'ws-b',
    displayName: 'Agent 3',
    roles: ['lead'],
    isLead: true,
    leadState: 'locked'
  }

  const initialList = [agent1, agent2, agent3]

  // Transfer lead to agent 2
  const updatedAgent2 = { ...agent2, isLead: true, leadState: 'locked' }
  const reconciledList = reconcileAgentList(initialList, updatedAgent2)

  // Agent 2 is now lead
  assert.equal(reconciledList.find((a) => a.id === 'agent-2')?.isLead, true)
  assert.equal(reconciledList.find((a) => a.id === 'agent-2')?.leadState, 'locked')

  // Prior lead agent-1 in ws-a has isLead cleared and leadState cleared
  assert.equal(reconciledList.find((a) => a.id === 'agent-1')?.isLead, false)
  assert.equal(reconciledList.find((a) => a.id === 'agent-1')?.leadState, undefined)

  // Agent 3 in distinct ws-b is unaffected and retains isLead: true
  assert.equal(reconciledList.find((a) => a.id === 'agent-3')?.isLead, true)
  assert.equal(reconciledList.find((a) => a.id === 'agent-3')?.leadState, 'locked')

  // reconcileSelectedAgent when selected is the prior lead
  const reconciledSelectedOld = reconcileSelectedAgent(agent1, updatedAgent2)
  assert.equal(reconciledSelectedOld?.isLead, false)
  assert.equal(reconciledSelectedOld?.leadState, undefined)

  // reconcileSelectedAgent when selected is the new lead
  const reconciledSelectedNew = reconcileSelectedAgent(agent2, updatedAgent2)
  assert.equal(reconciledSelectedNew?.isLead, true)
  assert.equal(reconciledSelectedNew?.leadState, 'locked')
})

test('canTransferWorkspaceLead enables transfer strictly for active non-lead agents', () => {
  // Active non-lead can be assigned lead
  assert.equal(canTransferWorkspaceLead(false, 'active'), true)

  // Inactive / expired / idle / missing status disables lead transfer
  assert.equal(canTransferWorkspaceLead(false, 'expired'), false)
  assert.equal(canTransferWorkspaceLead(false, 'idle'), false)
  assert.equal(canTransferWorkspaceLead(false, 'transport_dead'), false)
  assert.equal(canTransferWorkspaceLead(false, undefined), false)

  // Already lead cannot be assigned lead regardless of status
  assert.equal(canTransferWorkspaceLead(true, 'active'), false)
  assert.equal(canTransferWorkspaceLead(true, 'expired'), false)
})
