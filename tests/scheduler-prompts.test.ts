import { test } from 'node:test'
import assert from 'node:assert'
import { buildPrompt, roleDirective } from '../src/execution/scheduler.js'
import { ExecutionPlanDetail, ExecutionAgentRecord } from '../src/execution/store.js'
import { partialRecord } from './support/partial-shape.js'

test('Scheduler Prompt Generation', async (t) => {
  const mockPlan = partialRecord<ExecutionPlanDetail>({
    plan: {
      id: 'p1',
      workspaceId: 'w1',
      title: 'Test Plan',
      taskKind: 'development',
      spec: 'Do something cool',
      status: 'running',
      createdAt: '2026-05-12T00:00:00Z',
      updatedAt: '2026-05-12T00:00:00Z'
    },
    workspace: {
      id: 'w1',
      title: 'Test Workspace',
      paths: ['/tmp/test'],
      primaryPath: '/tmp/test',
      status: 'active'
    },
    agents: []
  })

  const mockAgent = partialRecord<ExecutionAgentRecord>({
    id: 'a1',
    planId: 'p1',
    family: 'claude',
    role: 'dev',
    model: 'claude-3-sonnet',
    intervalSec: 3600,
    status: 'idle',
    lastRunAt: undefined,
    lastExitCode: undefined,
    lastSummary: undefined,
    nextRunAt: '2026-05-12T01:00:00Z',
    createdAt: '2026-05-12T00:00:00Z',
    updatedAt: '2026-05-12T00:00:00Z'
  })

  await t.test('roleDirective returns expected instructions per role', () => {
    assert.match(roleDirective('lead'), /Lead priority/)
    assert.match(roleDirective('reviewer'), /Reviewer priority/)
    assert.match(roleDirective('qa'), /QA priority/)
    assert.match(roleDirective('dev'), /Implementation priority/)
    assert.match(roleDirective('backend_dev'), /Implementation priority/)
  })

  await t.test('buildPrompt includes workspace and role context', () => {
    const prompt = buildPrompt(mockPlan, mockAgent, 'Current summary: none.')
    
    assert.match(prompt, /Workspace id: w1/)
    assert.match(prompt, /Plan title: Test Plan/)
    assert.match(prompt, /Assigned role: dev/)
    assert.match(prompt, /Execution spec:\nDo something cool/)
    assert.match(prompt, /Workspace brief:\nCurrent summary: none./)
    assert.match(prompt, /Implementation priority/)
  })

  await t.test('buildPrompt handles lead role correctly', () => {
    const leadAgent = { ...mockAgent, role: 'lead' }
    const prompt = buildPrompt(mockPlan, leadAgent)
    
    assert.match(prompt, /Assigned role: lead/)
    assert.match(prompt, /Lead priority/)
  })
})
