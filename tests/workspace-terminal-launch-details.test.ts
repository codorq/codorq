import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { TerminalLaunchDetails } from '../web/src/WorkspacesTab.js'

test('terminal launch details hide raw command and prompt behind closed disclosure by default', () => {
  const markup = renderToStaticMarkup(
    createElement(TerminalLaunchDetails, {
      command: 'node dist/index.js up --workspace codorq-runtime',
      prompt: 'Start by loading the Codorq workspace bootstrap.'
    })
  )

  assert.match(markup, /<details class="terminal-launch-details">/)
  assert.doesNotMatch(markup, /<details class="terminal-launch-details" open="">/)
  assert.match(markup, /<summary>Raw launch details<\/summary>/)
  assert.match(markup, /node dist\/index\.js up --workspace codorq-runtime/)
  assert.match(markup, /Start by loading the Codorq workspace bootstrap\./)
})
