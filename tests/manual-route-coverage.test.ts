import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { JSDOM } from 'jsdom'
import { renderToStaticMarkup } from 'react-dom/server'
import { resolveShippedDoc, SHIPPED_DOC_ROUTES } from '../src/web/docs-route.js'
import { PRIMARY_SECTIONS, WORKSPACE_VIEWS } from '../web/src/shared/navigation.js'
import type { TabId } from '../web/src/types.js'
import { ROUTE_HELP_ANCHORS, WORKSPACE_VIEW_HELP_ANCHORS, helpAnchorForRoute, helpUrlForRoute } from '../web/src/shared/helpAnchors.js'
import { PageHelpLink } from '../web/src/shared/PageHelpLink.js'
import { renderUserManual } from '../scripts/build-user-manual.mjs'
import { TASK_STATUSES, TASK_STATUS_TRANSITIONS } from '../src/tasks/status.js'

;(globalThis as typeof globalThis & { React: typeof React }).React = React

const rootDir = join(import.meta.dirname, '..')

test('docs/user/USER_MANUAL.html exists and is allowlisted', () => {
  const manualPath = join(rootDir, 'docs', 'user', 'USER_MANUAL.html')
  assert.ok(existsSync(manualPath), 'USER_MANUAL.html exists in docs/user')

  const resolved = resolveShippedDoc(rootDir, '/docs/user/USER_MANUAL.html')
  assert.ok(resolved, '/docs/user/USER_MANUAL.html resolves via resolveShippedDoc')
  assert.equal(resolved?.contentType, 'text/html; charset=utf-8')
})

test('every navigation primary section and tab maps to an existing HTML anchor in USER_MANUAL.html', () => {
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')

  for (const section of PRIMARY_SECTIONS) {
    for (const entry of section.tabs) {
      const anchor = helpAnchorForRoute(entry.tab, entry.route)
      assert.ok(anchor, `anchor defined for ${section.id} -> tab:${entry.tab} route:${entry.route}`)
      assert.ok(
        manualHtml.includes(`id="${anchor}"`),
        `USER_MANUAL.html contains id="${anchor}" for section ${section.id} / tab ${entry.tab}`
      )
    }
  }
})

test('every workspace view maps to an existing HTML anchor in USER_MANUAL.html', () => {
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')

  for (const entry of WORKSPACE_VIEWS) {
    const anchor = WORKSPACE_VIEW_HELP_ANCHORS[entry.view]
    assert.ok(anchor, `anchor defined for workspace view ${entry.view}`)
    assert.ok(
      manualHtml.includes(`id="${anchor}"`),
      `USER_MANUAL.html contains id="${anchor}" for workspace view ${entry.view}`
    )
  }
})

test('PageHelpLink renders accessible new-tab link without losing application context and satisfies WCAG 2.5.3', () => {
  const html = renderToStaticMarkup(
    React.createElement(PageHelpLink, { tab: 'tasks', label: 'Tasks manual' })
  )

  assert.match(html, /href="\/docs\/user\/USER_MANUAL\.html#work-tasks"/)
  assert.match(html, /target="_blank"/)
  assert.match(html, /rel="noopener noreferrer"/)
  assert.match(html, /aria-label="Tasks manual \(opens in new tab\)"/)
})

