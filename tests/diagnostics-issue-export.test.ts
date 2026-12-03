import test from 'node:test'
import assert from 'node:assert/strict'
import { renderGithubIssueMarkdown, type DiagnosticsBundle } from '../src/runtime/diagnostics.js'

const BASE_BUNDLE: DiagnosticsBundle = {
  version: '1.2.3',
  generatedAt: '2026-01-01T00:00:00.000Z',
  system: { platform: 'darwin', arch: 'arm64', release: '24.3.0', nodeVersion: 'v22.0.0', totalMemGB: '16.00', freeMemGB: '8.00', cpus: 8 },
  config: {
    dbEngine: 'postgres',
    dbModeSafety: {
      mode: 'shared',
      label: 'Postgres shared runtime',
      sharedRuntimeSafe: true,
      postgresRequiredForShared: true,
      guidance: 'Shared Codorq runtime requires reachable Postgres and this configuration satisfies that requirement.',
      docs: ['docs/user/CONFIGURATION.md', 'docs/user/BACKUP_AND_RESTORE.md']
    },
    namespace: 'work',
    profile: 'default',
    semanticEnabled: false,
    distillationEnabled: false,
    eventsEnabled: false,
    loggingEnabled: true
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
    excludedByDefault: ['auth tokens', 'secret values']
  },
  redactionNotes: ['Secrets are excluded.']
}

function withIncidents(incidents: DiagnosticsBundle['incidents'], taskSummaries: DiagnosticsBundle['taskSummaries'] = []): DiagnosticsBundle {
  return { ...BASE_BUNDLE, incidents, taskSummaries }
}

test('renderGithubIssueMarkdown emits the required GitHub issue sections', () => {
  const md = renderGithubIssueMarkdown(withIncidents([{
    id: 'inc-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    workspaceId: 'ws-alpha',
    severity: 'high',
    source: 'mcp/tool-error',
    summary: 'task_update failed',
    sanitizedDetail: 'Invalid task status transition'
  }]))

  assert.match(md, /^# Codorq: task_update failed/m)
  assert.match(md, /^## Expected behavior/m)
  assert.match(md, /^## Actual behavior/m)
  assert.match(md, /^## Reproduction \/ Context/m)
  assert.match(md, /^## Environment/m)
  assert.match(md, /^## Relevant incidents \(sanitized\)/m)
  assert.match(md, /^## Privacy/m)
  assert.match(md, /^## Sharing checklist/m)
  assert.match(md, /Attach the reviewed feedback bundle or diagnostics report/)
  assert.match(md, /whether terminal excerpts are included/)
  assert.match(md, /nothing was uploaded automatically/i)
})

test('renderGithubIssueMarkdown environment table includes version and db engine', () => {
  const md = renderGithubIssueMarkdown(BASE_BUNDLE)
  assert.match(md, /Codorq version \| 1\.2\.3/)
  assert.match(md, /DB engine \| postgres/)
  assert.match(md, /DB mode \| Postgres shared runtime/)
  assert.match(md, /Shared runtime DB requirement \| Shared Codorq runtime requires reachable Postgres/)
})

test('renderGithubIssueMarkdown honors a title override', () => {
  const md = renderGithubIssueMarkdown(withIncidents([{
    id: 'inc-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    workspaceId: 'ws-alpha',
    severity: 'high',
    source: 'mcp/tool-error',
    summary: 'task_update failed',
    sanitizedDetail: 'detail'
  }]), { title: 'Custom incident title' })

  assert.match(md, /^# Custom incident title/m)
  assert.doesNotMatch(md, /^# Codorq: task_update failed/m)
})

test('renderGithubIssueMarkdown redacts secrets in summaries and never emits raw detail', () => {
  const md = renderGithubIssueMarkdown(withIncidents([{
    id: 'inc-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    workspaceId: 'ws-alpha',
    severity: 'high',
    source: 'mcp/tool-error',
    summary: 'auth failed with ghp_ABCDEFGHIJKLMNOPQRSTUVWX',
    sanitizedDetail: 'token [REDACTED_GITHUB_TOKEN]',
    rawDetail: 'token ghp_ABCDEFGHIJKLMNOPQRSTUVWX'
  }]))

  // The raw GitHub token must never appear; the summary is redacted at the export layer.
  assert.doesNotMatch(md, /ghp_ABCDEFGHIJKLMNOPQRSTUVWX/)
  assert.match(md, /\[REDACTED_GITHUB_TOKEN\]/)
})

test('renderGithubIssueMarkdown handles an empty incident set gracefully', () => {
  const md = renderGithubIssueMarkdown(BASE_BUNDLE)
  assert.match(md, /^# Codorq diagnostics report/m)
  assert.match(md, /No incidents were collected/)
  assert.match(md, /^## Environment/m)
  assert.match(md, /^## Privacy/m)
})

test('renderGithubIssueMarkdown lists related task and workspace refs', () => {
  const md = renderGithubIssueMarkdown(withIncidents(
    [{
      id: 'inc-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws-alpha',
      severity: 'medium',
      source: 'tmux/binding',
      summary: 'pane binding missing',
      sanitizedDetail: 'no candidate panes'
    }],
    [{ id: 'abc12345-0000-0000-0000-000000000000', title: 'Fix tmux binding', status: 'in_progress', workspaceId: 'ws-alpha' }]
  ))

  assert.match(md, /Workspace\(s\): ws-alpha/)
  assert.match(md, /abc12345 \(Fix tmux binding\)/)
})
