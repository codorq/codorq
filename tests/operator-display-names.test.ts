import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

;(globalThis as unknown as { React: typeof React }).React = React
import { AgentName, agentDisplayLabel, agentNameLookup } from '../web/src/shared/agentNames.js'
import { outcomeLabel } from '../web/src/shared/outcomeLabels.js'
import { SafeMarkdown } from '../web/src/shared/SafeMarkdown.js'
import { ContextLifecycleCycles } from '../web/src/admin/ContextPolicyPanel.js'
import { ConversationTranscript } from '../web/src/conversation/ConversationView.js'
import { TaskRow } from '../web/src/tasks/TaskRow.js'
import type { TaskNode } from '../web/src/types.js'

// Task 8bd5e861: operator views show display names and readable outcomes; raw ids and codes stay
// available on hover.

const render = (element: React.ReactElement) => renderToStaticMarkup(element)

test('agent names: display name first, raw id on hover, raw id only as the last resort', () => {
  assert.equal(agentDisplayLabel('codex-codorq-runtime-381', 'cx-codorq-eta'), 'cx-codorq-eta')
  assert.equal(agentDisplayLabel('codex-codorq-runtime-381', '  '), 'codex-codorq-runtime-381')
  assert.equal(render(React.createElement(AgentName, { id: 'codex-codorq-runtime-381', displayName: 'cx-codorq-eta' })),
    '<span title="codex-codorq-runtime-381">cx-codorq-eta</span>')
  assert.equal(render(React.createElement(AgentName, { id: 'codex-codorq-runtime-381' })), '<span>codex-codorq-runtime-381</span>')
  const lookup = agentNameLookup([{ id: 'a', displayName: 'alpha', operatorLabel: 'cl-alpha' }, { id: 'b', displayName: '' }])
  assert.equal(lookup('a'), 'cl-alpha', 'the operator label wins, as in the roster')
  assert.equal(lookup('b'), undefined)
})

test('outcome codes map to short readable labels', () => {
  assert.equal(outcomeLabel('deferred:target_busy_agent_work_visible'), 'Deferred: agent busy')
  assert.equal(outcomeLabel('awaiting_operator:advisory_mode'), 'Waiting for you: advisory mode, run /compact or /clear yourself')
  assert.equal(outcomeLabel('completed:manual_by_operator'), 'Completed: marked done by operator')
  assert.equal(outcomeLabel('superseded:retire_by_lead'), 'Superseded: retired by lead')
  assert.equal(outcomeLabel('directive_delivered'), 'Directive delivered')
  assert.equal(outcomeLabel('deferred:some_new_reason'), 'Deferred: some new reason', 'unknown reasons still read as words')
  assert.equal(outcomeLabel(undefined), '—')
})

test('safe Markdown renders the subset as elements and never injects markup', () => {
  const html = render(React.createElement(SafeMarkdown, { text: '**Done** with `npm test`.\n- one\n- two\n\n```\nraw <b>\n```\n[docs](https://example.com) [bad](javascript:alert(1)) <script>x</script>' }))
  assert.match(html, /<strong>Done<\/strong>/)
  assert.match(html, /<code>npm test<\/code>/)
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/)
  assert.match(html, /<pre><code>raw &lt;b&gt;<\/code><\/pre>/)
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">docs<\/a>/)
  assert.doesNotMatch(html, /href="javascript/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/)
})

test('lifecycle cycles show the agent display name and a readable last outcome with the raw values on hover', () => {
  const html = render(React.createElement(ContextLifecycleCycles, {
    cycles: [{ id: 'c1', agentId: 'claude-codorq-runtime-663', displayName: 'cl-codorq-gamma', family: 'claude', action: 'compact', status: 'deferred', pct: 72, issuedAt: '2026-10-10T00:00:00Z', lastOutcome: 'deferred:target_busy_agent_work_visible' }],
    busy: false,
    onResolve: () => undefined
  }))
  assert.match(html, /<span title="claude-codorq-runtime-663">cl-codorq-gamma<\/span>/)
  assert.match(html, /title="deferred:target_busy_agent_work_visible">Deferred: agent busy</)
  assert.doesNotMatch(html, />claude-codorq-runtime-663</)
})

test('conversation messages name the agent and render Markdown', () => {
  const html = render(React.createElement(ConversationTranscript, {
    stream: [{ kind: 'message', message: { id: 'm1', role: 'agent', agentId: 'codex-codorq-runtime-381', content: 'Status: **ready**', occurredAt: '2026-10-10T00:00:00Z' } }] as any,
    placeholder: null,
    agentNames: (id: string) => (id === 'codex-codorq-runtime-381' ? 'cx-codorq-eta' : undefined)
  }))
  assert.match(html, /<span title="codex-codorq-runtime-381">cx-codorq-eta<\/span>/)
  assert.match(html, /<strong>ready<\/strong>/)
  assert.doesNotMatch(html, /\*\*ready\*\*/)
})

test('review rows show the assignee display name from the agent lookup', () => {
  const task = {
    id: 't1', listId: 'l', title: 'Task', status: 'ready_for_review', priority: 1, complexity: 1,
    createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z', dependsOn: [], blockedBy: [], isReady: false,
    metadata: { assignedAgentId: 'codex-codorq-runtime-381' }
  } as TaskNode
  const html = render(React.createElement(TaskRow, { task, selected: false, onSelect: () => undefined, agentLabel: agentNameLookup([{ id: 'codex-codorq-runtime-381', displayName: 'cx-codorq-eta' }]) }))
  assert.match(html, /title="codex-codorq-runtime-381">cx-codorq-eta</)
})
