import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDiagnosticsBundle, renderDiagnosticsMarkdown, type DiagnosticsBundle } from '../src/runtime/diagnostics.js'

const EMPTY_BUNDLE: DiagnosticsBundle = {
  version: '1.2.3',
  generatedAt: '2026-01-01T00:00:00.000Z',
  system: { platform: 'linux', arch: 'x64', release: '5.15.0', nodeVersion: 'v22.0.0', totalMemGB: '16.00', freeMemGB: '8.00', cpus: 4 },
  config: {
    dbEngine: 'sqlite',
    dbModeSafety: {
      mode: 'unsafe-shared',
      label: 'SQLite unsafe for shared runtime',
      sharedRuntimeSafe: false,
      postgresRequiredForShared: true,
      guidance: 'SQLite is only allowed for isolated automated tests (NODE_ENV=test); PostgreSQL is required.',
      docs: ['docs/user/CONFIGURATION.md', 'docs/user/BACKUP_AND_RESTORE.md']
    },
    namespace: 'work',
    profile: 'default',
    semanticEnabled: false,
    distillationEnabled: false,
    eventsEnabled: false,
    loggingEnabled: false
  },
  health: { preflight: [] },
  workspaces: [],
  roster: [],
  taskSummaries: [],
  recentLogs: [],
  incidents: [],
  privacy: {
    rawIncluded: false,
    autoUpload: false,
    includedByDefault: ['sanitized incident details'],
    excludedByDefault: ['auth tokens']
  },
  redactionNotes: ['Secrets are excluded.']
}

test('buildDiagnosticsBundle returns required shape without running host CLI probes', { timeout: 1000 }, async () => {
  const service = {
    listWorkspacesAsync: async () => [],
    listActiveAgentInstancesAsync: async () => [],
    listTasksByStatusAsync: async () => ({ items: [], truncated: false })
  } as any

  const config = {
    dbEngine: 'sqlite',
    namespace: 'test',
    profile: 'default',
    logging: { enabled: false }
  }

  const bundle = await buildDiagnosticsBundle(service, config, { preflightResults: [] })

  assert.ok(typeof bundle.version === 'string', 'version present')
  assert.ok(typeof bundle.generatedAt === 'string', 'generatedAt present')
  assert.ok(typeof bundle.system === 'object', 'system present')
  assert.ok(typeof bundle.config === 'object', 'config present')
  assert.equal(bundle.config.dbModeSafety.postgresRequiredForShared, true)
  assert.ok(Array.isArray(bundle.health.preflight), 'health.preflight array')
  assert.ok(Array.isArray(bundle.workspaces), 'workspaces array')
  assert.ok(Array.isArray(bundle.roster), 'roster array')
  assert.ok(Array.isArray(bundle.taskSummaries), 'taskSummaries array')
  assert.ok(Array.isArray(bundle.recentLogs), 'recentLogs array')
  assert.ok(Array.isArray(bundle.incidents), 'incidents array')
  assert.ok(typeof bundle.privacy === 'object', 'privacy present')
  assert.ok(Array.isArray(bundle.redactionNotes), 'redactionNotes array')
  assert.ok(bundle.redactionNotes.length > 0, 'at least one redaction note')
})

test('buildDiagnosticsBundle labels Postgres as required shared runtime mode', { timeout: 1000 }, async () => {
  const service = {
    listWorkspacesAsync: async () => [],
    listActiveAgentInstancesAsync: async () => [],
    listTasksByStatusAsync: async () => ({ items: [], truncated: false })
  } as any

  const bundle = await buildDiagnosticsBundle(
    service,
    {
      dbEngine: 'postgres',
      namespace: 'work',
      profile: 'default',
      logging: { enabled: false }
    },
    { preflightResults: [] }
  )

  assert.equal(bundle.config.dbModeSafety.label, 'Postgres shared runtime')
  assert.equal(bundle.config.dbModeSafety.sharedRuntimeSafe, true)
  assert.match(bundle.config.dbModeSafety.guidance, /requires reachable Postgres/)
})

