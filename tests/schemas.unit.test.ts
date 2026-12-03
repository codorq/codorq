import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AgentInstanceRegisterInputSchema,
  AgentInstanceUpdateInputSchema,
  MessageInputSchema,
  PrReviewStartInputSchema,
  TaskCreateInputSchema,
  TaskListInputSchema,
  TaskUpdateInputSchema,
  WorkspaceMyWorkSchema
} from '../src/core/schemas.js'

const validCases: Array<[string, { parse: (value: unknown) => unknown }, unknown]> = [
  ['MessageInputSchema', MessageInputSchema, {
    sessionId: 'session-1',
    role: 'assistant',
    content: 'done',
    metadata: { source: 'test' }
  }],
  ['TaskListInputSchema', TaskListInputSchema, {
    id: 'work::workspace-demo',
    agent: 'codex',
    tags: ['runtime']
  }],
  ['TaskCreateInputSchema', TaskCreateInputSchema, {
    listId: 'work::workspace-demo',
    title: 'Implement slice',
    status: 'ready',
    priority: 2,
    ownerAgent: 'codex'
  }],
  ['TaskUpdateInputSchema', TaskUpdateInputSchema, {
    id: 'task-1',
    status: 'in_progress',
    assignmentRecovery: {
      enabled: true,
      replacementAgentId: 'codex-demo-1',
      reason: 'lead reassignment'
    }
  }],
  ['AgentInstanceRegisterInputSchema', AgentInstanceRegisterInputSchema, {
    workspaceId: 'codorq-runtime',
    family: 'codex',
    roles: ['dev'],
    model: 'gpt-5'
  }],
  ['AgentInstanceUpdateInputSchema', AgentInstanceUpdateInputSchema, {
    agentId: 'codex-codorq-runtime-197',
    roles: ['qa']
  }],
  ['WorkspaceMyWorkSchema', WorkspaceMyWorkSchema, {
    workspaceId: 'codorq-runtime',
    agentId: 'codex-codorq-runtime-197',
    channelLimit: 20
  }],
  ['PrReviewStartInputSchema', PrReviewStartInputSchema, {
    workspaceId: 'codorq-runtime',
    prUrl: 'https://example.com/org/repo/pull/1',
    reviewerCount: 2,
    actorAgentId: 'codex-codorq-runtime-197'
  }]
]

const invalidCases: Array<[string, { parse: (value: unknown) => unknown }, unknown]> = [
  ['MessageInputSchema', MessageInputSchema, {
    sessionId: '',
    role: 'assistant',
    content: 'done'
  }],
  ['TaskListInputSchema', TaskListInputSchema, {
    id: 'work::workspace-demo',
    agent: 'not-a-family'
  }],
  ['TaskCreateInputSchema', TaskCreateInputSchema, {
    listId: 'work::workspace-demo',
    title: '',
    priority: 8
  }],
  ['TaskUpdateInputSchema', TaskUpdateInputSchema, {
    id: 'task-1',
    status: 'parked'
  }],
  ['AgentInstanceRegisterInputSchema', AgentInstanceRegisterInputSchema, {
    workspaceId: 'codorq-runtime',
    family: 'codex',
    roles: []
  }],
  ['AgentInstanceUpdateInputSchema', AgentInstanceUpdateInputSchema, {
    agentId: '',
    roles: ['qa']
  }],
  ['WorkspaceMyWorkSchema', WorkspaceMyWorkSchema, {
    workspaceId: 'codorq-runtime',
    agentId: 'codex-codorq-runtime-197',
    channelLimit: 101
  }],
  ['PrReviewStartInputSchema', PrReviewStartInputSchema, {
    workspaceId: 'codorq-runtime',
    prUrl: 'not-a-url',
    actorAgentId: 'codex-codorq-runtime-197'
  }]
]

test('moved core schemas accept representative valid inputs', () => {
  for (const [name, schema, value] of validCases) {
    assert.doesNotThrow(() => schema.parse(value), name)
  }
})

test('moved core schemas reject representative invalid inputs', () => {
  for (const [name, schema, value] of invalidCases) {
    assert.throws(() => schema.parse(value), name)
  }
})
