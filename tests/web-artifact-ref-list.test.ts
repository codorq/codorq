import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ArtifactRefList } from '../web/src/cockpit/ArtifactRefList.js'
import { CockpitInspector } from '../web/src/cockpit/CockpitInspector.js'
import { ToastProvider } from '../web/src/useToast.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

// Finding d7aea838: ArtifactRefList is a new interactive component but nothing rendered it with a
// real artifact present -- the only live check exercised the empty ("No artifact produced")
// fixture, which cannot prove Copy/Open render correctly for an actual reference.
test('ArtifactRefList renders a Copy action for every reference and an Open link only for URL-shaped paths', () => {
  const html = renderToStaticMarkup(React.createElement(ArtifactRefList, {
    refs: [
      { label: 'Branch/commit', path: 'proposal/migration-plan @ abc1234' },
      { label: 'PR', path: 'https://example.com/pr/42' }
    ]
  }))

  assert.match(html, /Branch\/commit: proposal\/migration-plan @ abc1234/)
  assert.match(html, /PR: https:\/\/example\.com\/pr\/42/)
  // Every reference gets a Copy button -- two refs, two Copy buttons.
  assert.equal((html.match(/>Copy</g) || []).length, 2)
  // Only the URL-shaped ref gets an Open link.
  assert.match(html, /<a href="https:\/\/example\.com\/pr\/42"[^>]*>Open<\/a>/)
  assert.doesNotMatch(html, /<a href="proposal\/migration-plan @ abc1234"/)
})

test('ArtifactRefList renders the honest empty state when no artifact was produced', () => {
  const html = renderToStaticMarkup(React.createElement(ArtifactRefList, { refs: [] }))
  assert.match(html, /No artifact produced\./)
  assert.doesNotMatch(html, />Copy</)
})

// Finding d7aea838: prove artifactRefs actually propagates from SelectedEntity into the rendered
// Inspector for a real artifact-present fixture, not just the no-artifact case already covered.
test('CockpitInspector renders the selected task\'s artifactRefs via ArtifactRefList', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(CockpitInspector, {
        namespace: 'work',
        selectedEntity: {
          kind: 'task',
          id: 'task-with-artifact',
          workspaceId: 'ws1',
          artifactRefs: [{ label: 'Branch/commit', path: 'proposal/migration-plan @ abc1234' }]
        },
        onClose: () => undefined
      })
    )
  )

  assert.match(html, /Branch\/commit: proposal\/migration-plan @ abc1234/)
  assert.match(html, />Copy</)
})
