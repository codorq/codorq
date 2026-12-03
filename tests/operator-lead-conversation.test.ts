import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConversationTranscript } from '../web/src/conversation/ConversationView.js'
import { OperatorLeadConversation } from '../web/src/conversation/OperatorLeadConversation.js'
import {
  buildConversationStream,
  describeCaptureStatus,
  describeHistoryBreak,
  selectConversationPlaceholder,
  selectOperatorLeadMessages,
  type ConversationMessageView,
  type ConversationPageView,
  type HistoryBreakView,
  type LeadAttribution
} from '../web/src/conversation/conversationStream.js'

// Fixtures for the states the contract requires the reader to distinguish. Each one is the whole
// API page, because that is the unit the backend will actually send.

const message = (over: Partial<ConversationMessageView> & Pick<ConversationMessageView, 'id' | 'role' | 'occurredAt'>): ConversationMessageView => ({
  agentId: over.agentId ?? 'claude-codorq-runtime-599',
  displayName: over.displayName ?? 'cl-codorq-gamma',
  content: over.content ?? 'text',
  leadAttribution: over.leadAttribution,
  ...over
})

const page = (over: Partial<ConversationPageView> = {}): ConversationPageView => ({
  ok: true,
  hasOlder: false,
  messages: [],
  captureStatus: { configured: true, lastCaptureAt: '2026-09-07T06:00:00.000Z', oldestIsRetentionBoundary: false },
  ...over
})

const historyBreak = (cause: HistoryBreakView['cause'], occurredAt: string, withheldCount?: number): HistoryBreakView =>
  ({ id: `${cause}-${occurredAt}`, cause, occurredAt, withheldCount })

const normalExchange = page({
  messages: [
    message({ id: 1, role: 'operator', occurredAt: '2026-09-07T05:00:00.000Z', content: 'claim the integration task' }),
    message({ id: 2, role: 'agent', occurredAt: '2026-09-07T05:01:00.000Z', content: 'claimed; two findings open', leadAttribution: 'lead' })
  ]
})

const fixtures = {
  normal: normalExchange,
  empty: page({ messages: [] }),
  notRecording: page({ captureStatus: { configured: false, oldestIsRetentionBoundary: false } }),
  awaitingCapture: page({ captureStatus: { configured: true, oldestIsRetentionBoundary: false } }),
  purged: page({ captureStatus: { configured: true, lastCaptureAt: '2026-09-07T06:00:00.000Z', oldestIsRetentionBoundary: true } }),
  captureUnknown: page({ captureStatus: undefined }),
  retentionBoundary: page({
    messages: normalExchange.messages,
    breaks: [historyBreak('retention', '2026-09-07T04:00:00.000Z')],
    captureStatus: { configured: true, lastCaptureAt: '2026-09-07T06:00:00.000Z', oldestIsRetentionBoundary: true }
  }),
  truncated: page({
    messages: normalExchange.messages,
    breaks: [historyBreak('truncation', '2026-09-07T05:00:30.000Z')]
  }),
  captureGap: page({
    messages: normalExchange.messages,
    breaks: [historyBreak('capture-gap', '2026-09-07T05:00:30.000Z')]
  }),
  withheldLegacy: page({
    messages: normalExchange.messages,
    breaks: [historyBreak('withheld-legacy', '2026-09-07T04:30:00.000Z', 12)]
  }),
  paging: page({ messages: normalExchange.messages, hasOlder: true, olderCursor: 'cursor-1' })
}

const render = (element: React.ReactElement) => renderToStaticMarkup(element)

const transcriptFor = (source: ConversationPageView, over: { query?: string; loading?: boolean; error?: string | null } = {}) =>
  render(React.createElement(ConversationTranscript, {
    stream: buildConversationStream({ ...source, messages: selectOperatorLeadMessages(source.messages) }),
    placeholder: selectConversationPlaceholder({
      page: { ...source, messages: selectOperatorLeadMessages(source.messages) },
      loading: over.loading ?? false,
      error: over.error ?? null,
      query: over.query
    }),
    hasOlder: source.hasOlder,
    onLoadOlder: source.olderCursor ? () => {} : undefined
  }))

