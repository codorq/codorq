import { identityProcesses } from './support/identity-process-fixture.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { EXECUTION_AGENT_FAMILIES } from '../src/shared-agent-families.js'
import { parseCheckInRoleRequest } from '../src/agents/onboarding.js'
import { resolveTerminalEvidence } from '../src/core/terminal-evidence.js'
import { withHarness, PANE, OTHER_PANE, openTransport, callTool, countAgents, registeredAgentId } from './support/identity-adopt-harness.js'

for (const dbEngine of ['sqlite', 'postgres'] as const) {
for (const family of EXECUTION_AGENT_FAMILIES) {
  for (const request of ['c dev', 'c qa', 'c dev/qa']) {
    test(`${dbEngine}: ${family}: fresh ${request}, delayed pane binding, authenticated check-in and warm reconnect`, async () => {
      await withHarness(async (h) => {
        const roles = parseCheckInRoleRequest(request)
        assert.equal(roles.ok, true)
        if (!roles.ok) throw new Error('invalid roles')
        const transport = await openTransport(h.base)
        const registered = await callTool(h.base, transport, 'agent_register', {
          workspaceId: h.workspaceId, family, roles: roles.roles, model: 'explicit-model-test'
        })
        const registration = registered.data || registered
        const agentId = registeredAgentId(registered)
        assert.ok(registration.sessionId, 'fresh registration must authenticate the original transport without env or pane')
        assert.equal(registration.presenceRemediation.status, 'needs_rebind')
        assert.equal(await h.service.getTerminalBinding(agentId, h.workspaceId), null)
        assert.equal((await h.service.getRuntimeSessionByMcpTransportIdAsync(transport))?.agentId, agentId)
        const peer = await openTransport(h.base)
        const refused = await callTool(h.base, peer, 'session_start', {
          workspaceId: h.workspaceId, agentId, sessionId: registration.sessionId, primaryPaneId: PANE
        })
        assert.equal(refused.error, 'agent_attach_refused', 'public ids must not attach a peer transport')
        assert.equal(await h.service.getRuntimeSessionByMcpTransportIdAsync(peer), null)
        const binding = await callTool(h.base, transport, 'session_start', {
          workspaceId: h.workspaceId, agentId, sessionId: registration.sessionId, primaryPaneId: PANE
        })
        assert.notEqual(binding.ok, false)
        assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.tmuxPaneId, PANE)
        const work = await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, tmuxPaneId: PANE })
        assert.notEqual(work.ok, false)
        const owner = await h.service.getAgentInstanceByIdAsync(agentId)
        assert.deepEqual(owner?.roles, roles.roles)
        assert.equal(owner?.metadata?.model, 'explicit-model-test')
        const before = await countAgents(h)
        const minted = await h.service.mintIdentityProofAsync({ workspaceId: h.workspaceId, agentId, tmuxPaneId: PANE, hookSessionId: registration.sessionId, callerPid: identityProcesses.ids.caller })
        assert.equal(minted.ok, true)
        if (!minted.ok) throw new Error('mint failed')
        assert.notEqual((await callTool(h.base, peer, 'workspace_my_work', { workspaceId: h.workspaceId, agentId, identityProof: minted.proof, tmuxPaneId: PANE })).ok, false)
        assert.equal(await countAgents(h), before)
        assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, roles.roles)
        const warmReconnect = await h.service.mintIdentityProofAsync({
          workspaceId: h.workspaceId, agentId, tmuxPaneId: PANE, hookSessionId: 'warm-reconnect', callerPid: identityProcesses.ids.caller
        })
        assert.equal(warmReconnect.ok, true, 'the verified incumbent process may rebind a changed hook session in its pane')
        for (const bad of [{ tmuxPaneId: OTHER_PANE, callerPid: identityProcesses.ids.caller }, { tmuxPaneId: PANE, callerPid: identityProcesses.ids.otherInPane }, { tmuxPaneId: PANE, callerPid: 1 }, { tmuxPaneId: PANE, callerPid: identityProcesses.ids.otherInPane, hookSessionId: 'stale' }]) {
          const result = await h.service.mintIdentityProofAsync({ workspaceId: h.workspaceId, agentId, hookSessionId: registration.sessionId, ...bad })
          assert.equal(result.ok, false, JSON.stringify(bad))
          assert.equal('proof' in result, false)
        }
      }, { dbEngine }, family)
    })
  }
}
}

for (const shape of ['missing-env', 'stale-env', 'outside', 'denied', 'missing-tmux', 'shared-tool-process'] as const) {
  test(`terminal-evidence ${shape} uses native ancestry only`, () => {
    const probe = (command: string) => {
      if (command === 'tmux') return shape === 'missing-tmux' ? { status: 1, stdout: '' }
        : { status: 0, stdout: `${PANE}\t${identityProcesses.ids.paneRoot}\ttns-adopt\t1\t0\n${OTHER_PANE}\t${identityProcesses.ids.otherPaneRoot}\ttns-adopt\t1\t1\n` }
      if (shape === 'denied') return { status: 1, stdout: '' }
      return { status: 0, stdout: shape === 'outside' || shape === 'shared-tool-process'
        ? `${identityProcesses.ids.caller} ${identityProcesses.ids.helper}\n${identityProcesses.ids.helper} 1\n${identityProcesses.ids.paneRoot} 1\n${identityProcesses.ids.otherPaneRoot} 1\n`
        : `${identityProcesses.ids.caller} ${identityProcesses.ids.helper}\n${identityProcesses.ids.helper} ${identityProcesses.ids.paneRoot}\n${identityProcesses.ids.paneRoot} 1\n${identityProcesses.ids.otherPaneRoot} 1\n` }
    }
    const result = resolveTerminalEvidence({ env: shape === 'missing-env' ? {} : { TMUX_PANE: OTHER_PANE }, pid: identityProcesses.ids.caller, ppid: identityProcesses.ids.helper, probe })
    assert.equal(result.ok, shape === 'missing-env' || shape === 'stale-env')
    if (result.ok) assert.equal(result.primaryPaneId, PANE)
  })
}