test('every route variant in the UI audit matrix resolves to an existing anchor in USER_MANUAL.html', () => {
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')

  const auditRoutes: Array<{ tab: TabId; route?: string; workspaceView?: any; expectedAnchor?: string }> = [
    // Cockpit
    { tab: 'home', route: '', expectedAnchor: 'cockpit-home' },
    { tab: 'cockpit', route: '', expectedAnchor: 'cockpit-home' },
    { tab: 'home', route: 'needs-you', expectedAnchor: 'cockpit-needs-you' },
    { tab: 'home', route: 'lead-queue', expectedAnchor: 'cockpit-lead-queue' },
    { tab: 'home', route: 'feed', expectedAnchor: 'cockpit-feed' },
    { tab: 'home', route: 'activity', expectedAnchor: 'cockpit-activity' },
    { tab: 'home', route: 'conversation', expectedAnchor: 'cockpit-conversation' },
    { tab: 'home', route: 'progress', expectedAnchor: 'cockpit-progress' },
    // Workspaces
    { tab: 'workspaces', route: '', expectedAnchor: 'work-workspaces' },
    { tab: 'workspaces', route: 'codorq-runtime', expectedAnchor: 'cockpit-home' },
    { tab: 'workspaces', route: 'codorq-runtime/metrics', expectedAnchor: 'workspace-metrics' },
    { tab: 'workspaces', route: 'codorq-runtime/board', expectedAnchor: 'workspace-board' },
    { tab: 'workspaces', route: 'codorq-runtime/roster', expectedAnchor: 'workspace-roster' },
    { tab: 'workspaces', route: 'codorq-runtime/memory', expectedAnchor: 'workspace-memory' },
    { tab: 'workspaces', route: 'codorq-runtime/conversation', expectedAnchor: 'workspace-conversation' },
    { tab: 'workspaces', route: 'codorq-runtime/control', expectedAnchor: 'workspace-control' },
    // Tasks
    { tab: 'tasks', route: '', expectedAnchor: 'work-tasks' },
    { tab: 'tasks', route: '8ba576bc-c0a1-41f7-866e-a5026058e8af', expectedAnchor: 'task-detail' },
    // Other tabs
    { tab: 'review', route: '', expectedAnchor: 'work-review' },
    { tab: 'plans', route: '', expectedAnchor: 'work-plans' },
    { tab: 'memory', route: '', expectedAnchor: 'work-memory' },
    { tab: 'agents', route: '', expectedAnchor: 'agents-roster' },
    { tab: 'agents', route: 'conversation/codex-codorq-runtime-381', expectedAnchor: 'agents-conversation' },
    { tab: 'messages', route: '', expectedAnchor: 'agents-messages' },
    { tab: 'live', route: '', expectedAnchor: 'activity-timeline' },
    { tab: 'logs', route: '', expectedAnchor: 'activity-logs' },
    { tab: 'admin', route: '', expectedAnchor: 'admin-overview' },
    { tab: 'admin', route: 'groups', expectedAnchor: 'admin-groups' },
    { tab: 'admin', route: 'namespaces', expectedAnchor: 'admin-namespaces' },
    { tab: 'admin', route: 'execution-environment', expectedAnchor: 'admin-execution-environment' },
    { tab: 'help', route: '', expectedAnchor: 'help' }
  ]

  for (const item of auditRoutes) {
    const anchor = helpAnchorForRoute(item.tab, item.route, item.workspaceView)
    if (item.expectedAnchor) {
      assert.equal(anchor, item.expectedAnchor, `anchor for tab:${item.tab} route:${item.route}`)
    }
    assert.ok(
      manualHtml.includes(`id="${anchor}"`),
      `USER_MANUAL.html contains id="${anchor}" for tab:${item.tab} route:${item.route}`
    )
  }
})

test('USER_MANUAL.html content is strictly non-empty and contains key Cockpit definitions', () => {
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')
  assert.ok(manualHtml.length > 50000, 'manual HTML has substantial content (>50KB)')

  // Content accuracy check: Needs you and Executing now definitions
  assert.ok(manualHtml.includes('Operator decisions and clarifications only'), 'contains exact Needs you definition')
  assert.ok(manualHtml.includes('Claims with task-linked evidence inside the workspace evidence window'), 'contains exact Executing now definition')
})

test('USER_MANUAL.html is exactly what the generator renders from USER_MANUAL.md', () => {
  const md = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.md'), 'utf8')
  const committed = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')
  assert.equal(renderUserManual(md), committed, 'run npm run build:manual after editing USER_MANUAL.md')
})

test('the manual uses the saved Cockpit theme and leaves system-theme selection to CSS otherwise', () => {
  const html = renderUserManual('## Work tasks')
  const cases = [
    { saved: 'light', expected: 'light' },
    { saved: 'dark', expected: 'dark' },
    { saved: 'dark-blue', expected: 'dark-blue' },
    { saved: 'unknown', expected: null },
    { saved: null, expected: null }
  ]

  for (const { saved, expected } of cases) {
    const dom = new JSDOM(html, {
      url: 'http://localhost/docs/user/USER_MANUAL.html#work-tasks',
      runScripts: 'dangerously',
      beforeParse(window) {
        if (saved) window.localStorage.setItem('codorq-theme', saved)
      }
    })
    try {
      assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), expected)
      assert.equal(dom.window.location.hash, '#work-tasks')
      assert.ok(dom.window.document.getElementById('work-tasks'))
      assert.equal(dom.window.localStorage.getItem('codorq-theme'), saved)
    } finally {
      dom.window.close()
    }
  }

  const standalone = new JSDOM(html, { runScripts: 'dangerously' })
  try {
    assert.equal(standalone.window.document.documentElement.hasAttribute('data-theme'), false)
  } finally {
    standalone.window.close()
  }
})

