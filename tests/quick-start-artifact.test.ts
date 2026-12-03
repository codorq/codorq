import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readPrivateIdentifierPatterns } from '../scripts/lib/release-manifest.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (relativePath: string) => readFileSync(join(repoRoot, relativePath), 'utf8')

function decodeHtml(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function extractPreBlocks(html: string): Array<{ button: string; content: string }> {
  return [...html.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((match) => {
    const inner = match[1]
    const button = inner.match(/<button\b[^>]*class="copy"[^>]*>[\s\S]*?<\/button>/i)?.[0] || ''
    const content = decodeHtml(inner
      .replace(button, '')
      .replace(/<[^>]+>/g, ''))
      .trim()
    return { button, content }
  })
}

test('Quick Start artifacts cover the first-success contract and stay public-safe', () => {
  const markdown = read('docs/user/QUICK_START.md')
  const html = read('docs/user/QUICK_START.html')

  for (const required of [
    'durable task handoff',
    'Preflight',
    'workspace_my_work',
    'CODORQ_AGENT_FAMILY',
    'CODORQ_AGENT_ROLES',
    'codorq-wake:',
    'workspace_set_status',
    'ready_for_review',
    'qa_result_add',
    'tmux',
    'WezTerm',
    'Command reference'
  ]) {
    assert.match(markdown, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), required)
    assert.match(html, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), required)
  }

  assert.match(markdown, /QA records a structured result and routes Git work to `tested`; only an explicitly non-Git task with an accepted same-task result closes directly at `done`/)
  assert.match(html, /QA records a result and routes Git work to <code>tested<\/code>; only explicit non-Git work with an accepted same-task result closes at <code>done<\/code>/)
  assert.doesNotMatch(markdown, /QA records a structured result and routes the task to `done`/)
  assert.doesNotMatch(html, /QA records a result and routes it to <code>done<\/code>/)

  assert.doesNotMatch(markdown, /(?:^|\s)\/Users\/(?:\s|$)/i)
  assert.doesNotMatch(html, /\/Users\//i)
  for (const pattern of readPrivateIdentifierPatterns()) {
    assert.doesNotMatch(markdown, pattern)
    assert.doesNotMatch(html, pattern)
  }
  assert.doesNotMatch(html, /<(?:img|iframe)\b/i)
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]+(?:src|href)=['"]https?:/i)
  assert.doesNotMatch(html, /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/)
  assert.match(html, /navigator\.clipboard/)
  assert.match(html, /execCommand\(['"]copy['"]\)/)
  assert.match(html, /prefers-reduced-motion/)
  assert.match(html, /focus-visible/)
})

test('offline HTML copy controls copy the visible command blocks', () => {
  const html = read('docs/user/QUICK_START.html')
  const blocks = extractPreBlocks(html)
  const buttons = html.match(/<button\b[^>]*class="copy"/gi) || []

  assert.ok(blocks.length > 0)
  assert.equal(buttons.length, blocks.length, 'every command block has exactly one copy control')
  assert.doesNotMatch(html, /\bdata-copy\s*=/, 'copy payloads must not be hand-escaped HTML attributes')
  assert.ok(blocks.every(({ button, content }) => button.includes('>Copy</button>') && content.length > 0))
  assert.match(html, /querySelectorAll\('\.copy'\)/)
  assert.match(html, /cloneNode\(true\)/)
  assert.match(html, /querySelector\('\.copy'\)\?\.remove\(\)/)
  assert.match(html, /const value = block\.textContent\.trim\(\)/)
})

test('onboarding names exact UI paths, recovery semantics, and the WSL support boundary', () => {
  const artifacts = [read('docs/user/QUICK_START.md'), decodeHtml(read('docs/user/QUICK_START.html'))]
  const launchRoute = read('src/web/routes/workspace-launch.ts')

  for (const content of artifacts) {
    // Preflight moved with the 2026-09-20 navigation change (9ce50458): Observability → Executions
    // became Work → Plans, and operator-navigation.test.ts now rejects the retired labels in docs.
    assert.match(content, /Work[^\n<]{0,20}(?:→|&rarr;)[^\n<]{0,20}Plans[^\n<]{0,20}(?:→|&rarr;)[^\n<]{0,20}Preflight/)
    const createOnlyRoute = /Settings → Workspaces → Workspaces(?:\*\*|<\/strong>)[\s\S]{0,32}New Workspace/g
    assert.equal([...content.matchAll(createOnlyRoute)].length, 2)
    assert.match(content, /New Workspace[\s\S]{0,180}Create Workspace/)
    assert.doesNotMatch(content, /Admin\s*→\s*Admin\s*→\s*Workspace intake/)
    // Task 1926fe68: the unscoped Workspaces route is a directory reached with the switcher on All.
    assert.match(content, /All workspaces[\s\S]{0,160}Workspaces[\s\S]{0,60}directory/)
    assert.match(content, /Agents[^\n<]{0,20}(?:→|&rarr;)[^\n<]{0,20}Roster/)
    assert.match(content, /PASS[\s\S]*WARN[\s\S]*FAIL/)
    assert.match(content, /cwd-first|longest matching path/i)
    assert.match(content, /Windows 10 and 11/)
    assert.match(content, /WSL 2/)
    assert.match(content, /native Windows[\s\S]{0,300}(?:not (?:a )?supported|unsupported)/i)
    assert.match(content, /Upgrade an existing installation/)
    assert.match(content, /only pending migrations/)
    assert.match(content, /BACKUP_AND_RESTORE\.md/)
    assert.match(content, /USER_MANUAL\.md#operator-lifecycle-and-recovery/)
    assert.match(content, /directory[\s\S]{0,120}\+ Launch workspace/)
    assert.doesNotMatch(content, /Operator Home/, 'the retired second dashboard is not a route step')
    assert.match(content, /Workspace details[\s\S]{0,500}Agent roster[\s\S]{0,500}Review and launch[\s\S]{0,500}Result/)
    assert.match(content, /Launch[\s\S]{0,120}starts (?:the complete|every) roster/i)
    assert.match(content, /do not[\s\S]{0,20}use[\s\S]{0,80}Open now[\s\S]{0,120}filter/i)
    assert.match(content, /does not\s+display a command to copy/)
    assert.doesNotMatch(content, /open the workspace[\s\S]{0,80}\+ Launch workspace/i)
    assert.doesNotMatch(content, /copy (?:its|the) launch command/i)
  }
  assert.doesNotMatch(launchRoute, /\.openImmediately\b/, 'the endpoint does not conditionally launch roster rows')
})

test('navigation, preflight next steps, and release packaging name both artifacts', () => {
  const readme = read('README.md')
  const gettingStarted = read('docs/user/GETTING_STARTED.md')
  const executions = read('web/src/ExecutionEnvironmentTab.tsx')
  const server = read('src/web/server.ts')
  const release = read('scripts/package-release.mjs') + read('scripts/lib/release-manifest.mjs')

  for (const content of [readme, gettingStarted, executions, release]) {
    assert.match(content, /QUICK_START\.md/)
    assert.match(content, /QUICK_START\.html/)
  }
  assert.match(executions, /ready && !error/)
  assert.match(executions, /setReady\(!data\.refreshing && !data\.lastError && nextResults\.length > 0 && nextResults\.every\(\(result\) => result\.overall === 'pass'\)/)
  assert.match(server, /serveQuickStartArtifact/)
  assert.match(release, /'docs\/user\/QUICK_START\.md'/)
  assert.match(release, /'docs\/user\/QUICK_START\.html'/)
  assert.match(release, /function writeArchiveQuickStart\(/)
  assert.match(release, /writeArchiveQuickStart\(\)/)

  for (const content of [read('docs/user/QUICK_START.md'), read('docs/user/QUICK_START.html')]) {
    // `[^")]*` and not `[^)]*`: the looser class let the match run out of one href, across
    // unrelated prose, and into a plain-path mention of the same file, so the guard fired on
    // documentation that contains no such link at all. It must bind to a single link target.
    assert.doesNotMatch(content, /(?:href="|\]\()[^")]*(?:GETTING_STARTED|CONFIGURATION|TOOLS_REFERENCE)/)
    assert.match(content, /source-checkout-only detail|source checkout also read/)
  }
})

test('archive quick start and canonical quick start link to the planned-restart runbook', () => {
  const packageRelease = read('scripts/package-release.mjs')
  const canonicalMd = read('docs/user/QUICK_START.md')
  const canonicalHtml = read('docs/user/QUICK_START.html')

  assert.match(packageRelease, /Planned Maintenance and Restart/)
  assert.match(packageRelease, /USER_MANUAL\.md#planned-maintenance-or-machine-restart/)
  assert.match(packageRelease, /USER_MANUAL\.md#operator-lifecycle-and-recovery/)

  for (const content of [canonicalMd, canonicalHtml]) {
    assert.match(content, /USER_MANUAL\.md#planned-maintenance-or-machine-restart/)
    assert.match(content, /USER_MANUAL\.md#operator-lifecycle-and-recovery/)
  }
})
