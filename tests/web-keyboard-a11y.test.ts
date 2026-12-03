import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PRIMARY_SECTIONS, navigationGroups } from '../web/src/shared/navigation.js'

function src(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

test('one navigation region replaces the tab strips with real, current-page-aware links', () => {
  const app = src('web/src/App.tsx')
  const nav = src('web/src/shell/AppNavigation.tsx')
  const workspaces = src('web/src/WorkspacesTab.tsx')

  // Task 1926fe68: the primary, section and workspace tab strips became one grouped navigation.
  assert.doesNotMatch(app, /role="tablist"|KeyboardTabList/)
  assert.doesNotMatch(workspaces, /role="tab"|KeyboardTabList/)
  assert.match(nav, /<nav id=\{id\} className=\{`app-nav\$\{open \? ' app-nav-open' : ''\}`\} aria-label="Main">/)
  assert.match(nav, /aria-current=\{item\.active \? 'page' : undefined\}/)
  assert.match(nav, /href=\{hrefFor\(item\.hash\)\}/)
  // Modified clicks keep the browser's own link behaviour (new tab, copy link).
  assert.match(nav, /event\.metaKey \|\| event\.ctrlKey \|\| event\.shiftKey \|\| event\.altKey/)
  assert.match(app, /aria-controls="app-nav"/)
  assert.match(app, /aria-expanded=\{navOpen\}/)
  assert.match(app, /aria-expanded=\{settingsOpen\}/)
  const sectionLabels = PRIMARY_SECTIONS.map((section) => section.label)
  assert.ok(sectionLabels.includes('Work'))
  assert.ok(sectionLabels.includes('Observability'))
  const review = navigationGroups('tasks', 'review', '').flatMap(group => group.items).find(item => item.label === 'Review & QA')
  assert.equal(review?.hash, 'tasks/review')
  assert.equal(review?.active, true)
})

test('core cockpit and operator rows support Enter and Space activation', () => {
  const files = [
    src('web/src/cockpit/AttentionRail.tsx'),
    src('web/src/cockpit/ActivitySpine.tsx'),
    src('web/src/cockpit/WorkspaceMatrix.tsx'),
    src('web/src/ChannelsTab.tsx'),
    src('web/src/WorkspacesTab.tsx'),
    src('web/src/agents/AgentRosterRow.tsx')
  ]

  for (const content of files) {
    assert.match(content, /activateOnEnterOrSpace/)
    assert.match(content, /tabIndex=\{?(?:0|[^}]*\? 0)/)
  }
})

test('inspector and modal surfaces close on Escape and retain visible focus styling', () => {
  const components = src('web/src/components.tsx')
  const cockpitInspector = src('web/src/cockpit/CockpitInspector.tsx')
  const styles = src('web/src/styles.css')

  assert.match(components, /role="dialog"/)
  assert.match(components, /aria-modal="true"/)
  assert.match(components, /event\.key === 'Escape'/)
  assert.match(cockpitInspector, /event\.key === 'Escape'/)
  assert.match(styles, /\.cockpit-attention-item:focus-visible/)
  assert.match(styles, /\.roster-row:focus-visible/)
  assert.match(styles, /\.channel-topic:focus-visible/)
})