test('hard-wrapped paragraphs and list items render as one element, and nested blocks stay inside their item', () => {
  const html = renderUserManual([
    'First line of a paragraph',
    'continues here.',
    '',
    '1. An item whose text',
    '   wraps onto a second line.',
    '2. An item with nested content:',
    '   - nested one',
    '     wrapped',
    '   - nested two',
    '',
    '   ```json',
    '   { "a": 1 }',
    '   ```',
    '3. Text with <angle> brackets and a [guide](BACKUP_AND_RESTORE.md) and the [manual](USER_MANUAL.md#help).'
  ].join('\n'))
  assert.match(html, /<p>First line of a paragraph continues here\.<\/p>/)
  assert.match(html, /<li>An item whose text wraps onto a second line\.<\/li>/)
  assert.match(html, /<li><p>An item with nested content:<\/p>\n<ul>\n  <li>nested one wrapped<\/li>\n  <li>nested two<\/li>\n<\/ul>\n<pre>.*<code>\{ &quot;a&quot;: 1 \}<\/code><\/pre><\/li>/)
  assert.match(html, /Text with &lt;angle&gt; brackets/)
  assert.match(html, /<a href="BACKUP_AND_RESTORE\.md">guide<\/a>/, 'documents served only as Markdown keep their .md link')
  assert.match(html, /<a href="USER_MANUAL\.html#help">manual<\/a>/)
})

test('every link in USER_MANUAL.html reaches a shipped document and an existing anchor', () => {
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')
  const ids = new Set([...manualHtml.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]))
  const failures: string[] = []
  for (const [, href] of manualHtml.matchAll(/<a [^>]*href="([^"]+)"/g)) {
    if (/^https?:/.test(href)) continue
    const [path, anchor] = href.split('#')
    if (!path) {
      if (!ids.has(anchor)) failures.push(`${href}: no such anchor`)
      continue
    }
    if (!resolveShippedDoc(rootDir, `/docs/user/${path}`)) failures.push(`${href}: not a shipped document`)
    else if (anchor && path === 'USER_MANUAL.html' && !ids.has(anchor)) failures.push(`${href}: no such anchor`)
  }
  assert.deepEqual(failures, [])
})

