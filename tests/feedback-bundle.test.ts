import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { writeFeedbackBundle, renderFeedbackMarkdown } from '../src/runtime/feedback.js'
import { redactSensitiveText } from '../src/security.js'
import type { DiagnosticsBundle } from '../src/runtime/diagnostics.js'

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
      guidance: 'Shared runtime uses Postgres.',
      docs: ['docs/user/CONFIGURATION.md']
    },
    namespace: 'work',
    profile: 'default',
    semanticEnabled: false,
    distillationEnabled: false,
    eventsEnabled: true,
    loggingEnabled: true
  },
  health: { preflight: [] },
  workspaces: [{ id: 'ws-alpha', title: 'Alpha | Workspace', status: 'active', activeAgents: 2 }],
  roster: [],
  taskSummaries: [{ id: 'task-1', title: 'Investigate feedback flow', status: 'in_progress', workspaceId: 'ws-alpha' }],
  recentLogs: [{
    timestamp: '2026-01-01T00:00:00.000Z',
    level: 'error',
    namespace: 'mcp',
    action: 'tool-error',
    entity: 'task_update',
    detail: 'api_key=super-secret-value token=runtime-secret-value client_secret="quoted-client-secret"'
  }],
  incidents: [{
    id: 'inc-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    workspaceId: 'ws-alpha',
    severity: 'high',
    source: 'mcp/tool-error',
    summary: 'request failed with ghp_ABCDEFGHIJKLMNOPQRSTUVWX',
    sanitizedDetail: 'Bearer abcdefghijklmnopqrstuvwxyz {"api_key":"json-api-secret","token":"json-token-secret"} escaped={\\"client_secret\\":\\"escaped-json-secret\\"}'
  }],
  privacy: {
    rawIncluded: false,
    autoUpload: false,
    includedByDefault: ['sanitized incident details', 'runtime/config summary'],
    excludedByDefault: ['auth tokens', 'secret values']
  },
  redactionNotes: ['Environment variable values are not collected.']
}

test('feedback bundle writes local files and redacts obvious secrets', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'codorq-feedback-test-'))
  const paths = writeFeedbackBundle(BASE_BUNDLE, outDir, {
    generatedAt: '2026-01-01T00:00:00.000Z',
    notes: 'Operator saw password=hunter2, api_key=note-secret, token: "note-token-secret", and "client_secret":"note-client-secret".'
  })

  assert.equal(paths.markdownPath, join(outDir, 'codorq-feedback-2026-01-01T00-00-00.md'))
  assert.equal(paths.diagnosticsJsonPath, join(outDir, 'codorq-feedback-2026-01-01T00-00-00.diagnostics.json'))
  assert.equal(existsSync(paths.markdownPath), true)
  assert.equal(existsSync(paths.diagnosticsJsonPath), true)

  const markdown = readFileSync(paths.markdownPath, 'utf8')
  const json = readFileSync(paths.diagnosticsJsonPath, 'utf8')
  for (const content of [markdown, json]) {
    assert.doesNotMatch(content, /hunter2|note-secret|note-token-secret|note-client-secret|super-secret-value|runtime-secret-value|quoted-client-secret|json-api-secret|json-token-secret|escaped-json-secret|ghp_ABCDEFGHIJKLMNOPQRSTUVWX|abcdefghijklmnopqrstuvwxyz/)
    assert.match(content, /\[REDACTED/)
  }
  assert.match(markdown, /nothing (?:was )?uploaded automatically/i)
})

test('feedback redaction covers quoted json-style secret values', () => {
  const samples = [
    'api_key="secret-value"',
    'token: "secret-value"',
    '"client_secret":"secret-value"',
    '{\\"api_key\\":\\"secret-value\\",\\"token\\":\\"secret-value\\"}',
    JSON.stringify({ detail: '{"api_key":"secret-value","token":"secret-value"}' })
  ]

  for (const sample of samples) {
    const redacted = redactSensitiveText(sample)
    assert.doesNotMatch(redacted, /secret-value/)
    assert.match(redacted, /\[REDACTED]/)
  }
})

test('feedback markdown includes operator notes and runtime sections', () => {
  const markdown = renderFeedbackMarkdown(BASE_BUNDLE, {
    generatedAt: '2026-01-01T00:00:00.000Z',
    notes: 'Repro: run workspace_my_work'
  })

  assert.match(markdown, /^# Codorq Feedback Bundle/m)
  assert.match(markdown, /^## Operator Notes/m)
  assert.match(markdown, /Repro: run workspace_my_work/)
  assert.match(markdown, /^## Runtime Summary/m)
  assert.match(markdown, /^## Diagnostics Incidents/m)
  assert.match(markdown, /^## Privacy And Sharing/m)
})

test('feedback markdown tolerates sparse runtime log rows', () => {
  const markdown = renderFeedbackMarkdown({
    ...BASE_BUNDLE,
    recentLogs: [{
      timestamp: '2026-01-01T00:00:00.000Z',
      level: 'error',
      action: 'tool-error',
      entity: 'task_update'
    } as DiagnosticsBundle['recentLogs'][number]]
  })

  assert.match(markdown, /^## Recent Runtime Logs/m)
  assert.match(markdown, /tool-error task_update/)
})

test('getting started docs define future auto-submit consent model', () => {
  const docs = readFileSync('docs/user/GETTING_STARTED.md', 'utf8')

  assert.match(docs, /^### Future optional auto-submit model/m)
  assert.match(docs, /Disabled by default/)
  assert.match(docs, /target URL or GitHub repository/)
  assert.match(docs, /Preview before send/)
  assert.match(docs, /Dry-run first/)
  assert.match(docs, /one-click disable or revoke/)
  assert.match(docs, /last-sent audit log/)
  assert.match(docs, /Redaction gate/)
})
