/**
 * Isolated theme preview server (task a0744280, finding e231f67c).
 *
 * Serves the candidate frontend build with FIXTURE api responses so the operator pages can be
 * screenshotted in both dark themes without standing up a second real runtime. That matters: a
 * second runtime against the shared Postgres would put another scheduler and wake-delivery loop on
 * the live fleet, which is not an acceptable cost for taking screenshots.
 *
 * Fixtures are deterministic and chosen to force the states the test plan names - populated,
 * empty, warning and error - because those states are otherwise reachable only by waiting for the
 * real system to be in them.
 *
 * Usage: node scripts/theme-preview-server.mjs [port] [--state populated|empty|error]
 */
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(fileURLToPath(new URL('../', import.meta.url)), 'web', 'dist')
const port = Number(process.argv[2]) || 4199
const stateArgIndex = process.argv.indexOf('--state')
const state = stateArgIndex === -1 ? 'populated' : process.argv[stateArgIndex + 1]
const upstreamIndex = process.argv.indexOf('--upstream')
const upstream = upstreamIndex === -1 ? 4173 : Number(process.argv[upstreamIndex + 1])

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2'
}

const agents = state === 'empty' ? [] : [
  { id: 'cx-alpha', displayName: 'cx-codorq-alpha', family: 'codex', roles: ['lead', 'reviewer'], status: 'active', model: 'gpt-5.6-sol', lastHeartbeatAt: new Date().toISOString() },
  { id: 'cl-eta', displayName: 'cl-codorq-eta', family: 'claude', roles: ['dev', 'reviewer'], status: 'active', model: 'claude-opus-5', lastHeartbeatAt: new Date().toISOString() },
  { id: 'cl-fable', displayName: 'cl-codorq-theta', family: 'claude', roles: ['reviewer'], status: 'active', model: 'claude-fable-5-1', lastHeartbeatAt: new Date().toISOString() },
  { id: 'ag-beta', displayName: 'ag-codorq-beta', family: 'antigravity', roles: ['dev'], status: 'stale', model: 'Gemini 3.5 Flash (High)', lastHeartbeatAt: new Date(Date.now() - 7200_000).toISOString() }
]

const tasks = state === 'empty' ? [] : [
  { id: 't-1', title: 'Recalibrate Dark Teal and Dark Blue for clear cockpit hierarchy', status: 'in_progress', priority: 2, complexity: 3, ownerAgent: 'claude', updatedAt: new Date().toISOString() },
  { id: 't-2', title: 'Run planned-restart recovery from the real boot sequence', status: 'ready_for_review', priority: 1, complexity: 4, ownerAgent: 'codex', updatedAt: new Date().toISOString() },
  { id: 't-3', title: 'Ingest token and compute usage with confidence', status: 'changes_required', priority: 1, complexity: 4, ownerAgent: 'codex', updatedAt: new Date().toISOString() },
  { id: 't-4', title: 'Make channel delivery fail closed for invalid addressing', status: 'blocked', priority: 0, complexity: 3, ownerAgent: 'codex', updatedAt: new Date().toISOString() },
  { id: 't-5', title: 'Write and validate the 0.5 first-run Quick Start', status: 'done', priority: 1, complexity: 2, ownerAgent: 'claude', updatedAt: new Date().toISOString() }
]

const findings = state === 'empty' ? [] : [
  { id: 'f-1', title: 'Required browser-state validation is absent', severity: 'high', category: 'test_gap', status: 'open', taskId: 't-1' },
  { id: 'f-2', title: 'Derived totals double-count cached token subsets', severity: 'medium', category: 'bug', status: 'fixed', taskId: 't-3' },
  { id: 'f-3', title: 'Retention is an unused helper rather than an enforced boundary', severity: 'critical', category: 'risk', status: 'open', taskId: 't-3' }
]

function apiPayload(pathname) {
  if (state === 'error') return null

  if (pathname.includes('/agents')) return { ok: true, agents, namespace: 'work' }
  if (pathname.includes('/tasks') || pathname.includes('/task-graph')) return { ok: true, tasks, namespace: 'work' }
  if (pathname.includes('/findings')) return { ok: true, findings }
  if (pathname.includes('/workspaces')) {
    return {
      ok: true,
      workspaces: [{ id: 'codorq-runtime', title: 'Codorq Runtime', status: state === 'empty' ? 'paused' : 'active', paths: ['/tmp/codorq'] }],
      namespace: 'work'
    }
  }
  if (pathname.includes('/usage-summary')) {
    return { ok: true, groups: [], trend: [], contextEvents: [], retention: { enabled: true, retentionDays: 30, source: 'default' }, unknownCoverage: { noEvidence: 2, noDerivableTotal: 1 } }
  }
  return { ok: true, namespace: 'work', items: [] }
}

createServer((req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${port}`)

  if (url.pathname.startsWith('/api/')) {
    // Forced states first, so empty and error are deterministic rather than waiting for the real
    // system to happen to be in them.
    if (state === 'error') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Injected failure for theme error-state capture' }))
      return
    }
    if (state === 'empty') {
      const payload = apiPayload(url.pathname)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
      return
    }

    // Populated state proxies READ-ONLY GETs to the live runtime, because hand-written fixtures do
    // not match the real response contracts and the app crashes on them. Nothing but GET is
    // forwarded, so this cannot mutate the operator's workspace; anything else is refused.
    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'theme preview forwards GET only' }))
      return
    }
    fetch(`http://127.0.0.1:${upstream}${url.pathname}${url.search}`)
      .then(async (upstreamRes) => {
        const body = await upstreamRes.text()
        res.writeHead(upstreamRes.status, { 'content-type': upstreamRes.headers.get('content-type') || 'application/json' })
        res.end(body)
      })
      .catch((error) => {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: `theme preview upstream unavailable: ${error.message}` }))
      })
    return
  }

  // The real server mounts the SPA under /app, so the build emits /app/assets/... paths. Strip that
  // prefix when resolving from dist, or every asset silently falls through to index.html and the
  // app renders as a blank shell.
  const withoutMount = url.pathname.replace(/^\/app/, '') || '/'
  const rel = withoutMount === '/' || !extname(withoutMount) ? 'index.html' : withoutMount.replace(/^\//, '')
  const file = join(root, rel)
  if (!existsSync(file)) {
    res.writeHead(200, { 'content-type': MIME['.html'] })
    res.end(readFileSync(join(root, 'index.html')))
    return
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
  res.end(readFileSync(file))
}).listen(port, '127.0.0.1', () => {
  console.log(`theme preview (${state}) on http://127.0.0.1:${port}`)
})