test('contextual Help links outside the route map open the rendered manual at an existing section', async () => {
  const { readdirSync, statSync } = await import('node:fs')
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')
  const ids = new Set([...manualHtml.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]))
  const expected: Array<[string, string]> = [
    ['web/src/WorkspacesTab.tsx', 'terminal-session'],
    ['web/src/tasks/TaskWorkflowGate.tsx', 'summary-task-workflow-gate'],
    ['web/src/cockpit/RuntimeHealthStatus.tsx', 'cockpit-runtime-health'],
    ['web/src/HelpTab.tsx', 'troubleshooting'],
    ['web/src/shared/OperatorHoldControls.tsx', 'operator-holds']
  ]
  for (const [file, anchor] of expected) {
    assert.ok(readFileSync(join(rootDir, file), 'utf8').includes(`/docs/user/USER_MANUAL.html#${anchor}`), `${file} links USER_MANUAL.html#${anchor}`)
    assert.ok(ids.has(anchor), `USER_MANUAL.html has id="${anchor}"`)
  }
  assert.doesNotMatch(manualHtml, /&lt;a id=/, 'raw anchor markup must not render as visible text')
  const sources: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.tsx?$/.test(name)) sources.push(path)
    }
  }
  walk(join(rootDir, 'web', 'src'))
  const stale = sources.filter((path) => /href=["'{`]*\/manual#|['"`]\/manual#/.test(readFileSync(path, 'utf8')))
  assert.deepEqual(stale, [], 'there is no /manual route; link /docs/user/USER_MANUAL.html#<anchor>')
  const deepMarkdown = sources.filter((path) => /\/docs\/user\/USER_MANUAL\.md#/.test(readFileSync(path, 'utf8')))
  assert.deepEqual(deepMarkdown, [], 'Markdown is served as plain text, so a fragment cannot scroll there')
})

test('task detail and Releases mode open their own manual sections', () => {
  assert.equal(helpAnchorForRoute('tasks', 'tasks/8ba576bc-c0a1-41f7-866e-a5026058e8af'), 'task-detail')
  assert.equal(helpAnchorForRoute('tasks', '', undefined, '?release=backlog'), 'tasks-releases')
  assert.equal(helpAnchorForRoute('tasks', '', undefined, '?workspaceId=ws'), 'work-tasks')
  assert.equal(helpUrlForRoute('tasks', 'tasks/x', undefined, '?release=r1'), '/docs/user/USER_MANUAL.html#task-detail')
})

test('the manual lists every task status and exactly the transitions the runtime allows', () => {
  const md = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.md'), 'utf8')
  const lifecycle = md.slice(md.indexOf('## Task Lifecycle'), md.indexOf('### What Each Status Means'))
  assert.deepEqual([...lifecycle.matchAll(/^- `([a-z_]+)`$/gm)].map((match) => match[1]), [...TASK_STATUSES])
  const transitions = md.slice(md.indexOf('Valid transitions:'), md.indexOf('`done` and `cancelled` are terminal states.'))
  const documented = Object.fromEntries([...transitions.matchAll(/^- `([a-z_]+) -> ([a-z_ |]+)`$/gm)]
    .map((match) => [match[1], match[2].split('|').map((status) => status.trim())]))
  const allowed = Object.fromEntries(Object.entries(TASK_STATUS_TRANSITIONS).filter(([, next]) => next.length > 0))
  assert.deepEqual(documented, allowed)
  for (const status of TASK_STATUSES) assert.match(md, new RegExp(`^\`${status}\`$`, 'm'), `${status} has a definition`)
})

test('wide tables scroll inside their own region and long inline code wraps, so the page never scrolls sideways', () => {
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')
  const tables = manualHtml.match(/<table>/g) ?? []
  const wrapped = manualHtml.match(/<div class="table-wrap" role="region" tabindex="0" aria-label="Table: [^"]+">\n<table>/g) ?? []
  assert.ok(tables.length > 0)
  assert.equal(wrapped.length, tables.length, 'every table sits in a focusable, labelled scroll region')
  assert.match(manualHtml, /\.table-wrap \{ max-width: 100%; overflow-x: auto;/)
  assert.match(manualHtml, /\n\s+code \{[^}]*overflow-wrap: anywhere;/)
  assert.doesNotMatch(manualHtml, /td code \{ white-space: nowrap; \}/)
})

test('shipped manual IDs uniquely identify every section and the Control help destination', () => {
  const manualHtml = readFileSync(join(rootDir, 'docs', 'user', 'USER_MANUAL.html'), 'utf8')
  const dom = new JSDOM(manualHtml)
  try {
    const document = dom.window.document
    const counts = new Map<string, number>()
    for (const element of document.querySelectorAll('[id]')) counts.set(element.id, (counts.get(element.id) ?? 0) + 1)
    assert.deepEqual([...counts].filter(([, count]) => count > 1), [], 'duplicate IDs make manual fragments ambiguous')
    const controlUrl = helpUrlForRoute('workspaces', 'owned/control')
    assert.equal(controlUrl, '/docs/user/USER_MANUAL.html#workspace-control')
    const control = document.getElementById(controlUrl.split('#')[1])
    assert.equal(control?.tagName, 'H4', 'Control remains in the workspace subpage hierarchy')
    assert.equal(control?.textContent, 'Workspace Control')
    assert.match(control?.nextElementSibling?.textContent || '', /management controls.*Observability.*Control has no history feed or message composer/)
    assert.match(control?.nextElementSibling?.nextElementSibling?.textContent || '', /one left-aligned content column.*Enable lead recovery.*Save Wake Settings/)
    for (const link of document.querySelectorAll<HTMLAnchorElement>('#manual-toc a[href^="#"]')) {
      assert.equal(counts.get(link.hash.slice(1)), 1, `TOC ${link.hash} resolves to exactly one section`)
    }
  } finally {
    dom.window.close()
  }
})
