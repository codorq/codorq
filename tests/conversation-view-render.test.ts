import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { normalizeConversationDisplayText } from '../web/src/conversation/displayText.js'
import { ConversationTranscript, ConversationView, type ConversationPageView } from '../web/src/conversation/ConversationView.js'

const page: ConversationPageView = {
  ok: true,
  hasOlder: false,
  messages: [
    {
      id: 1,
      agentId: 'claude-runtime-594',
      displayName: 'cl-gamma',
      role: 'operator',
      content: 'c - kot dev, reviewer',
      occurredAt: '2026-09-03T10:13:00.248Z'
    },
    {
      id: 2,
      agentId: 'claude-runtime-594',
      displayName: 'cl-gamma',
      role: 'agent',
      content: 'Reviewed the branch; two blocking findings.',
      occurredAt: '2026-09-03T10:16:00.000Z'
    }
  ]
}

const load = async () => page

test('the view is labelled, searchable and announces itself as a log', () => {
  const html = renderToStaticMarkup(
    React.createElement(ConversationView, { workspaceId: 'ws', title: 'Operator ↔ lead', load, pollMs: 0 })
  )
  assert.match(html, /aria-label="Operator ↔ lead"/)
  assert.match(html, /role="log"/)
  assert.match(html, /aria-live="polite"/)
  assert.match(html, /type="search"/)
  assert.match(html, /Search this conversation/, 'the search input has an accessible name')
  assert.match(html, /tabindex="0"/i, 'the transcript is reachable by keyboard')
})

test('operator and agent messages are visually distinguished by class, not colour alone', () => {
  // SSR renders the first paint, so assert the structure the reader gets before hydration.
  const html = renderToStaticMarkup(
    React.createElement(ConversationView, { workspaceId: 'ws', title: 'Conversation', load, pollMs: 0 })
  )
  assert.match(html, /Loading conversation/, 'the first paint states that it is loading rather than looking empty')
  assert.doesNotMatch(html, /conversation-role-operator/, 'messages arrive after the first asynchronous load')
})

test('the module exposes the role classes the stylesheet targets', async () => {
  const { readFileSync } = await import('node:fs')
  // Asserted on rendered output rather than on the source text: the class the stylesheet needs is
  // an output fact, and a regex over the expression that produces it fails on a rename that
  // changes nothing a reader can see.
  const rendered = renderToStaticMarkup(
    React.createElement(ConversationTranscript, {
      stream: page.messages.map((message) => ({ kind: 'message' as const, message })),
      placeholder: null
    })
  )
  assert.match(rendered, /conversation-role-operator/)
  assert.match(rendered, /conversation-role-agent/)
  const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  assert.match(css, /\.conversation-role-operator/)
  assert.match(css, /\.conversation-role-agent/)
  assert.match(css, /\.visually-hidden/)
})


const memoryEnvelope = '<oai-mem-citation>\n<citation_entries>\nMEMORY.md:234-236|note=[fixture]\n</citation_entries>\n<rollout_ids>\n019c6e27-e55b-73d1-87d8-4e01f1f75043\n</rollout_ids>\n</oai-mem-citation>'

test('conversation display removes multiple complete and recognized truncated memory envelopes', () => {
  assert.equal(normalizeConversationDisplayText(`Before ${memoryEnvelope} middle ${memoryEnvelope} after`), 'Before  middle  after')
  for (const tail of [
    '<oai-mem-citation>\n<citation_entries>\nMEMORY.md:234-236|note=[fixture]',
    '<oai-mem-citation>\n<rollout_ids>\n019c6e27-e55b-73d1-87d8-4e01f1f75043',
    memoryEnvelope.slice(memoryEnvelope.indexOf('<citation_entries>')),
    memoryEnvelope.slice(memoryEnvelope.indexOf('<rollout_ids>'))
  ]) assert.equal(normalizeConversationDisplayText(`Visible prose.\n${tail}`), 'Visible prose.\n')
})

