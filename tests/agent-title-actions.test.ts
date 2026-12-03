import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { agentActionsRouter } from '../src/web/routes/agent-actions.js'

for (const action of ['binding', 'pause', 'resume']) {
  for (const owned of [false, true]) {
    test(`web ${action} title requires current ownership: ${owned}`, async () => {
      const calls: Array<{ target: string; title: string }> = []
      const binding = { tmuxPaneId: '%28', tmuxSessionName: 'tns-old', tmuxWindowIndex: 0, tmuxPaneIndex: 5, status: 'live', paneTitle: 'Gamma dev · idle' }
      const service = {
        getWorkspaceByIdAsync: async () => ({ id: 'codorq-runtime' }),
        getAgentInstanceByIdAsync: async () => ({ id: 'gamma', displayName: 'Gamma', workspaceId: 'codorq-runtime', roles: ['dev'], metadata: {} }),
        updateAgentInstanceAsync: async () => ({}),
        workspaceMyWork: async () => ({ ok: true, assignedToMe: [], myInProgress: [] }),
        createTerminalBinding: async () => binding, getTerminalBinding: async () => binding,
        resolveOwnedPaneTitleTargetAsync: async (input: any) => {
          assert.equal(input.agentId, 'gamma')
          assert.equal(input.workspaceId, 'codorq-runtime')
          assert.equal(input.tmuxPaneId, '%28')
          return owned ? '%28' : null
        }
      }
      const app = express()
      app.use(express.json())
      app.use('/api/agents', agentActionsRouter(service as any, {
        setPaneTitleById: (target, title) => { calls.push({ target, title }) }
      }))
      const server = app.listen(0, '127.0.0.1')
      await new Promise<void>((resolve) => server.once('listening', resolve))
      try {
        const port = (server.address() as AddressInfo).port
        const response = await fetch(`http://127.0.0.1:${port}/api/agents/gamma/${action === 'binding' ? 'binding' : 'pause'}?workspaceId=codorq-runtime`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action === 'binding' ? { tmuxSessionName: 'tns-old', tmuxWindowIndex: 0, tmuxPaneIndex: 5 } : { action })
        })
        const body = await response.json() as any
        assert.equal(response.status, 200, JSON.stringify(body))
        assert.equal(body.titleApplied, owned)
        assert.equal(calls.length, owned ? 1 : 0)
        if (owned) {
          assert.equal(calls[0].target, '%28')
          assert.equal(calls[0].title.endsWith(' [paused]'), action === 'pause')
        } else assert.match(body.titleWarning, /ownership unresolved/)
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      }
    })
  }
}
