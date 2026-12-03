import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isOperatorActionRoute } from '../src/shared-operator-action-routes.js'
import { resolveDestinationLocation, resolveHashLocation, PRIMARY_SECTIONS, navigationGroups, workspaceViewFromRoute } from '../web/src/shared/navigation.js'
import { ADMIN_SECTIONS, adminSectionFromRoute, adminSectionHash } from '../web/src/admin/adminSections.js'
import { COCKPIT_PAGES } from '../web/src/shared/destinationRegistry.js'
const COCKPIT_VIEWS = Object.fromEntries(COCKPIT_PAGES.filter(page => page.route).map(page => [page.route, page.label]))

test('supported feed destinations agree with actual app routes and destination sections', () => {
  const roots = [...new Set(PRIMARY_SECTIONS.flatMap(section => section.tabs.map(item => item.tab)))]
  const workspaceRoutes = navigationGroups('workspaces', 'ws-a/memory', 'ws-a')
    .find(group => group.id === 'workspace')!.items.map(item => item.hash)
  assert.deepEqual(workspaceRoutes, ['memory', 'conversation', 'control'].map(view => `workspaces/ws-a/${view}`),
    'advertised workspace destinations have an explicit bounded contract')
  for (const scope of ['', 'ws-a']) {
    const roster = navigationGroups('agents', '', scope).flatMap(group => group.items).filter(item => item.label === 'Roster')
    assert.deepEqual(roster.map(item => item.hash), ['agents'], 'advertise a single canonical Roster in every scope')
  }
  const routes = [
    ...roots, ...ADMIN_SECTIONS.map(section => adminSectionHash(section.id)), 'admin/workspaces/groups',
    ...Object.keys(COCKPIT_VIEWS).map(view => `home/${view}`),
    ...workspaceRoutes,
    'tasks/task-a', 'agents/conversation/codex-agent-a'
  ]
  for (const route of routes) {
    assert.equal(isOperatorActionRoute(route), true, route)
    const location = resolveHashLocation(route)
    assert.equal(location.needsRewrite, false, route)
    assert.equal(location.canonicalHash, route, route)
    assert.equal(location.tab, route === 'home/board' ? 'tasks' : route.split('/')[0], route)
    if (location.tab === 'admin' && location.route !== 'groups') {
      assert.equal(adminSectionHash(adminSectionFromRoute(location.route)), route, route)
    }
    if (location.tab === 'home' && location.route) assert.ok(location.route in COCKPIT_VIEWS, route)
    if (location.tab === 'workspaces' && location.route) assert.equal(workspaceViewFromRoute(location.route), route.split('/')[2], route)
  }

  const legacyRoster = 'workspaces/ws-a/roster'
  assert.equal(isOperatorActionRoute(legacyRoster), true, 'previously delivered feed actions remain valid')
  assert.deepEqual(resolveHashLocation(legacyRoster), {
    tab: 'agents', route: '', canonicalHash: 'agents', needsRewrite: true, workspaceId: 'ws-a'
  })
  const from = new URL('http://localhost/app?namespace=work&groupId=team&workspaceId=other&filter=stale#home')
  const { url } = resolveDestinationLocation(from, legacyRoster)
  assert.equal(url.hash, '#agents')
  assert.equal(url.searchParams.get('workspaceId'), 'ws-a', 'the legacy path scope overrides the conflicting query')
  assert.equal(url.searchParams.get('namespace'), 'work')
  assert.equal(url.searchParams.get('groupId'), 'team')
  assert.equal(url.searchParams.get('filter'), 'stale')

  assert.deepEqual(resolveHashLocation('settings/security'), { tab: 'admin', route: '', canonicalHash: 'admin', needsRewrite: true }, 'unknown Settings destinations fall back to the Settings overview, never a specific policy page')
  for (const route of ['settings/security', 'admin/unknown', 'admin/runtime/extra', 'admin/agents/runtime', 'admin/system/runtime/extra', 'admin/system/unknown', 'home/unknown', 'home/activity', 'workspaces/ws-a/metrics', 'workspaces/ws-a/board', 'workspaces/ws-a', 'workspaces/ws-a/overview', 'agents/unknown', 'logs/unknown', 'tasks/%zz', 'tasks/%20', 'tasks/t%2Fa', 'tasks/task-a/extra', 'cockpit/feed', '#tasks', ' tasks ', 'https://example.com', null]) {
    assert.equal(isOperatorActionRoute(route), false, String(route))
  }
})

test('legacy workspace Findings remains resolvable without becoming an advertised feed action', () => {
  const route = 'workspaces/ws-a/findings'
  assert.deepEqual(resolveHashLocation(route), { tab: 'workspaces', route: 'ws-a/findings', canonicalHash: route, needsRewrite: false })
  assert.equal(workspaceViewFromRoute('ws-a/findings'), 'findings')
  assert.equal(isOperatorActionRoute(route), false)
  assert.equal(navigationGroups('workspaces', 'ws-a/findings', 'ws-a')
    .find(group => group.id === 'workspace')!.items.some(item => item.hash === route), false)
})

test('the workspace cadence form shows the installation floors, never fixed numbers', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'web', 'src', 'WorkspacesTab.tsx'), 'utf8')
  const start = source.indexOf('<h3>Wake Cadence Settings</h3>')
  const form = source.slice(start, source.indexOf('Lead Recovery Check', start))
  assert.ok(start >= 0 && form.length > 0)
  assert.doesNotMatch(form, /\b(120|240)s?\b/, 'no hard-coded floor in the help text, input bounds or read-outs')
  for (const field of ['wakeFloors.leadSec', 'wakeFloors.workerSec']) assert.ok(form.includes(field), field)
  assert.match(form, /forced check after two quiet periods/)
  assert.doesNotMatch(form, /no-op wakes back off up to/)
})

test('legacy Admin feed actions retain their destination while canonical routes reject wrong categories', () => {
  assert.equal(isOperatorActionRoute('admin/groups'), true)
  assert.deepEqual(resolveHashLocation('admin/groups'), { tab: 'admin', route: 'workspaces/groups', canonicalHash: 'admin/workspaces/groups', needsRewrite: true })
  assert.equal(isOperatorActionRoute('admin/runtime'), true)
  assert.deepEqual(resolveHashLocation('admin/runtime'), { tab: 'admin', route: 'system/runtime', canonicalHash: 'admin/system/runtime', needsRewrite: true })
  assert.equal(isOperatorActionRoute('admin/agents/runtime'), false)
})

test('execution environment is a scoped Settings/System page while executions remains a Plans alias', () => {
  assert.equal(adminSectionHash('execution-environment'), 'admin/system/execution-environment')
  assert.deepEqual(resolveHashLocation('executions'), { tab: 'plans', route: '', canonicalHash: 'plans', needsRewrite: true })
  assert.deepEqual(resolveHashLocation('admin/execution-environment'), { tab: 'admin', route: 'system/execution-environment', canonicalHash: 'admin/system/execution-environment', needsRewrite: true })
  const admin = readFileSync(new URL('../web/src/AdminTab.tsx', import.meta.url), 'utf8')
  assert.match(admin, /section === 'execution-environment'/)
  assert.match(admin, /<ExecutionEnvironmentTab namespace=\{namespace\}/)
})