test('the four empty meanings are distinct states, not one blank page', () => {
  const kinds = ['empty', 'notRecording', 'awaitingCapture', 'purged'] as const
  const rendered = kinds.map((kind) => transcriptFor(fixtures[kind]))
  const classes = rendered.map((html) => /conversation-placeholder-([a-z-]+)/.exec(html)?.[1])
  assert.deepEqual(classes, ['empty', 'not-recording', 'awaiting-capture', 'purged'])
  assert.equal(new Set(rendered).size, kinds.length, 'each empty meaning renders different prose')
  assert.match(rendered[1], /No verified capture has reached this workspace/)
  assert.match(rendered[1], /post-response hook and session attribution/)
  assert.doesNotMatch(rendered[1], /not configured/, 'store health cannot prove installed hook configuration')
  assert.match(rendered[3], /purged by retention/, 'purged names retention as the cause')
})

test('a build with no capture status says so instead of claiming nothing was said', () => {
  const html = transcriptFor(fixtures.captureUnknown)
  assert.match(html, /conversation-placeholder-capture-unknown/)
  assert.match(html, /cannot be shown/)
  assert.doesNotMatch(html, /Nothing has been said/, 'unknown capture state is never reported as an empty conversation')
})

test('a search with no hits is not confused with an empty conversation', () => {
  const html = transcriptFor(fixtures.empty, { query: 'nonexistent' })
  assert.match(html, /conversation-placeholder-no-search-match/)
})

test('a hole in the history breaks the prose and names its own cause', () => {
  for (const [kind, expectedClass, expectedCopy] of [
    ['retentionBoundary', 'conversation-break-retention', /Retention deleted everything before this point/],
    ['truncated', 'conversation-break-truncation', /not continuous/],
    ['captureGap', 'conversation-break-capture-gap', /capture did not/],
    ['withheldLegacy', 'conversation-break-withheld-legacy', /keeps them withheld/]
  ] as const) {
    const html = transcriptFor(fixtures[kind])
    assert.match(html, new RegExp(expectedClass), `${kind} carries its own class`)
    assert.match(html, expectedCopy, `${kind} explains itself`)
    assert.match(html, /role="note"/, `${kind} is announced rather than being a decorative rule`)
  }
})