test('renderDiagnosticsMarkdown labels SQLite outside test as unsafe for shared runtime and links DB docs', () => {
  const md = renderDiagnosticsMarkdown(EMPTY_BUNDLE, new Set(['configuration']))

  assert.match(md, /SQLite unsafe for shared runtime/)
  assert.match(md, /only allowed for isolated automated tests/)
  assert.match(md, /PostgreSQL is required/)
  assert.match(md, /docs\/user\/CONFIGURATION\.md/)
  assert.match(md, /docs\/user\/BACKUP_AND_RESTORE\.md/)
})

test('renderDiagnosticsMarkdown includes all section headers by default', () => {
  const md = renderDiagnosticsMarkdown(EMPTY_BUNDLE)

  assert.match(md, /^# Codorq Diagnostics Report/m)
  assert.match(md, /^## Environment/m)
  assert.match(md, /^## Configuration/m)
  assert.match(md, /^## Health/m)
  assert.match(md, /^## Workspaces/m)
  assert.match(md, /^## Agent Roster/m)
  assert.match(md, /^## Active Tasks/m)
  assert.match(md, /^## Diagnostics Inbox/m)
  assert.match(md, /^## Recent Log Excerpts/m)
  assert.match(md, /^## Privacy & Sharing/m)
  assert.match(md, /^## Redaction Notes/m)
})

test('renderDiagnosticsMarkdown respects section exclusion', () => {
  const md = renderDiagnosticsMarkdown(EMPTY_BUNDLE, new Set(['environment', 'health']))

  assert.match(md, /^## Environment/m)
  assert.match(md, /^## Health/m)
  assert.doesNotMatch(md, /^## Configuration/m)
  assert.doesNotMatch(md, /^## Workspaces/m)
  assert.doesNotMatch(md, /^## Agent Roster/m)
  assert.doesNotMatch(md, /^## Active Tasks/m)
  assert.doesNotMatch(md, /^## Diagnostics Inbox/m)
  assert.doesNotMatch(md, /^## Privacy & Sharing/m)
  assert.doesNotMatch(md, /^## Redaction Notes/m)
})

test('renderDiagnosticsMarkdown truncates long task titles', () => {
  const bundle: DiagnosticsBundle = {
    ...EMPTY_BUNDLE,
    taskSummaries: [{
      id: 'abc12345-0000-0000-0000-000000000000',
      title: 'A'.repeat(80),
      status: 'in_progress',
      workspaceId: 'ws1'
    }]
  }

  const md = renderDiagnosticsMarkdown(bundle)
  assert.match(md, /\.\.\./)
  assert.doesNotMatch(md, /A{61}/)
})

test('renderDiagnosticsMarkdown includes version and timestamp header', () => {
  const md = renderDiagnosticsMarkdown(EMPTY_BUNDLE)
  assert.match(md, /Version: 1\.2\.3/)
  assert.match(md, /Generated: 2026-01-01T00:00:00\.000Z/)
})

test('renderDiagnosticsMarkdown shows redaction notes text', () => {
  const md = renderDiagnosticsMarkdown(EMPTY_BUNDLE)
  assert.match(md, /Secrets are excluded\./)
})


test('renderDiagnosticsMarkdown includes incidents and privacy notes', () => {
  const bundle: DiagnosticsBundle = {
    ...EMPTY_BUNDLE,
    incidents: [{
      id: 'inc-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws1',
      severity: 'high',
      source: 'mcp/error',
      summary: 'Hook failure',
      sanitizedDetail: 'token=[REDACTED]',
      rawDetail: 'token=secret'
    }]
  }

  const md = renderDiagnosticsMarkdown(bundle)
  assert.match(md, /## Diagnostics Inbox/)
  assert.match(md, /Hook failure/)
  assert.match(md, /## Privacy & Sharing/)
  assert.match(md, /Nothing is uploaded automatically\./)
})
