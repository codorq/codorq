import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TAB_TITLE_MAX_LENGTH,
  PANE_TITLE_MAX_LENGTH,
  deriveAgentState,
  deriveDisplayName,
  formatPaneTitle,
  formatTabTitle,
  formatUnboundPaneTitle,
  formatWorkspaceTabTitle,
  isChannelAddressedToAgent
} from '../scripts/lib/agent-tab-title-format.mjs'

test('formatTabTitle composes the spec format for an idle agent', () => {
  const title = formatTabTitle({
    workspace: 'codorq',
    displayName: 'claude-184',
    state: 'idle'
  })
  assert.equal(title, 'codorq · claude-184 · [idle]')
})

test('formatTabTitle composes working state with task short id and title', () => {
  const title = formatTabTitle({
    workspace: 'codorq',
    displayName: 'claude-187',
    state: 'working',
    taskShortId: '5691defd',
    taskTitle: 'Auto-reset stale-blocked'
  })
  assert.equal(title, 'codorq · claude-187 · [working] 5691defd Auto-reset stale-blocked')
})

test('formatTabTitle composes lead/review variant per spec example', () => {
  const title = formatTabTitle({
    workspace: 'codorq',
    displayName: 'claude-184',
    state: 'lead/review',
    taskShortId: '5691defd',
    taskTitle: 'Auto-reset stale-blocked'
  })
  assert.equal(title, 'codorq · claude-184 · [lead/review] 5691defd Auto-reset stale-blocked')
})

test('formatTabTitle composes waiting state without task suffix', () => {
  const title = formatTabTitle({
    workspace: 'codorq',
    displayName: 'claude-189',
    state: 'waiting'
  })
  assert.equal(title, 'codorq · claude-189 · [waiting]')
})

test('formatTabTitle truncates taskTitle first when over budget', () => {
  const longTitle = 'X'.repeat(120)
  const title = formatTabTitle({
    workspace: 'codorq',
    displayName: 'claude-184',
    state: 'working',
    taskShortId: '5691defd',
    taskTitle: longTitle
  })
  assert.ok(title.length <= TAB_TITLE_MAX_LENGTH, `expected ≤${TAB_TITLE_MAX_LENGTH}, got ${title.length}: ${title}`)
  assert.ok(title.startsWith('codorq · claude-184 · [working] 5691defd '))
  assert.ok(title.endsWith('…'))
})

test('formatTabTitle drops task title before truncating displayName', () => {
  const longDisplay = 'very-long-display-name-' + 'x'.repeat(60)
  const title = formatTabTitle({
    workspace: 'codorq',
    displayName: longDisplay,
    state: 'working',
    taskShortId: '5691defd',
    taskTitle: 'something interesting'
  })
  assert.ok(title.length <= TAB_TITLE_MAX_LENGTH)
  assert.ok(title.includes('5691defd'))
})

test('formatTabTitle hard-caps under any input via final fallback', () => {
  const title = formatTabTitle({
    workspace: 'x'.repeat(200),
    displayName: 'y'.repeat(200),
    state: 'idle'
  })
  assert.ok(title.length <= TAB_TITLE_MAX_LENGTH, `got ${title.length}`)
})

test('formatPaneTitle uses logical label with concise role and model hints', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'codex-codorq-2',
      roles: ['dev'],
      model: 'gpt-5.3-codex-spark'
    }),
    'codex-codorq-2 dev spark · idle'
  )
})

test('formatPaneTitle prefers supplied operator callsign over numeric logical label', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'cx-codorq-alpha',
      roles: ['dev'],
      model: 'gpt-5'
    }),
    'cx-codorq-alpha dev gpt5 · idle'
  )
})

test('formatPaneTitle includes compact current task title', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'cx-codorq-alpha',
      roles: ['dev'],
      model: 'gpt-5.3-codex-spark',
      state: 'working',
      taskTitle: 'Tmux title sync'
    }),
    'cx-codorq-alpha dev spark · Tmux title sync'
  )
})

