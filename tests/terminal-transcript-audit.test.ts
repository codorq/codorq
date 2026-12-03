import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clipAndRedactTranscript,
  collectTerminalTranscriptAuditSnapshot,
  renderTerminalTranscriptSupportReport
} from '../src/runtime/terminal-transcript-audit.js'
import { MemoryService } from '../src/core/service.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('terminal transcript clipping keeps bounded tail and redacts secrets', () => {
  const raw = [
    'old line',
    'middle line token=super-secret-value',
    'latest api_key="quoted-secret-value"'
  ].join('\n')
  const clipped = clipAndRedactTranscript(raw, { maxLines: 2, maxBytes: 10_000 })

  assert.equal(clipped.omittedLineCount, 1)
  assert.doesNotMatch(clipped.text, /old line/)
  assert.doesNotMatch(clipped.text, /super-secret-value|quoted-secret-value/)
  assert.match(clipped.text, /\[REDACTED]/)
})

test('terminal transcript snapshot selects targeted bound pane and records privacy notes', () => {
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane' && args.includes('tns-codorq-ws:0.1')) {
      return { status: 0, stdout: 'agent output\npassword=hunter2\nready prompt', stderr: '' }
    }
    return { status: 1, stdout: '', stderr: 'unexpected target' }
  }

  const snapshot = collectTerminalTranscriptAuditSnapshot([
    {
      agentId: 'agent-a',
      sessionId: 'session-a',
      displayName: 'cx-test-alpha',
      roles: ['dev'],
      status: 'live',
      tmuxSessionName: 'tns-codorq-ws',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    },
    {
      agentId: 'agent-b',
      sessionId: 'session-b',
      displayName: 'cx-test-beta',
      roles: ['qa'],
      status: 'live',
      tmuxSessionName: 'tns-codorq-ws',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    }
  ], {
    workspaceId: 'ws',
    targetAgentId: 'agent-a',
    generatedAt: '2026-01-01T00:00:00.000Z',
    lookbackMinutes: 30,
    maxLinesPerPane: 20,
    maxBytesPerPane: 2000
  }, runner)

  assert.equal(snapshot.excerpts.length, 1)
  assert.equal(snapshot.excerpts[0].agentId, 'agent-a')
  assert.equal(snapshot.excerpts[0].target, 'tns-codorq-ws:0.1')
  assert.doesNotMatch(snapshot.excerpts[0].redactedText, /hunter2/)
  assert.match(snapshot.excerpts[0].redactedText, /\[REDACTED]/)
  assert.equal(snapshot.privacy.autoUpload, false)
  assert.equal(snapshot.privacy.fullHistoryPersisted, false)
})

