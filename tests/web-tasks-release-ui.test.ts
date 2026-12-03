import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { ReleaseRail } from '../web/src/tasks/ReleaseRail.js'
import { ReleaseHierarchyList } from '../web/src/tasks/ReleaseHierarchyList.js'
import { ReleaseMoveBar } from '../web/src/tasks/ReleaseMoveBar.js'
import { ReleasePage, reorderedIds } from '../web/src/tasks/ReleasePage.js'
import type { HierarchyTask, ReleaseSummary } from '../web/src/tasks/releaseHelpers.js'

// Tier 2/3 of docs/plans/RELEASE_UI_ACCEPTANCE_SCENARIOS.md: the components are mounted and their
// rendered markup asserted, so these fail if the rendering changes — unlike a regex over source,
// which passes as long as a string survives somewhere in the file.

const release = (id: string, over: Partial<ReleaseSummary> = {}): ReleaseSummary => ({
  id, name: id, rank: 1, state: 'planned', revision: 1, ...over
})
const task = (id: string, over: Partial<HierarchyTask> = {}): HierarchyTask => ({
  id, title: id, status: 'ready', ...over
})
const noop = () => {}

const rail = (props: Partial<React.ComponentProps<typeof ReleaseRail>> = {}) =>
  renderToStaticMarkup(React.createElement(ReleaseRail, {
    releases: [release('r1', { name: '0.4.0', rank: 1, state: 'active', targetDate: '2026-09-30' })],
    tasks: [task('t1', { releaseId: 'r1', status: 'done' }), task('t2', { releaseId: 'r1' }), task('t3')],
    filter: { kind: 'all' },
    onFilterChange: noop,
    ...props
  }))

const list = (props: Partial<React.ComponentProps<typeof ReleaseHierarchyList>> = {}) =>
  renderToStaticMarkup(React.createElement(ReleaseHierarchyList, {
    listIdentity: 'release-ui',
    tasks: [
      task('top', { title: 'Core Engine', isSummaryTask: true, releaseId: 'r1' }),
      task('child', { title: 'Storage adapter', summaryTaskId: 'top' }),
      task('mid', { title: 'DB Engine', parentSummaryTaskId: 'top', isSummaryTask: true }),
      task('deep', { title: 'Migrations', summaryTaskId: 'mid' })
    ],
    releases: [release('r1', { name: '0.4.0' })],
    selectedRootIds: [],
    onToggleRoot: noop,
    collapsedRootIds: [],
    onToggleCollapsed: noop,
    ...props
  }))

const moveBar = (props: Partial<React.ComponentProps<typeof ReleaseMoveBar>> = {}) =>
  renderToStaticMarkup(React.createElement(ReleaseMoveBar, {
    tasks: [task('top', { isSummaryTask: true }), task('child', { summaryTaskId: 'top' }), task('solo')],
    releases: [release('r1', { name: '0.4.0' }), release('r-old', { name: '0.3.0', state: 'released' })],
    selectedRootIds: ['top'],
    targetReleaseId: 'r1',
    onTargetChange: noop,
    onConfirm: noop,
    onClearSelection: noop,
    ...props
  }))

test('the rail is a vertical tablist with Backlog pinned above the releases', () => {
  const markup = rail()
  assert.match(markup, /role="tablist"/)
  assert.match(markup, /aria-orientation="vertical"/)
  const backlogAt = markup.indexOf('>Backlog<')
  const releaseAt = markup.indexOf('>0.4.0<')
  assert.ok(backlogAt > -1 && releaseAt > -1, 'both entries render')
  assert.ok(backlogAt < releaseAt, 'Backlog is pinned above releases')
  assert.match(markup, /role="tab"/)
  assert.match(markup, /aria-selected="true"/)
})

test('the rail states progress as leaf counts and exposes it to assistive tech', () => {
  const markup = rail()
  // One of the two release members is done: 1/2, and the summary-free board must not inflate it.
  assert.match(markup, /aria-label="0\.4\.0 progress: 1 of 2 executable leaves recorded complete; 0 delivery-proven; 0 tested"/)
  assert.match(markup, /role="progressbar"/)
  assert.match(markup, /aria-valuenow="50"/)
})