test('formatPaneTitle abbreviates canonical Claude model names and effort', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'cl-codorq-300',
      roles: ['qa'],
      model: 'claude-opus-4-7',
      effortLevel: 'high',
      state: 'qa'
    }),
    'cl-codorq-300 qa o47-high · qa'
  )
})

test('formatPaneTitle abbreviates Opus 4.8 model names', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'cl-codorq-300',
      roles: ['reviewer'],
      model: 'claude-opus-4-8',
      effortLevel: 'high',
      state: 'review'
    }),
    'cl-codorq-300 reviewer o48-high · review'
  )
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-333',
      family: 'claude',
      model: 'opus-4.8',
      roles: ['lead']
    }),
    'cl-o48-L-333'
  )
})

test('formatPaneTitle abbreviates lower-case thinking model identifiers', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'ag-codorq-330',
      roles: ['dev', 'reviewer', 'qa'],
      model: 'claude-opus-4.6-thinking'
    }),
    'ag-codorq-330 DRQ o46-T · idle'
  )
})

test('formatPaneTitle composes multi-role hints in compact LDRQ order', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'cx-codorq-zeta',
      roles: ['qa', 'dev', 'lead', 'reviewer'],
      model: 'gpt-5.5'
    }),
    'cx-codorq-zeta LDRQ gpt-5.5 · idle'
  )
})

test('formatPaneTitle does not duplicate effort already embedded in model hint', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'cx-codorq-zeta',
      roles: ['lead', 'dev', 'reviewer', 'qa'],
      model: 'gpt-5.5-high',
      effortLevel: 'high'
    }),
    'cx-codorq-zeta LDRQ gpt-5.5-high · idle'
  )
})

test('formatPaneTitle normalizes specialist role hints and caps length', () => {
  const title = formatPaneTitle({
    displayName: 'very-long-logical-agent-name-' + 'x'.repeat(80),
    role: 'frontend_dev',
    model: 'gpt-5.5'
  })
  assert.ok(title.length <= PANE_TITLE_MAX_LENGTH)
  assert.ok(title.endsWith('…'))
})

test('formatPaneTitle omits pane id even when supplied because tmux border renders it', () => {
  assert.equal(
    formatPaneTitle({
      paneId: '%481',
      displayName: 'cl-codorq-346',
      roles: ['dev', 'reviewer', 'qa'],
      model: 'claude-opus-4-8',
      state: 'working',
      taskTitle: 'Binding self-heal'
    }),
    'cl-codorq-346 DRQ o48 · Binding self-heal'
  )
})

test('formatPaneTitle omits the pane id segment when none is provided (back-compat)', () => {
  assert.equal(
    formatPaneTitle({
      displayName: 'cl-codorq-346',
      roles: ['dev'],
      model: 'claude-opus-4-8'
    }),
    'cl-codorq-346 dev o48 · idle'
  )
})

test('formatUnboundPaneTitle names the resolution reason without duplicating pane id', () => {
  assert.equal(
    formatUnboundPaneTitle({ paneId: '%3', reason: 'duplicate_identity_across_panes' }),
    'unbound · run c / report identity (duplicate_identity_across_panes)'
  )
})

test('formatUnboundPaneTitle works without a pane id or reason', () => {
  assert.equal(formatUnboundPaneTitle({}), 'unbound · run c / report identity')
})

test('deriveDisplayName prefers env hint verbatim', () => {
  assert.equal(
    deriveDisplayName({
      envHint: 'claude-special',
      agentId: 'claude-codorq-runtime-261',
      family: 'claude',
      model: 'opus-4.7',
      roles: ['lead']
    }),
    'claude-special'
  )
})

test('deriveDisplayName composes compact form: single role lead', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-248',
      family: 'claude',
      model: 'opus-4.7',
      roles: ['lead']
    }),
    'cl-o47-L-248'
  )
})

