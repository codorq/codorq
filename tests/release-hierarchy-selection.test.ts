import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReleaseHierarchyList, moveSelectionLabel } from '../web/src/tasks/ReleaseHierarchyList.js'
import { applyReleaseFilter, effectiveReleaseId, resolveMembershipRoot, type HierarchyTask } from '../web/src/tasks/releaseHelpers.js'

;(globalThis as { React?: unknown }).React = React

// Task 45ced8e5: selecting a summary responds at once on a large workspace, the checkbox says what
// it selects, and provenance captions line up under the title.

function largeHierarchy(): HierarchyTask[] {
  const tasks: HierarchyTask[] = []
  for (let r = 0; r < 60; r++) {
    tasks.push({ id: `root${r}`, title: `Root ${r}`, status: 'in_progress', releaseId: r === 0 ? 'r1' : null, isSummaryTask: true })
    for (let k = 0; k < (r === 0 ? 206 : 30); k++) tasks.push({ id: `root${r}-c${k}`, title: `Child ${k}`, status: 'ready', summaryTaskId: `root${r}` })
  }
  return tasks
}

test('membership lookups over a 2,000-task hierarchy reuse one index instead of rebuilding it per task', () => {
  const tasks = largeHierarchy()
  assert.equal(tasks.length, 2036)
  const started = performance.now()
  for (const task of tasks) effectiveReleaseId(tasks, task)
  applyReleaseFilter(tasks, { kind: 'release', releaseId: 'r1' })
  const elapsed = performance.now() - started
  // Rebuilding the id index per lookup took 250-400 ms here; the cached index takes a few ms.
  assert.ok(elapsed < 100, `lookups took ${elapsed.toFixed(1)} ms`)
  assert.equal(effectiveReleaseId(tasks, tasks[5]), 'r1', 'a child inherits its root release')
  assert.deepEqual(resolveMembershipRoot(tasks, 'root0-c3'), { rootId: 'root0', depth: 1 })
  const copy = tasks.map((task) => (task.id === 'root0' ? { ...task, releaseId: 'r2' } : task))
  assert.equal(effectiveReleaseId(copy, copy[5]), 'r2', 'a new graph array is resolved afresh, not from the old cache')
})

test('the root checkbox names the summary and its descendants, and is not a select-all', () => {
  assert.equal(moveSelectionLabel('Ship 0.5', 206), 'Select Ship 0.5 and its 206 descendant tasks to move between releases')
  assert.equal(moveSelectionLabel('Ship 0.5', 1), 'Select Ship 0.5 and its 1 descendant task to move between releases')
  assert.equal(moveSelectionLabel('Lone task', 0), 'Select Lone task to move between releases')
  const markup = renderToStaticMarkup(React.createElement(ReleaseHierarchyList, {
    tasks: [
      { id: 'root', title: 'Ship 0.5', status: 'in_progress', releaseId: 'r1', isSummaryTask: true },
      { id: 'mid', title: 'Cockpit', status: 'ready', summaryTaskId: 'root', isSummaryTask: true },
      { id: 'leaf', title: 'Band order', status: 'ready', parentSummaryTaskId: 'mid' }
    ],
    releases: [{ id: 'r1', name: 'Codorq 0.5.0', rank: 1, state: 'active', revision: 1 }],
    selectedRootIds: [],
    onToggleRoot: () => {},
    collapsedRootIds: [],
    onToggleCollapsed: () => {},
    listIdentity: 'selection-test'
  }))
  assert.match(markup, /class="release-hierarchy-checkbox"[^>]*aria-label="Select Ship 0\.5 and its 2 descendant tasks to move between releases"/)
  assert.equal((markup.match(/type="checkbox"/g) || []).length, 1, 'only the root has a checkbox')
  assert.doesNotMatch(markup, /Release inherited from Ship 0\.5</)
  assert.match(markup, /Codorq 0\.5\.0 · descendants inherit/)
  assert.match(markup, /title="Cockpit — Release membership is inherited from the summary task Ship 0\.5"/)
  assert.match(markup, /title="Parent task: Cockpit">via Cockpit</)
})

test('rows are a fixed grid and the checkbox follows the theme', () => {
  const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  assert.match(css, /\.release-hierarchy-row > \.release-hierarchy-checkbox \{ grid-column: 1; \}/)
  assert.match(css, /\.release-hierarchy-row > \.release-hierarchy-via,\n\.release-hierarchy-row > \.release-hierarchy-membership,/)
  const rule = css.match(/^\.release-hierarchy-checkbox \{[^}]*\}/m)?.[0] ?? ''
  assert.match(rule, /accent-color: var\(--accent\);/)
  assert.match(rule, /color-scheme: dark;/)
  assert.match(css, /\[data-theme="light"\] \.release-hierarchy-checkbox \{ color-scheme: light; \}/)
  assert.doesNotMatch(css.match(/@media \(max-width: 960px\) \{[\s\S]*?\n\}/g)?.join('') ?? '', /grid-template-columns: auto auto minmax\(0, 1fr\) auto/, 'no narrow rule overrides the fixed columns')
})
