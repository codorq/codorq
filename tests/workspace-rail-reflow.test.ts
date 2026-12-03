// Fix coverage for task 8ba576bc (finding 770c4493): at a 1024px viewport the Workspaces Control
// rail is a fixed 320px track, and a select whose options carry a long workspace id
// (workspace/<id>/control) pushed its label past the rail and the viewport. Source-pattern
// assertions, matching this repo's convention for frontend layout regressions.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

function src(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

function rule(styles: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return styles.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{[^}]*\\}`))?.[0] || ''
}

test('Workspace rail: labels use a shrinkable single track so a long select cannot widen them', () => {
  const label = rule(src('web/src/styles.css'), '.workspace-intelligence-rail label')
  assert.match(label, /grid-template-columns:\s*minmax\(0, 1fr\)/)
  assert.match(label, /min-width:\s*0/)
  assert.match(label, /max-width:\s*100%/)
})

test('Workspace rail: selects shrink to the rail width and truncate long topic text', () => {
  const select = rule(src('web/src/styles.css'), '.workspace-intelligence-rail select')
  assert.match(select, /min-width:\s*0/)
  assert.match(select, /max-width:\s*100%/)
  assert.match(select, /text-overflow:\s*ellipsis/)
})

test('Workspace conversation: operator and lead messages have a dedicated scoped destination', () => {
  const tab = src('web/src/WorkspacesTab.tsx')
  const conversation = tab.slice(tab.indexOf("workspaceView === 'conversation' && ("), tab.indexOf("workspaceView === 'control' && ("))
  assert.match(conversation, /Operator ↔ lead/)
  assert.match(conversation, /<OperatorLeadConversation namespace=\{namespace\} workspaceId=\{selectedWorkspaceId\}/)
  assert.doesNotMatch(tab, /<h3>Human Channel<\/h3>/)
})

// Finding 4968069b (task 73036842): the Roster summary picker sized to its longest summary-task
// title (1220px) and scrolled the whole page horizontally at 1024px.
test('Roster summary picker: the label is a shrinkable single track', () => {
  const label = rule(src('web/src/styles.css'), '.roster-summary-picker')
  assert.match(label, /grid-template-columns:\s*minmax\(0, 1fr\)/)
  assert.match(label, /min-width:\s*0/)
  assert.match(label, /max-width:\s*100%/)
})

test('Roster summary picker: the select fills its label and truncates long summary titles', () => {
  const select = rule(src('web/src/styles.css'), '.roster-summary-picker select')
  assert.match(select, /width:\s*100%/)
  assert.match(select, /min-width:\s*0/)
  assert.match(select, /max-width:\s*100%/)
  assert.match(select, /text-overflow:\s*ellipsis/)
})