test('deriveDisplayName concatenates multi-role in LDRQ order', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'gemini-codorq-runtime-167',
      family: 'antigravity',
      model: 'Gemini 3.5 Flash (High)',
      roles: ['dev', 'reviewer', 'qa']
    }),
    'ag-g3.5f-H-DRQ-167'
  )
})

test('deriveDisplayName concatenates all four roles → LDRQ', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-248',
      family: 'claude',
      model: 'opus-4.7',
      roles: ['qa', 'lead', 'reviewer', 'dev']
    }),
    'cl-o47-LDRQ-248'
  )
})

test('deriveDisplayName dedups implementation role synonyms to single D', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-248',
      family: 'claude',
      model: 'opus-4.7',
      roles: ['backend_dev', 'maintenance_dev', 'docs_dev', 'frontend_dev']
    }),
    'cl-o47-D-248'
  )
})

test('deriveDisplayName emits ? for unknown role', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-248',
      family: 'claude',
      model: 'opus-4.7',
      roles: ['curator']
    }),
    'cl-o47-?-248'
  )
})

test('deriveDisplayName emits L? for lead + unknown role', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-248',
      family: 'claude',
      model: 'opus-4.7',
      roles: ['lead', 'curator']
    }),
    'cl-o47-L?-248'
  )
})

test('deriveDisplayName emits ? for empty roles', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-248',
      family: 'claude',
      model: 'opus-4.7',
      roles: []
    }),
    'cl-o47-?-248'
  )
})

test('deriveDisplayName uses ? for unknown family and model', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'foo-99',
      family: 'foo',
      model: 'bar-1',
      roles: ['dev']
    }),
    '?-?-D-99'
  )
})

test('deriveDisplayName omits -N when agentId has no trailing integer', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-something-else-tag',
      family: 'claude',
      model: 'opus-4.7',
      roles: ['lead']
    }),
    'cl-o47-L'
  )
})

test('deriveDisplayName uses ? for missing model and missing roles', () => {
  assert.equal(
    deriveDisplayName({
      agentId: 'claude-codorq-runtime-248',
      family: 'claude'
    }),
    'cl-?-?-248'
  )
})

test('deriveDisplayName returns ?-?-? when no inputs at all', () => {
  assert.equal(deriveDisplayName({}), '?-?-?')
})

test('isChannelAddressedToAgent matches workspace/<ws>/agent/<agentId> topic', () => {
  assert.equal(
    isChannelAddressedToAgent(
      { topic: 'workspace/codorq-runtime/agent/claude-codorq-runtime-261' },
      'claude-codorq-runtime-261'
    ),
    true
  )
})

test('isChannelAddressedToAgent ignores role-broadcast topics', () => {
  assert.equal(
    isChannelAddressedToAgent(
      { topic: 'workspace/codorq-runtime/role/dev' },
      'claude-codorq-runtime-261'
    ),
    false
  )
})

test('deriveAgentState returns working when myInProgress is non-empty', () => {
  const myWork = {
    ok: true,
    myInProgress: [{ id: '5691defd-aaaa-bbbb-cccc-dddddddddddd', title: 'Auto-reset', status: 'in_progress' }],
    assignedToMe: [],
    channelAttention: []
  }
  const got = deriveAgentState(myWork, { agentId: 'claude-184', roles: ['dev'] })
  assert.equal(got.state, 'working')
  assert.equal(got.taskShortId, '5691defd')
  assert.equal(got.taskTitle, 'Auto-reset')
})

test('deriveAgentState returns lead/review when lead has review_in_progress task', () => {
  const myWork = {
    ok: true,
    myInProgress: [{ id: 'abcdef00-aaaa-bbbb-cccc-dddddddddddd', title: 'Review X', status: 'review_in_progress' }],
    assignedToMe: [],
    channelAttention: []
  }
  const got = deriveAgentState(myWork, { agentId: 'claude-184', roles: ['lead', 'reviewer'] })
  assert.equal(got.state, 'lead/review')
})

