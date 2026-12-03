import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  renderAgentMyWorkMirror,
  writeAgentMyWorkMirror,
  agentMyWorkMirrorPath,
  isAgentMyWorkMirrorStale,
  AGENT_MY_WORK_MIRROR_STALE_MS,
  type AgentMyWorkMirrorInput
} from '../src/core/agent-work-mirror.js'

function baseInput(overrides: Partial<AgentMyWorkMirrorInput> = {}): AgentMyWorkMirrorInput {
  return {
    workspaceId: 'codorq-runtime',
    agentId: 'claude-codorq-runtime-1',
    generatedAt: '2026-07-04T18:55:00.000Z',
    sourceEtag: 'workspace:codorq-runtime/agent:claude-codorq-runtime-1',
    assigned: [],
    inProgress: [],
    roleReady: {},
    recentQa: [],
    channelAttention: [],
    ...overrides
  }
}

test('renderAgentMyWorkMirror emits frontmatter and all sections', () => {
  const md = renderAgentMyWorkMirror(baseInput({
    assigned: [{ id: 'task-a', title: 'Build API', status: 'in_progress', priority: 2, complexity: 3 }]
  }))
  assert.match(md, /^---\nmirrorVersion: 1\nworkspaceId: codorq-runtime\nagentId: claude-codorq-runtime-1\nsourceTool: workspace_my_work/)
  assert.match(md, /generatedAt: 2026-07-04T18:55:00.000Z/)
  assert.match(md, /# My Work/)
  assert.match(md, /## Assigned\n- P2 C3 in_progress task-a Build API/)
  assert.match(md, /## In Progress\n- none/)
  assert.match(md, /## Role Ready\n- none/)
  assert.match(md, /## Recent QA Signals\n- none/)
  assert.match(md, /## Channel Attention\n- none/)
})

test('renderAgentMyWorkMirror is deterministic regardless of input order (cache-friendly)', () => {
  const a = renderAgentMyWorkMirror(baseInput({
    assigned: [
      { id: 'zzz', title: 'Z', status: 'ready', priority: 2, complexity: 1 },
      { id: 'aaa', title: 'A', status: 'ready', priority: 1, complexity: 1 }
    ]
  }))
  const b = renderAgentMyWorkMirror(baseInput({
    assigned: [
      { id: 'aaa', title: 'A', status: 'ready', priority: 1, complexity: 1 },
      { id: 'zzz', title: 'Z', status: 'ready', priority: 2, complexity: 1 }
    ]
  }))
  assert.equal(a, b, 'same content in different order must render byte-identically')
  // priority-first ordering: P1 aaa before P2 zzz
  assert.ok(a.indexOf('aaa') < a.indexOf('zzz'))
})

test('renderAgentMyWorkMirror renders role-ready groups sorted by role', () => {
  const md = renderAgentMyWorkMirror(baseInput({
    roleReady: {
      reviewer: [{ id: 't2', title: 'Review X', status: 'ready_for_review', priority: 1, complexity: 2 }],
      dev: [{ id: 't1', title: 'Impl Y', status: 'ready', priority: 1, complexity: 2 }]
    }
  }))
  // roles sorted alphabetically: dev before reviewer
  assert.ok(md.indexOf('### dev') < md.indexOf('### reviewer'))
  assert.match(md, /### dev\n- P1 C2 ready t1 Impl Y/)
})

test('renderAgentMyWorkMirror surfaces QA and channel-attention lines', () => {
  const md = renderAgentMyWorkMirror(baseInput({
    recentQa: [{ taskId: 'b5ffa651', outcome: 'fail', failingChecks: 1 }],
    channelAttention: [{ eventType: 'task_updated', eventTaskId: 'e3dd23c6', eventStatus: 'in_progress', sender: 'cx-alpha' }]
  }))
  assert.match(md, /## Recent QA Signals\n- fail b5ffa651 1 failing/)
  assert.match(md, /## Channel Attention\n- task_updated e3dd23c6 in_progress cx-alpha/)
})

test('renderAgentMyWorkMirror enforces a body size budget with a truncation marker', () => {
  const many = Array.from({ length: 5000 }, (_, i) => ({
    id: `task-${String(i).padStart(5, '0')}`,
    title: 'A fairly long task title that consumes bytes for the size budget test',
    status: 'ready',
    priority: 2,
    complexity: 3
  }))
  const md = renderAgentMyWorkMirror(baseInput({ assigned: many }))
  assert.match(md, /\[truncated: body exceeded \d+B budget/)
})

test('isAgentMyWorkMirrorStale flags old or unparseable timestamps', () => {
  const now = Date.parse('2026-07-04T18:55:00.000Z')
  assert.equal(isAgentMyWorkMirrorStale('2026-07-04T18:54:30.000Z', now), false) // 30s old
  assert.equal(isAgentMyWorkMirrorStale('2026-07-04T18:53:00.000Z', now), true) // 120s old > 60s ttl
  assert.equal(isAgentMyWorkMirrorStale('not-a-date', now), true)
  assert.equal(isAgentMyWorkMirrorStale(new Date(now - AGENT_MY_WORK_MIRROR_STALE_MS - 1).toISOString(), now), true)
})

test('path helpers reject traversal / unsafe workspaceId or agentId segments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-mirror-sec-'))
  for (const bad of ['..', '../evil', 'a/b', 'a\\b', '.', '', 'foo/../bar']) {
    assert.throws(() => agentMyWorkMirrorPath(dir, bad, 'agent-1'), /Unsafe workspaceId|escapes base directory/, `workspaceId=${JSON.stringify(bad)} must be rejected`)
    assert.throws(() => agentMyWorkMirrorPath(dir, 'ws-1', bad), /Unsafe agentId|escapes base directory/, `agentId=${JSON.stringify(bad)} must be rejected`)
  }
})

test('writeAgentMyWorkMirror refuses to escape baseDir via a traversal id (no arbitrary write)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-mirror-sec2-'))
  assert.throws(
    () => writeAgentMyWorkMirror(dir, baseInput({ agentId: '../../../../../../tmp/pwned' })),
    /Unsafe agentId|escapes base directory/
  )
  assert.throws(
    () => writeAgentMyWorkMirror(dir, baseInput({ workspaceId: '..' })),
    /Unsafe workspaceId|escapes base directory/
  )
})

test('writeAgentMyWorkMirror atomically writes the mirror at the documented path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-mirror-'))
  const input = baseInput({ assigned: [{ id: 'task-a', title: 'Build API', status: 'ready', priority: 1, complexity: 2 }] })
  const written = writeAgentMyWorkMirror(dir, input)
  const expected = agentMyWorkMirrorPath(dir, input.workspaceId, input.agentId)
  assert.equal(written, expected)
  assert.equal(written, join(dir, 'workspaces', 'codorq-runtime', 'agents', 'claude-codorq-runtime-1', 'my-work.md'))
  const contents = readFileSync(written, 'utf8')
  assert.equal(contents, renderAgentMyWorkMirror(input))
  assert.match(contents, /- P1 C2 ready task-a Build API/)
})