test('the compact rail preserves readable release names, target dates, and sequence tags without duplicating versions', () => {
  const markup = rail({
    releases: [
      release('released', { name: 'Codorq 0.4.0', version: '0.4.0', rank: 0, state: 'released' }),
      release('next', { name: 'Codorq', version: '0.5.0', rank: 1, state: 'planned', targetDate: '2026-10-01' }),
      release('later', { name: 'Codorq 1.0.0', version: '1.0.0', rank: 2, state: 'planned', targetDate: '2026-11-01' })
    ]
  })

  assert.match(markup, /<span class="release-rail-name">Codorq<\/span><span class="release-rail-version">0\.5\.0<\/span>/)
  assert.equal((markup.match(/<span class="release-rail-version">0\.5\.0<\/span>/g) || []).length, 1)
  assert.match(markup, /<span class="release-rail-name">Codorq 1\.0\.0<\/span>/)
  assert.doesNotMatch(markup, /<span class="release-rail-name">Codorq 1\.0\.0<\/span><span class="release-rail-version">1\.0\.0<\/span>/)
  assert.match(markup, /release-rail-phase-tag next">Next<\/span>/)
  assert.match(markup, /release-rail-phase-tag ">Later<\/span>/)
  assert.match(markup, /release-rail-phase-tag completed">Last Completed<\/span>/)
  // Task d8c29be5: target dates and planning controls moved to the release page.
  assert.doesNotMatch(markup, /Target 2026|No target date|release-rail-mode-select|Move Codorq/)
})

test('cancelled releases are hidden behind an explicit toggle rather than dropped', () => {
  const releases = [release('r1', { name: '0.4.0' }), release('r-x', { name: '0.2.0', state: 'cancelled', rank: 2 })]
  const hidden = rail({ releases, onToggleCancelled: noop })
  assert.doesNotMatch(hidden, />0\.2\.0</)
  assert.match(hidden, /Show cancelled \(1\)/)
  assert.match(hidden, /aria-expanded="false"/)

  const shown = rail({ releases, onToggleCancelled: noop, showCancelled: true })
  assert.match(shown, />0\.2\.0</)
  assert.match(shown, /Hide cancelled \(1\)/)
})

test('empty, loading, and failed release states stay distinct without fabricated zero counts', () => {
  const empty = rail({ releases: [], tasks: [] })
  assert.match(empty, /No releases in this workspace yet/)
  assert.match(empty, /No executable tasks/)
  assert.doesNotMatch(empty, /0\/0/)
  const loading = rail({ releases: [], tasks: [], releasesLoading: true })
  assert.match(loading, /Loading releases/)
  assert.doesNotMatch(loading, /No releases in this workspace yet|No tasks in this release/)
  const failed = rail({ releases: [], tasks: [], releasesError: 'network unavailable', onRetry: noop })
  assert.match(failed, /Releases unavailable/)
  assert.match(failed, />Retry</)
  assert.doesNotMatch(failed, /No releases in this workspace yet/)
  assert.match(list({ tasks: [] }), /No tasks match this filter\./)
})

test('descendants render no checkbox at all (AC7: selection controls appear only on movable roots)', () => {
  // Fixture has exactly one root ('top'/Core Engine) and three descendants (child, mid, deep): a
  // checkbox for every descendant, even disabled, is exactly the clutter AC7 rules out.
  const markup = list()
  const checkboxCount = (markup.match(/<input/g) || []).length
  assert.equal(checkboxCount, 1, 'only the single root row may render a checkbox')
  assert.doesNotMatch(markup, /disabled=""/, 'no row renders a disabled checkbox')
  assert.doesNotMatch(markup, />Release inherited from Core Engine</)
  assert.match(markup, /descendants inherit/)
})

test('the one root checkbox is enabled and labeled for selection', () => {
  const markup = list()
  assert.match(markup, /<input type="checkbox"[^>]*title="Select Core Engine (and its \d+ descendant tasks? )?to move between releases"/)
})

test('a root belonging to an already-released release gets no selection control (AC7)', () => {
  // QA finding on task cebe4437: validateMoveSelection (releaseHelpers.ts) refuses to move a root
  // out of a released release (RELEASE_SCOPE_LOCKED), so an enabled checkbox for it is misleading
  // regardless of what the operator clicks. Matches the descendant fix: omit, don't just disable.
  const markup = list({ releases: [release('r1', { name: '0.4.0', state: 'released' })] })
  assert.equal((markup.match(/<input/g) || []).length, 0, 'a root whose release is released must render no checkbox')
})

test('a Backlog root (no release at all) keeps its selection control', () => {
  const markup = list({
    tasks: [task('top', { title: 'Core Engine', isSummaryTask: true, releaseId: null })],
    releases: []
  })
  assert.match(markup, /<input type="checkbox"[^>]*title="Select Core Engine (and its \d+ descendant tasks? )?to move between releases"/)
})

test('a legacy deeper chain stays visible at one indent with a via caption', () => {
  const markup = list()
  assert.match(markup, /class="release-hierarchy-row depth-1"[^>]*data-task-id="deep"/)
  assert.match(markup, /via DB Engine/)
  assert.doesNotMatch(markup, /depth-2/)
})

test('a summary root is expandable and collapsing hides only its own descendants', () => {
  const expanded = list()
  assert.match(expanded, /aria-expanded="true"/)
  assert.match(expanded, /data-task-id="child"/)
  assert.doesNotMatch(expanded, /data-task-id="child"[^>]*hidden=""/, 'expanded descendants are not hidden')

  const collapsed = list({ collapsedRootIds: ['top'] })
  assert.match(collapsed, /aria-expanded="false"/)
  // Review finding c3d43d56: a collapsed descendant must stay in the DOM (as a valid, resolvable
  // aria-controls target) but be natively hidden, not unmounted outright.
  assert.match(collapsed, /id="release-child-child"[^>]*hidden=""/, 'a collapsed descendant row stays in the DOM, hidden')
  assert.match(collapsed, /id="release-child-deep"[^>]*hidden=""/)
  assert.doesNotMatch(collapsed, /data-task-id="top"[^>]*hidden=""/, 'the root itself is never hidden')
  assert.match(collapsed, /data-task-id="top"/)
})

test('collapsed descendants and their paging controls stay hidden under the production stylesheet', () => {
  const dom = new JSDOM('<style></style><body></body>')
  dom.window.document.querySelector('style')!.textContent = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  const tasks = [
    task('top', { isSummaryTask: true, releaseId: 'r1' }),
    ...Array.from({ length: 20 }, (_, index) => task(`child-${index}`, { summaryTaskId: 'top' })),
    task('other', { releaseId: 'r1' })
  ]
  try {
    for (const collapsed of [false, true, false]) {
      dom.window.document.body.innerHTML = list({ tasks, selectedRootIds: ['top'], collapsedRootIds: collapsed ? ['top'] : [] })
      const root = dom.window.document.querySelector<HTMLElement>('[data-task-id="top"]')!
      const expander = root.querySelector('button[aria-controls]')!
      const targets = expander.getAttribute('aria-controls')!.split(' ').map(id => dom.window.document.getElementById(id))
      assert.ok(targets.length > 0 && targets.every(Boolean), 'all disclosure targets remain resolvable')
      for (const target of targets) {
        assert.equal(target!.hidden, collapsed)
        assert.equal(dom.window.getComputedStyle(target!).display, collapsed ? 'none' : 'grid')
      }
      const footer = dom.window.document.querySelector<HTMLElement>('.release-hierarchy-more')!
      assert.ok(footer, 'the bounded child group has paging controls')
      assert.equal(footer.hidden, collapsed)
      assert.equal(dom.window.getComputedStyle(footer).display, collapsed ? 'none' : 'list-item')
      assert.equal(dom.window.getComputedStyle(root).display, 'grid', 'collapse keeps the root visible')
      assert.equal(dom.window.getComputedStyle(dom.window.document.querySelector('[data-task-id="other"]')!).display, 'grid', 'other roots stay visible')
      assert.ok(root.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked, 'selection survives collapse and re-expansion')
    }
  } finally {
    dom.window.close()
  }
})

test('the expander\'s aria-controls names the actual descendant rows it collapses, and every id resolves in both states', () => {
  // QA finding on task cebe4437: aria-controls pointed at the child-count <span>, which is always
  // rendered regardless of collapse state, so assistive tech was told a disclosure relationship
  // that did not match what actually appeared or disappeared. Reviewer follow-up: the fix for that
  // must hold in BOTH the expanded and collapsed markup, not just expanded (a collapsed descendant
  // used to be unmounted entirely, leaving the same IDREF list pointing at nothing).
  for (const collapsedRootIds of [[], ['top']]) {
    const markup = list({ collapsedRootIds })
    const expander = markup.match(/<button type="button" class="release-hierarchy-expander"[^>]*>/)?.[0]
    assert.ok(expander, 'expander button must be present')
    const controls = expander.match(/aria-controls="([^"]*)"/)?.[1] || ''
    assert.match(controls, /release-child-child/)
    assert.match(controls, /release-child-mid/)
    assert.match(controls, /release-child-deep/)
    for (const id of controls.split(' ')) {
      assert.match(markup, new RegExp(`<li id="${id}"`), `aria-controls id "${id}" must name a real rendered row when collapsedRootIds=${JSON.stringify(collapsedRootIds)}`)
    }
    assert.doesNotMatch(markup, /release-children-top/, 'the old always-visible caption id must be gone')
  }
})

// Regressions from dogfooding the live 0.4.2 candidate (ac783869) for task cebe4437: a row's
// title had no click handler at all, so the hierarchy view could never open or update the task
// detail inspector, and the expand/collapse button's screen-reader-only label used a CSS class
// ("sr-only") that styles.css never defined, so "Collapse Epic: X" rendered as plain visible text.

test('a row title is a real button when onSelectTask is provided, and a plain span otherwise', () => {
  const withHandler = list({ onSelectTask: noop })
  assert.match(withHandler, /<button type="button" class="release-hierarchy-title"[^>]*>Core Engine<\/button>/)

  const withoutHandler = list()
  assert.match(withoutHandler, /<span class="release-hierarchy-title"[^>]*>Core Engine<\/span>/)
  assert.doesNotMatch(withoutHandler, /<button[^>]*release-hierarchy-title/)
})

test('the currently selected task is marked on its row so browse and detail context stay visually connected', () => {
  const markup = list({ onSelectTask: noop, selectedTaskId: 'child' })
  assert.match(markup, /class="release-hierarchy-row depth-1 release-hierarchy-row-selected"[^>]*data-task-id="child"/)
  assert.doesNotMatch(markup, /release-hierarchy-row-selected"[^>]*data-task-id="top"/)
})

test('the expand/collapse label uses the class styles.css actually defines, not the dead "sr-only"', () => {
  const styles = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  assert.match(styles, /\.visually-hidden\s*\{/, 'the class ReleaseHierarchyList relies on must exist')
  const markup = list()
  assert.doesNotMatch(markup, /class="sr-only"/, 'a class styles.css never defines renders as visible text, not hidden')
  assert.match(markup, /class="visually-hidden"/)
})

test('a descendant\'s "Inherited from <root>" caption is bounded, not left to grow with the root title', () => {
  // Real-browser dogfooding evidence (task cebe4437) found this caption pushes the whole page
  // wider than the viewport at 1024/768 CSS px whenever the root's title is long, because a
  // flex-shrink:0 item sizes to its own content regardless of flex-wrap. A JSDOM/static-markup
  // render cannot reproduce actual layout overflow, so this asserts the CSS contract that prevents
  // it: the caption must be allowed to shrink and must clip instead of growing unbounded.
  const styles = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  const rule = styles.match(/\.release-hierarchy-via,\s*\n\.release-hierarchy-membership\s*\{[^}]*\}/)
  assert.ok(rule, '.release-hierarchy-via/.release-hierarchy-membership rule must exist')
  assert.match(rule[0], /flex-shrink:\s*1/, 'the caption must be allowed to shrink instead of forcing the row (and page) wider')
  assert.match(rule[0], /max-width:/, 'the caption needs a bound so an arbitrarily long root title cannot grow it unbounded')
  assert.match(rule[0], /text-overflow:\s*ellipsis/, 'an overlong caption must clip, not silently overflow the page')
})

test('the release layout keeps a full-width tree and gives task labels dedicated grid rows', () => {
  const styles = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  const narrow = [...styles.matchAll(/@media \(max-width: 960px\) \{[\s\S]*?\n\}/g)].map((match) => match[0]).find((block) => block.includes('.release-planning')) || ''
  assert.match(narrow, /\.release-planning\s*\{\s*grid-template-columns:\s*1fr/, 'the rail moves above the list before 928px')
  // Task3ea: the desktop minimum keeps the same single content track.
  assert.match(styles, /@media \(min-width: 961px\) and \(max-width: 1040px\) \{\s*\.release-planning \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  // Task 45ced8e5: rows are a fixed grid at every width, so captions start under the title.
  assert.match(styles, /\.release-hierarchy-row \{\s*display: grid;\s*grid-template-columns: 20px 20px minmax\(0, 1fr\) auto;/, 'rows never compete in one flex line')
  assert.match(styles, /\.release-hierarchy-row > \.release-hierarchy-membership,\n\.release-hierarchy-row > \.release-hierarchy-children \{ grid-column: 3 \/ -1; \}/, 'membership gets a dedicated row under the title')
})

test('the tree uses one full-width track and legacy rail styles remain bounded', () => {
  const styles = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  assert.match(styles, /\.release-planning\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/)
  assert.match(styles, /\.release-rail\s*\{\s*min-width:\s*0;\s*max-width:\s*100%/, 'the rail must be constrained to its own grid column')
  assert.match(styles, /\.release-rail-entry\s*\{\s*display:\s*grid;\s*grid-template-columns:/, 'release choices use compact, wrap-safe rows')
  const nameRule = styles.match(/\.release-rail-entry \.release-rail-name\s*\{[^}]*\}/)
  assert.ok(nameRule, 'release names have a dedicated fit rule')
  assert.match(nameRule[0], /white-space:\s*normal/, 'legacy release names remain readable at enlarged text sizes')
  assert.match(nameRule[0], /overflow-wrap:\s*anywhere/, 'long names wrap within the available width')
  assert.doesNotMatch(nameRule[0], /text-overflow:\s*ellipsis/)
})
test('the move bar counts summaries and tasks separately and never counts the summary twice', () => {
  const markup = moveBar()
  assert.match(markup, /1 summary and 1 task selected/)
})

test('a released release is offered but locked rather than hidden', () => {
  const markup = moveBar()
  assert.match(markup, /<option value="r-old" disabled="">0\.3\.0 \(locked\)<\/option>/)
})

test('selecting work that is in flight warns without implying the work will stop', () => {
  const tasks = [task('top', { isSummaryTask: true }), task('child', { summaryTaskId: 'top', status: 'in_progress' })]
  const markup = moveBar({ tasks })
  assert.match(markup, /being worked on right now/)
  assert.match(markup, /does not stop the work or change any assignment/)
  assert.match(markup, /role="status"/)
})

test('a move out of a released release is refused before a request is spent', () => {
  const tasks = [task('solo', { releaseId: 'r-old' })]
  const markup = moveBar({ tasks, selectedRootIds: ['solo'], targetReleaseId: 'r1' })
  assert.match(markup, /A released release is locked/)
  assert.match(markup, /class="release-move-confirm" disabled=""/)
})

test('a stale concurrent move surfaces the conflict and a reload rather than failing silently', () => {
  const markup = moveBar({
    selectedRootIds: [],
    conflict: { message: 'This selection changed since you loaded it.', staleTaskIds: ['top'] },
    onReload: noop
  })
  assert.match(markup, /role="alert"/)
  assert.match(markup, /This selection changed since you loaded it\./)
  assert.match(markup, /Stale: top/)
  assert.match(markup, /Reload/)
})

test('nothing selected and no conflict renders no move bar at all', () => {
  assert.equal(moveBar({ selectedRootIds: [], conflict: null }), '')
})

// Regressions for the three blocking findings on 9a2b765 (c5b6e2c0, f6e8b59e, 8c8d20c4).

test('rail progress counts leaves whose membership is inherited from a summary', () => {
  // Finding c5b6e2c0: descendants carry no releaseId of their own, so counting by the stored column
  // dropped exactly the leaves the bar is meant to measure.
  const markup = rail({
    releases: [release('r1', { name: '0.4.0' })],
    tasks: [
      task('top', { title: 'Core Engine', isSummaryTask: true, releaseId: 'r1' }),
      task('c1', { summaryTaskId: 'top', status: 'done' }),
      task('c2', { summaryTaskId: 'top', status: 'ready' })
    ]
  })
  assert.match(markup, /aria-label="0\.4\.0 progress: 1 of 2 executable leaves recorded complete; 0 delivery-proven; 0 tested"/)
  assert.doesNotMatch(markup, /aria-label="0\.4\.0 progress: 0 of 0 executable leaves recorded complete; 0 delivery-proven; 0 tested"/)
})

test('rail backlog progress likewise follows inherited membership, not the raw column', () => {
  const markup = rail({
    releases: [release('r1', { name: '0.4.0' })],
    tasks: [
      task('top', { isSummaryTask: true, releaseId: 'r1' }),
      task('c1', { summaryTaskId: 'top', status: 'done' }),
      task('solo', { status: 'ready' })
    ]
  })
  // The child belongs to r1 through its root, so Backlog holds one leaf, not two.
  assert.match(markup, /aria-label="Backlog progress: 0 of 1 executable leaves recorded complete; 0 delivery-proven; 0 tested"/)
})

test('the rail states each release once and shows its done and tested rollup', () => {
  // Task d8c29be5: version and state appear once; an active release carries no duplicate Active tag.
  const markup = rail({
    releases: [release('r1', { name: '0.5.0', rank: 1, state: 'active' })],
    tasks: [task('a', { releaseId: 'r1', status: 'done' }), task('b', { releaseId: 'r1', status: 'tested' }), task('c', { releaseId: 'r1', status: 'ready' })]
  })
  assert.equal((markup.match(/>Active</g) || []).length, 1, 'the state is shown once')
  assert.match(markup, /1\/3 done · 1 tested/)
})

test('the release page owns the reorder and execution-mode controls, bound at the ends', () => {
  // Finding 8c8d20c4 moved: reordering lives on the release page, still keyboard buttons bound at the ends.
  const releases = [release('r1', { name: '0.4.0', rank: 1, state: 'planned' }), release('r2', { name: '0.5.0', rank: 2, state: 'planned' })]
  const page = (target: ReleaseSummary) => renderToStaticMarkup(React.createElement(ReleasePage, {
    release: target, releases, tasks: [task('a', { releaseId: target.id, status: 'tested' })],
    releasesHref: '/app?view=releases#tasks', onOpenReleases: noop, onReorder: noop, onUpdateExecutionMode: noop
  }))
  const first = page(releases[0])
  assert.match(first, /<nav class="tasks-tab-breadcrumb" aria-label="Breadcrumb">[\s\S]*href="\/app\?view=releases#tasks"[\s\S]*aria-current="page">0\.4\.0</)
  assert.match(first, /<button type="button" disabled="" aria-label="Move 0\.4\.0 earlier">/)
  assert.match(first, /aria-label="Move 0\.4\.0 later">Later/)
  assert.match(first, /<select/)
  assert.match(first, /0\/1 done · 1 tested · 0 delivery-proven · No target date/)
  assert.match(page(releases[1]), /<button type="button" disabled="" aria-label="Move 0\.5\.0 later">/)
  assert.deepEqual(reorderedIds(releases, 'r1', 1), ['r2', 'r1'])
})

test('a released release page shows no planning controls', () => {
  const released = release('r1', { name: '0.4.0', state: 'released' })
  const markup = renderToStaticMarkup(React.createElement(ReleasePage, {
    release: released, releases: [released], tasks: [], releasesHref: '#', onOpenReleases: noop, onReorder: noop, onUpdateExecutionMode: noop
  }))
  assert.doesNotMatch(markup, /<select|Move 0\.4\.0/)
})

test('the selected rail entry is marked with is-selected, and only the selected one', () => {
  // Operator finding c7b05593: aria-selected/is-selected were already set correctly, but nothing
  // rendered differently, so there was no persistent visual indication of which release was active.
  const markup = rail({ releases: [release('r1', { name: '0.4.0' })], filter: { kind: 'backlog' } })
  assert.match(markup, /aria-selected="true"[^>]*class="release-rail-entry is-selected"[^>]*>[\s\S]*?Backlog/)
  assert.match(markup, /aria-selected="false"[^>]*class="release-rail-entry "[^>]*>[\s\S]*?All/)
})

test('.release-rail-entry.is-selected and the mode switch\'s pressed state render a real, distinct treatment', () => {
  // A CSS-only regression (no live layout in JSDOM/static markup): assert the rule exists, covers
  // both selectors, and is actually distinguishable from every button's own unselected default
  // (border: 1px solid color-mix(in oklch, var(--accent) 40%, transparent)), not just present.
  const styles = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  const rule = styles.match(/\.release-mode-switch button\[aria-pressed="true"\],\s*\n\.release-rail-entry\.is-selected\s*\{[^}]*\}/)
  assert.ok(rule, 'a combined selected-state rule for both the mode switch and the rail entry must exist')
  assert.match(rule[0], /border-left:\s*2px solid var\(--accent\)/, 'selected state needs a solid accent marker distinct from unselected rows')
  assert.match(rule[0], /font-weight:/, 'selection needs a non-color cue too, not only a color/border change')
})

test('long task-detail breadcrumb labels wrap within the available width and retain the full current title', () => {
  const styles = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
  const tasksTab = readFileSync(new URL('../web/src/TasksTab.tsx', import.meta.url), 'utf8')

  assert.match(styles, /\.tasks-tab-breadcrumb\s*\{[^}]*flex:\s*1 1 auto/s)
  assert.match(styles, /\.tasks-tab-breadcrumb\s*\{[^}]*min-width:\s*0/s)
  assert.match(styles, /\.tasks-tab-breadcrumb-list\s*\{[^}]*min-width:\s*0/s)
  assert.match(styles, /\.tasks-tab-breadcrumb-list\s*\{[^}]*max-width:\s*100%/s)
  assert.match(styles, /\.tasks-tab-breadcrumb-list li\s*\{[^}]*min-width:\s*0/s)
  assert.match(styles, /\.tasks-tab-breadcrumb-link\s*\{[^}]*overflow-wrap:\s*anywhere/s)
  assert.match(styles, /\.tasks-tab-breadcrumb-current\s*\{[^}]*overflow-wrap:\s*anywhere/s)
  assert.match(styles, /\.tasks-tab-breadcrumb-current\s*\{[^}]*white-space:\s*normal/s)
  assert.doesNotMatch(styles.match(/\.tasks-tab-breadcrumb-current\s*\{[^}]*\}/s)?.[0] || '', /text-overflow:\s*ellipsis/)
  assert.match(tasksTab, /<span className="tasks-tab-breadcrumb-current" aria-current="page">\{selectedTask\.title\}<\/span>/)
})

test('release origin is concise under a visible root, but differing stored membership and orphan context remain inspectable', () => {
  const markup = list({
    tasks: [task('root', { title: 'Summary', releaseId: 'r1' }),
      task('inherited', { summaryTaskId: 'root' }),
      task('different', { summaryTaskId: 'root', releaseId: 'r2' }),
      task('orphan', { title: 'Filtered child', summaryTaskId: 'outside', releaseId: 'r2' })],
    releases: [release('r1', { name: 'Release one' }), release('r2', { name: 'Release two' })]
  })
  assert.doesNotMatch(markup, />Release inherited from/)
  assert.match(markup, /Release one · descendants inherit/)
  assert.match(markup, /title="inherited — Release membership is inherited from the summary task Summary"/)
  assert.match(markup, /Stored: Release two · uses Release one/)
  assert.match(markup, /Release two · parent outside/)
  assert.match(markup, /Parent task outside is outside this view/)
})