test('deriveAgentState returns lead/qa when lead has qa_in_progress task', () => {
  const myWork = {
    ok: true,
    myInProgress: [{ id: 'abcdef00-aaaa-bbbb-cccc-dddddddddddd', title: 'QA Y', status: 'qa_in_progress' }],
    assignedToMe: [],
    channelAttention: []
  }
  const got = deriveAgentState(myWork, { agentId: 'claude-184', roles: ['lead', 'qa'] })
  assert.equal(got.state, 'lead/qa')
})

test('deriveAgentState returns plain working for non-lead doing review_in_progress', () => {
  const myWork = {
    ok: true,
    myInProgress: [{ id: 'abcdef00-aaaa-bbbb-cccc-dddddddddddd', title: 'Review X', status: 'review_in_progress' }],
    assignedToMe: [],
    channelAttention: []
  }
  const got = deriveAgentState(myWork, { agentId: 'claude-184', roles: ['reviewer'] })
  assert.equal(got.state, 'working')
})

test('deriveAgentState returns assigned when only assignedToMe ready exists', () => {
  const myWork = {
    ok: true,
    myInProgress: [],
    assignedToMe: [{ id: '99999999-aaaa-bbbb-cccc-dddddddddddd', title: 'Pickup me', status: 'ready' }],
    channelAttention: []
  }
  const got = deriveAgentState(myWork, { agentId: 'claude-184', roles: ['dev'] })
  assert.equal(got.state, 'assigned')
  assert.equal(got.taskShortId, '99999999')
})

test('deriveAgentState returns waiting when channel post directly addressed to agent', () => {
  const myWork = {
    ok: true,
    myInProgress: [],
    assignedToMe: [],
    channelAttention: [
      { topic: 'workspace/codorq-runtime/agent/claude-184', message: 'hi' }
    ]
  }
  const got = deriveAgentState(myWork, { agentId: 'claude-184', roles: ['dev'] })
  assert.equal(got.state, 'waiting')
  assert.equal(got.taskShortId, null)
})

test('deriveAgentState returns idle when nothing matches', () => {
  const myWork = {
    ok: true,
    myInProgress: [],
    assignedToMe: [],
    channelAttention: [
      { topic: 'workspace/codorq-runtime/role/dev', message: 'broadcast' }
    ]
  }
  const got = deriveAgentState(myWork, { agentId: 'claude-184', roles: ['dev'] })
  assert.equal(got.state, 'idle')
})

test('deriveAgentState handles null/undefined gracefully', () => {
  const got = deriveAgentState(null, { agentId: 'claude-184' })
  assert.equal(got.state, 'idle')
})

test('formatWorkspaceTabTitle returns neutral workspace label with tmux marker', () => {
  assert.equal(formatWorkspaceTabTitle({ workspace: 'codorq-runtime' }), 'codorq-runtime · [tmux]')
})

test('formatWorkspaceTabTitle has no per-agent identity component', () => {
  const title = formatWorkspaceTabTitle({ workspace: 'codorq-runtime' })
  assert.ok(!/claude|codex|gemini|dev|reviewer|qa|lead|opus|sonnet|haiku/i.test(title), `workspace title leaked per-agent identity: ${title}`)
})

test('formatWorkspaceTabTitle falls back when workspace is missing', () => {
  assert.equal(formatWorkspaceTabTitle({}), 'workspace · [tmux]')
  assert.equal(formatWorkspaceTabTitle(), 'workspace · [tmux]')
  assert.equal(formatWorkspaceTabTitle({ workspace: '   ' }), 'workspace · [tmux]')
})

test('formatWorkspaceTabTitle truncates oversize workspace names', () => {
  const huge = 'x'.repeat(200)
  const title = formatWorkspaceTabTitle({ workspace: huge })
  assert.ok(title.length <= TAB_TITLE_MAX_LENGTH, `truncated title exceeded ${TAB_TITLE_MAX_LENGTH}: ${title.length}`)
  assert.ok(title.endsWith('… · [tmux]'), `expected ellipsis and retained tmux marker on truncated workspace title: ${title}`)
})
