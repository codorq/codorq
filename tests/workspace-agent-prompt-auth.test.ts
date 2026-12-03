import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyWorkspaceAgentPromptCaller } from '../src/mcp/server.js'

test('workspace_agent_prompt caller classification requires a bound actor and rejects a forged actor id', () => {
  assert.deepEqual(
    classifyWorkspaceAgentPromptCaller(undefined, undefined),
    { kind: 'invalid', reason: 'prompt_caller_unresolved' }
  )
  assert.deepEqual(
    classifyWorkspaceAgentPromptCaller('agent-bound', 'agent-forged'),
    { kind: 'invalid', reason: 'prompt_caller_mismatch' }
  )
  assert.deepEqual(
    classifyWorkspaceAgentPromptCaller('agent-bound', undefined),
    { kind: 'agent', agentId: 'agent-bound' }
  )
  assert.deepEqual(
    classifyWorkspaceAgentPromptCaller('agent-bound', 'agent-bound'),
    { kind: 'agent', agentId: 'agent-bound' }
  )
})
