// Fix coverage for task 4bcd579d: workspace scope must have exactly one interactive control
// (audit findings F2/F4: scope was previously set in four different places and disappeared
// outside Cockpit), a breadcrumb row must exist for every route, and an unknown hash must not
// leave the address bar disagreeing with the rendered view. Task 1926fe68 moved the shell to one
// switcher shared by the header and the scrolled context bar; its behaviour is exercised in
// tests/workspace-shell-navigation.test.ts. These are source-pattern assertions,
// matching this repo's established convention for App.tsx/CockpitTab.tsx regressions (see
// tests/web-keyboard-a11y.test.ts) since App.tsx itself has no render harness in this suite.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { resolveHashLocation } from '../web/src/shared/navigation.js'

function src(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

test('App: exactly one workspace switcher component exists, shared by the header and the context bar', () => {
  const app = src('web/src/App.tsx')
  assert.equal((app.match(/function WorkspaceSwitcher\(/g) || []).length, 1)
  assert.match(app, /<select id=\{id\} value=\{value\} onChange=\{\(event\) => onChange\(event\.target\.value\)\}>/)
  // Header and scrolled-context instances are the same control with the same handler, never a
  // second place that decides scope (the "set in four places" bug task 4bcd579d removed).
  assert.equal((app.match(/<WorkspaceSwitcher /g) || []).length, 2)
  assert.equal((app.match(/onChange=\{selectWorkspace\}/g) || []).length, 2)
  assert.match(app, /<WorkspaceSwitcher id=\{HEADER_PICKER_ID\}/)
  assert.match(app, /const HEADER_PICKER_ID = 'workspace-scope-picker'/)
  const selectCount = (app.match(/<select/g) || []).length
  assert.equal(selectCount, 4, 'App.tsx renders four select controls: managed group scope, workspace switcher, namespace and theme')
  assert.match(app, /rememberWorkspaceScope\(namespace, nextId \|\| undefined\)/)
  assert.match(app, /setActiveTab\('home'\)/)
})

test('App: the switcher is the one primary header control; Group, Workspace groups and Theme sit behind Settings', () => {
  const app = src('web/src/App.tsx')
  const header = app.slice(app.indexOf('<header className="topbar">'), app.indexOf('</header>'))
  const switcher = header.indexOf('<WorkspaceSwitcher id={HEADER_PICKER_ID}')
  const settings = header.indexOf('className="topbar-settings"')
  assert.ok(switcher > -1 && settings > switcher, 'the switcher leads; utilities follow it')
  const panel = header.slice(header.indexOf('id="topbar-settings-panel"'))
  assert.ok(panel.includes('id="namespace"') && panel.includes('id="topbar-theme"') && panel.includes('Workspace groups'),
    'group, Workspace groups and theme share the Settings disclosure')
  assert.match(header, /hidden=\{!settingsOpen\}/)
  assert.match(header, /aria-expanded=\{settingsOpen\}/)
  assert.doesNotMatch(app, /Scoped to/, 'no helper repeats the selected workspace name')
  assert.doesNotMatch(app, /workspace-scope-context/)

  const styles = src('web/src/styles.css')
  // One aligned row: the switcher and the triggers share a 44px height and a centerline.
  assert.match(styles, /\.topbar-workspace-scope\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center/)
  assert.match(styles, /\.topbar-workspace-scope select\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*min-height:\s*44px/)
  assert.match(styles, /\.topbar-actions button\s*\{[^}]*min-height:\s*44px/)
  assert.match(styles, /\.topbar-settings-panel\[hidden\]\s*\{[^}]*display:\s*none/)
  assert.doesNotMatch(styles, /\.topbar-secondary-controls/, 'the permanent settings row is gone')
})

test('App: an unknown hash is rewritten to #home in the URL, not just in memory', () => {
  const app = src('web/src/App.tsx')
  const navigation = src('web/src/shared/navigation.ts')
  // The rewrite itself now lives in the shared navigation module and is covered behaviourally in
  // tests/operator-navigation.test.ts; what App.tsx still owns is calling it.
  assert.match(navigation, /export function normalizeInvalidHash\(\)/)
  assert.match(navigation, /window\.history\.replaceState\(null, '', url\.toString\(\)\)/)
  assert.equal(resolveHashLocation('#bogus').canonicalHash, 'home')
  assert.equal(resolveHashLocation('#bogus').needsRewrite, true)
  assert.match(app, /useEffect\(\(\) => \{\s*\n\s*normalizeInvalidHash\(\)/, 'normalizeInvalidHash must run on mount, not only be defined')
})

test('App: the breadcrumb names the current view without echoing the workspace', () => {
  const app = src('web/src/App.tsx')
  assert.match(app, /<nav className="app-breadcrumb" aria-label="Breadcrumb">/)
  assert.match(app, /const breadcrumb = activeNavTrail\(navGroups\)/)
  assert.doesNotMatch(app, /breadcrumb\.push\(/, 'the workspace name is the switcher\'s job, not the breadcrumb\'s')
})

test('App: activeRoute is tracked as state and updated by both navigate() and popstate, not derived inline', () => {
  const app = src('web/src/App.tsx')
  // Deriving it inline from window.location.hash on every render silently misses a route-only
  // change, because React bails out of a re-render when setActiveTab receives an unchanged tab id.
  assert.match(app, /const \[activeRoute, setActiveRoute\] = useState<string>\(routeFromHash\)/)
  assert.doesNotMatch(app, /const activeRoute = routeFromHash\(\)/)
  // Store the destination returned by the shared resolver, then update the explicit route
  // even when the destination stays on the same tab.
  assert.match(app, /const \{ url, canonicalTab: resolvedTab \} = resolveDestinationLocation\(/)
  assert.match(app, /setActiveTab\(resolvedTab\)\s*\n\s*setActiveRoute\(routeFromHash\(\)\)/)
})

test('CockpitTab and AgentsTab no longer render their own workspace-scope <select>', () => {
  const cockpit = src('web/src/CockpitTab.tsx')
  const agents = src('web/src/AgentsTab.tsx')
  assert.doesNotMatch(cockpit, /<select\s+id="cockpit-scope"/)
  assert.doesNotMatch(agents, /<select[^>]*>\s*<option value="">All workspaces<\/option>/)
  // Both must still react when the global picker changes scope out from under them.
  assert.match(cockpit, /subscribeToWorkspaceScope/)
  assert.match(agents, /subscribeToWorkspaceScope\(setWorkspaceScope\)/)
})

test('no tab repeats the workspace name in a scope chip', () => {
  for (const file of ['web/src/components.tsx', 'web/src/TasksTab.tsx', 'web/src/ReviewTab.tsx', 'web/src/AgentsTab.tsx', 'web/src/ChannelsTab.tsx', 'web/src/WorkspacesTab.tsx']) {
    assert.doesNotMatch(src(file), /WorkspaceScopeChip|workspace-scope-chip/, file)
  }
})

test('WorkspacesTab takes scope from App and keeps no selection of its own', () => {
  const workspacesTab = src('web/src/WorkspacesTab.tsx')
  assert.doesNotMatch(workspacesTab, /function workspaceIdFromLocation/, 'the tab-local duplicate of the shared scope reader must be gone')
  assert.doesNotMatch(workspacesTab, /function normalizeWorkspaceRoute/, 'the #workspaces/<id> hash-path mechanism must be gone')
  // A second remembered selection could reopen a workspace on an unscoped #workspaces while the
  // switcher said All workspaces; App's one validated scope is the only source.
  assert.doesNotMatch(workspacesTab, /codorq\.workspaces\.selected/)
  assert.doesNotMatch(workspacesTab, /setSelectedWorkspaceId/)
  assert.match(workspacesTab, /const selectedWorkspaceId = workspaceId/)
  assert.match(workspacesTab, /const workspaceView = view/)
})

// Behaviour is covered in web-cockpit-ui and workspace-shell-navigation; this pins that the one
// derivation reads a workspace route through the shared hash resolver, not a private parser.
test('shared workspace scope module: one derivation, a workspace route first, then the query parameter', () => {
  const scope = src('web/src/shared/workspaceScope.ts')
  assert.match(scope, /import \{ resolveHashLocation, workspaceIdFromRoute \} from '\.\/navigation\.js'/)
  assert.match(scope, /export function workspaceIdFromUrl\(url: URL\): string \{\s*\n\s*return workspaceIdFromWorkspaceRoute\(url\) \|\| url\.searchParams\.get\('workspaceId'\) \|\| ''\s*\n\}/)
})

// Missing-workspace namespace clearing, visible notice, and ordinary/legacy Board destinations
// are exercised through the mounted App in workspace-shell-navigation.test.ts.