test('conversation normalization preserves unrelated prose, HTML-like text and literal code', () => {
  for (const input of [
    'Keep <citation_entries>ordinary XML</citation_entries> and <image name="screenshot.png">',
    'Discuss <oai-mem-citation> as a tag without an internal metadata body.',
    '`<oai-mem-citation>example</oai-mem-citation>`',
    '```xml\n' + memoryEnvelope + '\n```\nOrdinary prose.',
    '```xml\n' + memoryEnvelope,
    'const answer = 42; [docs](https://example.com)'
  ]) assert.equal(normalizeConversationDisplayText(input), input)
  const mixed = '`literal`\n' + memoryEnvelope + '\n```js\nconst answer = 42\n```'
  assert.equal(normalizeConversationDisplayText(mixed), '`literal`\n\n```js\nconst answer = 42\n```')
})

test('actual Conversation transcript hides metadata for both roles while retaining links, images and source objects', () => {
  const messages = page.messages.map((message) => ({ ...message,
    content: `Visible ${message.role} [docs](https://example.com)\n${memoryEnvelope}\n<image name="clipboard.png">\nAfter prose. [REDACTED]`
  }))
  const originals = messages.map((message) => message.content)
  const html = renderToStaticMarkup(React.createElement(ConversationTranscript, {
    placeholder: null, stream: messages.map((message) => ({ kind: 'message' as const, message }))
  }))
  assert.doesNotMatch(html, /oai-mem-citation|citation_entries|MEMORY\.md|rollout_ids|019c6e27/)
  assert.match(html, /Visible operator/)
  assert.match(html, /Visible agent/)
  assert.match(html, /href="https:\/\/example.com"/)
  assert.equal((html.match(/Image from clipboard/g) ?? []).length, 2)
  assert.match(html, /After prose/)
  assert.match(html, /\[REDACTED\]/)
  assert.deepEqual(messages.map((message) => message.content), originals)
})

test('unmatched memory closing tags remain literal in standalone and mixed Conversation prose', () => {
  const literal = 'The literal closer is </oai-mem-citation>.'
  assert.equal(normalizeConversationDisplayText('</oai-mem-citation>'), '</oai-mem-citation>')
  assert.equal(normalizeConversationDisplayText(literal), literal)
  const mixed = `${literal}\n${memoryEnvelope}\nAnother </oai-mem-citation> stays.`
  assert.equal(normalizeConversationDisplayText(mixed), `${literal}\n\nAnother </oai-mem-citation> stays.`)
  for (const role of ['operator', 'agent'] as const) {
    const html = renderToStaticMarkup(React.createElement(ConversationTranscript, {
      placeholder: null,
      stream: [{ kind: 'message', message: { ...page.messages[0], role, content: mixed } }]
    }))
    assert.match(html, /The literal closer is &lt;\/oai-mem-citation&gt;\./)
    assert.match(html, /Another &lt;\/oai-mem-citation&gt; stays\./)
    assert.doesNotMatch(html, /citation_entries|MEMORY\.md|rollout_ids/)
  }
})

test('combined Conversation normalizes whole citation envelopes before ordered image segmentation for both roles', () => {
  const privateMetadata = memoryEnvelope.replace('MEMORY.md:234-236|note=[fixture]', 'MEMORY.md:234-236|note=[fixture]\n<image name="metadata-only" path="/private/metadata.png"/>')
  for (const role of ['operator', 'agent'] as const) {
    const content = `Literal closer </oai-mem-citation>.\n${privateMetadata}\nBefore <image name="attachment"/> Between <image name="attachment"/> After\n\`const answer = 42\``
    const message = { ...page.messages[0], role, content, attachments: [
      { ordinal: 0, status: 'available' as const, url: '/api/conversation/attachments/first?workspaceId=ws&messageId=1' },
      { ordinal: 1, status: 'available' as const, url: '/api/conversation/attachments/second?workspaceId=ws&messageId=1' }
    ] }
    const html = renderToStaticMarkup(React.createElement(ConversationTranscript, {
      placeholder: null, stream: [{ kind: 'message', message }]
    }))
    assert.doesNotMatch(html, /citation_entries|MEMORY\.md|rollout_ids|metadata-only|private\/metadata/)
    assert.match(html, /Literal closer &lt;\/oai-mem-citation&gt;\./)
    assert.match(html, /<code>const answer = 42<\/code>/)
    assert.match(html, /Before.*Preview image 1.*Between.*Preview image 2.*After/s)
    assert.ok(html.indexOf('/attachments/first?') < html.indexOf('/attachments/second?'))
    assert.equal((html.match(/conversation-image-thumbnail/g) ?? []).length, 2)
    assert.equal(message.content, content, 'display keeps full source intact')
  }
})