test('terminal transcript support report is reviewable and local-only', () => {
  const snapshot = collectTerminalTranscriptAuditSnapshot([
    {
      agentId: 'agent-a',
      displayName: 'cx-test-alpha',
      roles: ['dev'],
      status: 'live',
      tmuxSessionName: 'tns-codorq-ws',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    }
  ], {
    workspaceId: 'ws',
    generatedAt: '2026-01-01T00:00:00.000Z'
  }, () => ({ status: 0, stdout: 'api_key=secret-value', stderr: '' }))

  const report = renderTerminalTranscriptSupportReport(snapshot)
  assert.match(report, /^# Codorq Terminal Transcript Support Report/m)
  assert.match(report, /Review this file before sharing\. Nothing was uploaded automatically\./)
  assert.match(report, /Full history persisted: no/)
  assert.doesNotMatch(report, /secret-value/)
  assert.match(report, /\[REDACTED]/)
})

test('terminal transcript audit creates predefined analysis task and avoids subject agent when possible', async () => {
  const db = await createTestMemoryDb()
  const runner: TmuxRunner = (args) => {
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: 'Working forever\napi_key=secret-value', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, { namespace: 'work', tmuxRunner: runner } as any)
  await service.init()
  await service.upsertWorkspaceAsync({ id: 'ws-audit', title: 'Audit Workspace', paths: ['/tmp/ws-audit'] })
  await service.upsertCapabilityEntryAsync({ family: 'codex', model: 'subject-model', capabilityTier: 5 })
  await service.upsertCapabilityEntryAsync({ family: 'codex', model: 'analyzer-model', capabilityTier: 5 })

  const subject = await service.registerAgentInstance({
    workspaceId: 'ws-audit',
    family: 'codex',
    roles: ['dev'],
    model: 'subject-model',
    metadata: { displayName: 'cx-audit-subject' }
  })
  const analyzer = await service.registerAgentInstance({
    workspaceId: 'ws-audit',
    family: 'codex',
    roles: ['dev'],
    model: 'analyzer-model',
    metadata: { displayName: 'cx-audit-analyzer' }
  })
  await service.createTerminalBinding({
    workspaceId: 'ws-audit',
    agentId: subject.id,
    tmuxSessionName: 'tns-codorq-ws-audit',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1,
    paneTitle: 'cx-audit-subject dev'
  })
  await service.createTerminalBinding({
    workspaceId: 'ws-audit',
    agentId: analyzer.id,
    tmuxSessionName: 'tns-codorq-ws-audit',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 2,
    paneTitle: 'cx-audit-analyzer dev'
  })

  const result = await service.createTerminalTranscriptAuditAsync({
    workspaceId: 'ws-audit',
    targetAgentId: subject.id,
    lookbackMinutes: 10,
    maxLinesPerPane: 20,
    maxBytesPerPane: 4000
  })

  assert.ok(result.task)
  assert.equal(result.task?.status, 'ready')
  assert.equal(result.task?.complexity, 4)
  assert.equal(result.task?.metadata?.assignedAgentId, analyzer.id)
  assert.equal(result.task?.metadata?.kind, 'terminal_transcript_analysis')
  assert.deepEqual(result.task?.metadata?.requiredRoles, ['dev'])
  const audit = result.task?.metadata?.terminalTranscriptAudit as any
  assert.equal(audit.selectedAnalyzerAgentId, analyzer.id)
  assert.deepEqual(audit.subjectAgentIds, [subject.id])
  assert.doesNotMatch(JSON.stringify(audit.snapshot), /secret-value/)
  assert.match(JSON.stringify(audit.snapshot), /\[REDACTED]/)

  await db.close()
})

test('terminal transcript audit leaves analysis task unassigned when no capable live dev exists', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    tmuxRunner: (args: ReadonlyArray<string>) => args[0] === 'capture-pane'
      ? { status: 0, stdout: 'stuck output', stderr: '' }
      : { status: 0, stdout: '', stderr: '' }
  } as any)
  await service.init()
  await service.upsertWorkspaceAsync({ id: 'ws-audit-low-tier', title: 'Audit Low Tier', paths: ['/tmp/ws-audit-low-tier'] })
  await service.upsertCapabilityEntryAsync({ family: 'codex', model: 'low-model', capabilityTier: 2 })

  const lowTier = await service.registerAgentInstance({
    workspaceId: 'ws-audit-low-tier',
    family: 'codex',
    roles: ['dev'],
    model: 'low-model'
  })
  await service.createTerminalBinding({
    workspaceId: 'ws-audit-low-tier',
    agentId: lowTier.id,
    tmuxSessionName: 'tns-codorq-ws-audit-low',
    tmuxWindowIndex: 0,
    tmuxPaneIndex: 1
  })

  const result = await service.createTerminalTranscriptAuditAsync({
    workspaceId: 'ws-audit-low-tier',
    targetAgentId: lowTier.id
  })

  assert.ok(result.task)
  assert.equal(result.selectedAnalyzerAgentId, undefined)
  assert.equal(result.task?.metadata?.assignedAgentId, undefined)
  const audit = result.task?.metadata?.terminalTranscriptAudit as any
  assert.equal(audit.selectedAnalyzerAgentId, undefined)
  assert.match(audit.routingPolicy, /Leave unassigned/)

  await db.close()
})