test('a withheld interval reports how many messages it hides when the count is known', () => {
  assert.match(transcriptFor(fixtures.withheldLegacy), /\(12 messages\)/)
  assert.doesNotMatch(
    describeHistoryBreak(historyBreak('withheld-legacy', '2026-09-07T04:30:00.000Z')),
    /\(/,
    'an unknown count is left unstated rather than rendered as zero'
  )
})

test('a break lands between the exchanges it separates, not at one end', () => {
  const stream = buildConversationStream(fixtures.truncated)
  assert.deepEqual(stream.map((entry) => entry.kind), ['message', 'break', 'message'])
})

test('the lead badge is present for lead turns, absent for unresolvable ones, and never says not-lead', () => {
  const attributions: LeadAttribution[] = ['lead', 'unresolvable']
  const [asLead, asUnresolvable] = attributions.map((leadAttribution) => transcriptFor(page({
    messages: [message({ id: 1, role: 'agent', occurredAt: '2026-09-07T05:01:00.000Z', leadAttribution })]
  })))
  assert.match(asLead, /conversation-lead-badge/)
  assert.doesNotMatch(asUnresolvable, /conversation-lead-badge/, 'unresolvable attribution shows no badge')
  assert.doesNotMatch(asUnresolvable, /not-lead|Not lead/, 'absence of a badge is neutral, never a negative claim')
})

test('the default view drops non-lead agent prose and runtime-injected prompts', () => {
  const mixed = [
    message({ id: 1, role: 'operator', occurredAt: '2026-09-07T05:00:00.000Z', content: 'claim the integration task' }),
    message({ id: 2, role: 'operator', occurredAt: '2026-09-07T05:00:10.000Z', content: 'codorq-wake: automated runtime check-in' }),
    message({ id: 3, role: 'operator', occurredAt: '2026-09-07T05:00:20.000Z', content: 'wake:auto' }),
    message({ id: 4, role: 'agent', occurredAt: '2026-09-07T05:01:00.000Z', content: 'claimed', leadAttribution: 'lead' }),
    message({ id: 5, role: 'agent', occurredAt: '2026-09-07T05:02:00.000Z', content: 'reviewing a branch', leadAttribution: 'not-lead' }),
    message({ id: 6, role: 'agent', occurredAt: '2026-09-07T05:03:00.000Z', content: 'older reply', leadAttribution: 'unresolvable' })
  ]
  assert.deepEqual(selectOperatorLeadMessages(mixed).map((entry) => entry.id), [1, 4, 6])
  const html = transcriptFor(page({ messages: mixed }))
  assert.doesNotMatch(html, /codorq-wake:|wake:auto/, 'automated wake content never reaches the reader')
  assert.doesNotMatch(html, /reviewing a branch/, 'another agent&#x27;s prose is not part of the operator↔lead thread')
})

test('paging is offered only when there is older history and a cursor to fetch it with', () => {
  assert.match(transcriptFor(fixtures.paging), /Load older messages/)
  assert.doesNotMatch(transcriptFor(fixtures.normal), /Load older messages/)
  const noCursor = transcriptFor(page({ messages: fixtures.normal.messages, hasOlder: true }))
  assert.match(noCursor, /disabled=""/, 'hasOlder without a cursor disables the control rather than lying about it')
})

test('loading and error are transcript states of their own', () => {
  const kindOf = (input: Parameters<typeof selectConversationPlaceholder>[0]) =>
    selectConversationPlaceholder(input)?.kind
  assert.equal(kindOf({ loading: true }), 'loading')
  assert.equal(kindOf({ page: fixtures.empty, loading: false, error: 'boom' }), 'error')
  assert.equal(
    kindOf({ page: fixtures.notRecording, loading: false, error: 'boom' }),
    'error',
    'a failed request must not be reported as a capture configuration fact'
  )
})

test('the approved scope has no export: no control, and nothing that implies one is coming', () => {
  const html = render(React.createElement(OperatorLeadConversation, { workspaceId: 'codorq-runtime', pollMs: 0 }))
  assert.doesNotMatch(html, /conversation-export/)
  assert.doesNotMatch(html, /export/i)
})

test('the view is named for the operator↔lead thread and reports capture health in its header', () => {
  const html = render(React.createElement(OperatorLeadConversation, { workspaceId: 'codorq-runtime', pollMs: 0 }))
  assert.match(html, /aria-label="Operator ↔ Lead Conversation"/)
  assert.match(html, /operator-lead-capture-status/)
  assert.equal(describeCaptureStatus(undefined), 'Capture status unknown')
  assert.equal(describeCaptureStatus(fixtures.notRecording.captureStatus), 'Not recording')
  assert.equal(describeCaptureStatus(fixtures.awaitingCapture.captureStatus), 'Configured, never captured')
  assert.equal(describeCaptureStatus(fixtures.normal.captureStatus), 'Recording')
})

test('the stylesheet carries every class the transcript states rely on', async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  for (const selector of [
    '.conversation-break',
    '.conversation-break-withheld-legacy',
    '.conversation-lead-badge',
    '.conversation-load-older',
    '.operator-lead-capture-status',
    '.conversation-view-controls'
  ]) {
    assert.match(css, new RegExp(selector.replace('.', '\\.') + '[ ,{]'), `${selector} is styled`)
  }
})

test('the cockpit exposes conversation separately from operator feed and the app Events pane', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../web/src/CockpitTab.tsx', import.meta.url), 'utf8')
  const app = readFileSync(new URL('../web/src/App.tsx', import.meta.url), 'utf8')
  const events = readFileSync(new URL('../web/src/EventsTab.tsx', import.meta.url), 'utf8')
  // Each is its own Cockpit view URL (#home/<view>) since the bounded bands (task 9074a25f).
  assert.match(source, /conversation: 'Operator ↔ lead conversation'/)
  assert.match(source, /feed: 'Operator feed'/)
  assert.match(source, /OperatorLeadConversation[^>]*workspaceId=\{scopeWorkspaceId\}/)
  assert.match(source, /view === 'feed' \?/)
  assert.match(app, /activeTab === 'events' && <EventsTab/)
  assert.match(events, /<h2 tabIndex=\{-1\}>Events<\/h2>/)
})
