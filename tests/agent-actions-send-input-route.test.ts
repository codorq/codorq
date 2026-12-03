import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { agentActionsRouter } from '../src/web/routes/agent-actions.js'

async function withAgentActionsServer(
  service: Record<string, unknown>,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express()
  app.use(express.json())
  app.use('/api/agents', agentActionsRouter(service as any))
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  try {
    const address = server.address() as AddressInfo
    await fn(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
}

test('send-input route uses guarded prompt delivery service', async () => {
  const calls: unknown[] = []
  const service = {
    getAgentInstanceByIdAsync: async (agentId: string) => ({
      id: agentId,
      workspaceId: 'ws-guarded',
      status: 'active',
      roles: ['dev'],
      metadata: {}
    }),
    sendCheckInPromptAsync: async (input: unknown) => {
      calls.push(input)
      return { sent: ['agent-1'], refused: [] }
    }
  }

  await withAgentActionsServer(service, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/agents/agent-1/send-input?workspaceId=ws-guarded`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'c', enter: true })
    })
    const body = await res.json() as { ok?: boolean; guarded?: boolean }

    assert.equal(res.status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.guarded, true)
  })

  assert.deepEqual(calls, [{
    workspaceId: 'ws-guarded',
    agentIds: ['agent-1'],
    prompt: 'c',
    dryRun: false,
    caller: { kind: 'operator' }
  }])
})

test('send-input route surfaces guarded prompt refusal reasons', async () => {
  const service = {
    getAgentInstanceByIdAsync: async (agentId: string) => ({
      id: agentId,
      workspaceId: 'ws-guarded',
      status: 'active',
      roles: ['dev'],
      metadata: {}
    }),
    sendCheckInPromptAsync: async () => ({
      sent: [],
      refused: [{ agentId: 'agent-1', reason: 'user_input_present' }]
    })
  }

  await withAgentActionsServer(service, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/agents/agent-1/send-input?workspaceId=ws-guarded`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'c', enter: true })
    })
    const body = await res.json() as { ok?: boolean; reason?: string; error?: string; guarded?: boolean }

    assert.equal(res.status, 409)
    assert.equal(body.ok, false)
    assert.equal(body.guarded, true)
    assert.equal(body.reason, 'user_input_present')
    assert.match(body.error || '', /user_input_present/)
  })
})

test('send-input route rejects unguarded manual key-send mode', async () => {
  let promptCalls = 0
  const service = {
    getAgentInstanceByIdAsync: async () => {
      throw new Error('agent lookup should not run for enter=false')
    },
    sendCheckInPromptAsync: async () => {
      promptCalls += 1
      return { sent: [], refused: [] }
    }
  }

  await withAgentActionsServer(service, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/agents/agent-1/send-input?workspaceId=ws-guarded`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'c', enter: false })
    })
    const body = await res.json() as { ok?: boolean; error?: string }

    assert.equal(res.status, 400)
    assert.equal(body.ok, false)
    assert.match(body.error || '', /guarded prompt delivery/)
  })

  assert.equal(promptCalls, 0)
})
