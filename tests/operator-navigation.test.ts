import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { activeNavTrailItems, navigationGroups, resolveHashLocation, PRIMARY_SECTIONS } from '../web/src/shared/navigation.js'
import type { TabId } from '../web/src/types.js'

function src(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

// The tabs App.tsx has a render branch for. Derived from the rendered panel, not from the redirect
// map, so a target that is never rendered is caught.
const RENDERABLE_TABS: TabId[] = [
  'home', 'cockpit', 'workspaces', 'tasks', 'review', 'plans', 'executions',
  'memory', 'agents', 'messages', 'channels', 'events', 'live', 'logs', 'admin'
]

test('primary sections are renamed to operator language and properly grouped', () => {
  // Asserted against the real navigation model, so a rename or a moved page fails here rather
  // than only when someone happens to re-read App.tsx.
  assert.deepEqual(
    PRIMARY_SECTIONS.map((section) => [section.id, section.label]),
    [
      ['cockpit', 'Cockpit'],
      ['work', 'Work'],
      ['agents', 'Agents'],
      ['activity', 'Observability'],
      ['admin', 'Settings'],
      ['help', 'Help'],
      ['knowledge', 'Knowledge']
    ]
  )

  const viewsOf = (id: string) => PRIMARY_SECTIONS.find((section) => section.id === id)!.tabs

  // Plans moved out of the old Observability section into Work; Messages sits beside the roster.
  assert.ok(viewsOf('work').some((entry) => entry.tab === 'plans' && entry.label === 'Plans'))
  assert.ok(viewsOf('agents').some((entry) => entry.tab === 'messages' && entry.label === 'Messages'))
  assert.deepEqual(viewsOf('admin'), [{ tab: 'admin', label: 'Settings' }])

  // Activity keeps only the two observation surfaces.
  assert.deepEqual(viewsOf('activity'), [
    { tab: 'events', label: 'Events' },
    { tab: 'live', label: 'Timeline' },
    { tab: 'logs', label: 'Logs' }
  ])

  // Nothing anywhere still carries a retired section label.
  const allLabels = PRIMARY_SECTIONS.flatMap((section) => [section.label, ...section.tabs.map((entry) => entry.label)])
  for (const retired of ['Executions', 'Channels']) {
    assert.ok(!allLabels.includes(retired), `retired label still in the navigation model: ${retired}`)
  }
})

test('navigation keeps number keyboard shortcuts mapping to primary section default tabs', () => {
  const app = src('web/src/App.tsx')

  // PRIMARY_SECTIONS order: cockpit (home), work (workspaces), agents (agents), activity (live), admin (admin), help (help)
  assert.match(app, /PRIMARY_SECTIONS\.forEach\(\(section, index\) => \{\s*map\[String\(index \+ 1\)\] = \(\) => navigate\(section\.defaultTab\)/)
  // The wiring above is a source shape because the handler map is internal; pin the count it
  // depends on behaviourally: Help (task eff64805) added key 6 and kept 1-5 where they were.
  assert.deepEqual(PRIMARY_SECTIONS.map((section) => section.defaultTab), ['home', 'workspaces', 'agents', 'live', 'admin', 'help', 'memory'])
})

// Behavioural, not source-shaped: these drive the real resolver over real hashes, so they fail if
// the routing breaks and survive a refactor that keeps the behaviour. Source-pattern assertions
// cannot observe this -- the same reasoning as tests/tasks-tab-detail-navigation.test.ts.
test('legacy and invalid URLs resolve to the canonical operator paths', () => {
  const cases: Array<{ hash: string; tab: string; route: string; canonicalHash: string; needsRewrite: boolean }> = [
    // Metrics stays in Cockpit; legacy task flow belongs to Tasks Board with explicit scope.
    { hash: '#workspaces/workspace-a/metrics', tab: 'home', route: 'metrics', canonicalHash: 'home/metrics', needsRewrite: true },
    { hash: '#workspaces/workspace-a/board', tab: 'tasks', route: 'board', canonicalHash: 'workspaces/workspace-a/board', needsRewrite: false },
    // Legacy section names redirect, keeping whatever sub-route followed them.
    { hash: '#observability', tab: 'live', route: '', canonicalHash: 'live', needsRewrite: true },
    { hash: '#executions', tab: 'plans', route: '', canonicalHash: 'plans', needsRewrite: true },
    { hash: '#executions/abc', tab: 'plans', route: 'abc', canonicalHash: 'plans/abc', needsRewrite: true },
    { hash: '#channels', tab: 'messages', route: '', canonicalHash: 'messages', needsRewrite: true },
    { hash: '#channels/x/y', tab: 'messages', route: 'x/y', canonicalHash: 'messages/x/y', needsRewrite: true },
    { hash: '#cockpit', tab: 'home', route: '', canonicalHash: 'home', needsRewrite: true },
    // The section id itself is not the tab id: Activity opens on Timeline.
    { hash: '#activity', tab: 'live', route: '', canonicalHash: 'live', needsRewrite: true },
    { hash: '#home/activity', tab: 'events', route: '', canonicalHash: 'events', needsRewrite: true },
    { hash: '#cockpit/activity', tab: 'events', route: '', canonicalHash: 'events', needsRewrite: true },
    { hash: '#events', tab: 'events', route: '', canonicalHash: 'events', needsRewrite: false },
    // Canonical hashes are left exactly as they are.
    { hash: '#live', tab: 'live', route: '', canonicalHash: 'live', needsRewrite: false },
    { hash: '#plans', tab: 'plans', route: '', canonicalHash: 'plans', needsRewrite: false },
    { hash: '#admin/execution-environment', tab: 'admin', route: 'system/execution-environment', canonicalHash: 'admin/system/execution-environment', needsRewrite: true },
    { hash: '#messages', tab: 'messages', route: '', canonicalHash: 'messages', needsRewrite: false },
    { hash: '#tasks/11111111-1111-1111-1111-111111111111', tab: 'tasks', route: '11111111-1111-1111-1111-111111111111', canonicalHash: 'tasks/11111111-1111-1111-1111-111111111111', needsRewrite: false },
    // A stale bookmark renders Home and is rewritten rather than leaving the URL disagreeing.
    { hash: '#bogus', tab: 'home', route: '', canonicalHash: 'home', needsRewrite: true },
    { hash: '#bogus/deep/route', tab: 'home', route: '', canonicalHash: 'home', needsRewrite: true },
    { hash: '', tab: 'home', route: '', canonicalHash: 'home', needsRewrite: true }
  ]

  for (const expected of cases) {
    const resolved = resolveHashLocation(expected.hash)
    if (expected.hash.startsWith('#workspaces/')) assert.equal(resolved.workspaceId, 'workspace-a')
    assert.equal(resolved.tab, expected.tab, `${expected.hash} tab`)
    assert.equal(resolved.route, expected.route, `${expected.hash} route`)
    assert.equal(resolved.canonicalHash, expected.canonicalHash, `${expected.hash} canonicalHash`)
    assert.equal(resolved.needsRewrite, expected.needsRewrite, `${expected.hash} needsRewrite`)
  }

  // Non-vacuous: the table must exercise both sides of every branch it claims to cover.
  assert.ok(cases.some((entry) => entry.needsRewrite), 'expected rewritten cases')
  assert.ok(cases.some((entry) => !entry.needsRewrite), 'expected untouched cases')
  assert.ok(cases.some((entry) => entry.route !== ''), 'expected sub-route preservation to be covered')
})

test('Admin navigation exposes execution environment as a scoped subpage', () => {
  const groups = navigationGroups('admin', 'execution-environment', '')
  const admin = groups.find((group) => group.id === 'admin')
  assert.equal(admin?.label, undefined)
  assert.deepEqual(admin?.items.map(({ label, hash, active }) => ({ label, hash, active })), [{ label: 'Settings', hash: 'admin', active: true }])
  assert.deepEqual(activeNavTrailItems(groups), [{ label: 'Settings', hash: 'admin' }, { label: 'System', hash: 'admin/system/runtime' }, { label: 'Environment' }])

  const plans = resolveHashLocation('#plans')
  const legacyExecutions = resolveHashLocation('#executions')
  assert.equal(plans.tab, 'plans')
  assert.equal(legacyExecutions.tab, 'plans')
  assert.equal(legacyExecutions.canonicalHash, 'plans')
})

test('every legacy hash resolves to a tab the navigation actually renders', () => {
  // Guards the class of bug where a redirect target is renamed but the map is not: each target
  // must be a real, reachable tab rather than merely a string in the map.
  for (const legacy of ['#observability', '#activity', '#executions', '#channels', '#cockpit']) {
    const { tab } = resolveHashLocation(legacy)
    assert.ok(RENDERABLE_TABS.includes(tab), `${legacy} resolves to unrenderable tab ${tab}`)
  }
})

test('terminology inventory confirms retired implementation jargon is removed from web UI', () => {
  const app = src('web/src/App.tsx')
  const channels = src('web/src/ChannelsTab.tsx')
  const taskToolbar = src('web/src/tasks/TaskTriageToolbar.tsx')
  const inbox = src('web/src/cockpit/OperatorActionInbox.tsx')
  const memory = src('web/src/MemoryTab.tsx')
  const admin = src('web/src/AdminTab.tsx')

  // Namespace scope -> Group -> Namespace (task e84fe2c6: "Group" now names managed workspace groups)
  assert.doesNotMatch(app, /<label htmlFor="namespace">Namespace scope<\/label>/)
  assert.match(app, /<label htmlFor="namespace">Namespace<\/label>/)
  assert.doesNotMatch(app, /'Launch-scoped workspace group'/)

  // Channels empty state doesn't leak code syntax
  assert.doesNotMatch(channels, /audience=\[\{type:\s*'human'\}\]/)
  assert.match(channels, /No messages yet\. Messages addressed to the operator or workspace team will appear here\./)

  // Meta hidden -> Supporting tasks hidden
  assert.doesNotMatch(taskToolbar, /'Meta hidden'/)
  assert.match(taskToolbar, /'Supporting tasks hidden'/)

  // lead/runtime queue -> team queue in action inbox
  assert.doesNotMatch(inbox, /lead\/runtime/)
  assert.match(inbox, /\{totalLeadRuntime\} team/)

  // Recent lessons (Sample) -> Recent lessons
  assert.doesNotMatch(memory, /Recent lessons \(Sample\)/)
  assert.match(memory, /<h3>Recent lessons<\/h3>/)

  // AdminTab: Namespace scopes -> Namespaces (managed workspace groups have their own Admin › Groups page)
  assert.doesNotMatch(admin, /<h3>Namespace scopes<\/h3>/)
  assert.match(admin, /<h3>Namespaces<\/h3>/)
})

// The web-UI inventory above cannot see the docs, which is how the shipped Quick Start kept
// routing operators through a section that no longer exists. These files are what a new operator
// reads, so they are held to the same vocabulary as the UI.
test('operator-facing docs do not route through retired navigation labels', () => {
  const OPERATOR_DOCS = [
    'README.md',
    'docs/user/QUICK_START.md',
    'docs/user/QUICK_START.html',
    'docs/user/GETTING_STARTED.md',
    'docs/user/CONFIGURATION.md',
    // Finding 803d7ba9: the first pass covered README and the getting-started pages but not the
    // manual, which still walked operators through Executions and presented Channels as a
    // primary section. The inventory is only as good as the list of files it reads.
    'docs/user/USER_MANUAL.md'
  ]
  // UI_GLOSSARY.md is deliberately excluded: it is the migration note, and naming the old labels
  // is its job. Files under docs/plans, docs/reviews and docs/presentation are historical records.
  const RETIRED = [
    { pattern: /Executions\s*→/, label: 'Executions as a navigation step (now Plans)' },
    { pattern: /^###\s+Channels\s*$/m, label: 'Channels as a primary section heading (now Messages)' },
    { pattern: /Namespace scope/, label: 'Namespace scope (now Group)' },
    { pattern: /Namespace scopes/, label: 'Namespace scopes panel (now Workspace groups)' },
    { pattern: /Launch-scoped workspace group/, label: 'Launch-scoped workspace group helper text' }
  ]

  const offences: string[] = []
  for (const doc of OPERATOR_DOCS) {
    const body = src(doc)
    for (const retired of RETIRED) {
      if (retired.pattern.test(body)) offences.push(`${doc}: ${retired.label}`)
    }
  }
  assert.deepEqual(offences, [], `retired navigation labels still shipped to operators:\n${offences.join('\n')}`)

  // Non-vacuous: the checks must actually be able to fire, and the files must be the real ones.
  assert.ok(src('docs/user/QUICK_START.md').length > 1000, 'QUICK_START.md should be a real document')
  assert.ok(RETIRED.some((retired) => retired.pattern.test(src('docs/user/UI_GLOSSARY.md'))),
    'the glossary should still mention the retired labels, proving these patterns match when present')
})

test('canonical UI glossary is published in docs/user', () => {
  const glossary = src('docs/user/UI_GLOSSARY.md')

  assert.match(glossary, /# Codorq Operator UI Glossary/)
  assert.match(glossary, /## 1\. Primary Sections/)
  assert.match(glossary, /\*\*Observability\*\*/)
  assert.match(glossary, /\*\*Plans\*\*/)
  assert.match(glossary, /\*\*Messages\*\*/)
  assert.match(glossary, /## 4\. URL Compatibility & Redirect Map/)
})
