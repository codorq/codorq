import { after } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../../src/core/service.js'
import { createTestMemoryDb } from './memory-db.js'
import { claudeComposerCapture, createPaneCaptureStub } from './pane-capture-stub.js'
import type { SemanticRuntimeConfig } from '../../src/semantic/provider.js'
import { providerProcessFixture } from './provider-process-fixture.js'

export const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000
}
export const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
export const NAG = 'executable backlog depleted: 1 idle non-lead agent(s)'
export const HOLD = { action: 'compact', pct: 84, threshold: 75, reason: 'soft_threshold', hard: false }

// Without an explicit dataDir the service mirrors tasks under the real ~/.codorq (task 453939ce).
// Each fixture service gets its own directory under one run directory in TMPDIR. The directories
// are kept: fire-and-forget wake flushes have no drain to await, so deleting them could race a
// late write. Closing every service after the suite still stops its timers and lead wakes.
let fixtureRunDir: string | undefined
const fixtureServices: MemoryService[] = []
after(async () => {
  for (const service of fixtureServices) await service.close()
})

// A Claude routine wake is verified when it is delivered (task 4965d4c5), so it never becomes an
// 'inserted' attempt. Tests of the inserted-attempt lifecycle (recipient ACK, stale recovery) run
// with a Codex lead, where that lifecycle still exists.
export type LeadFamily = 'claude' | 'codex'

export async function newService(options: { livePane?: boolean; wakeIdleIntervalMs?: number; leadFamily?: LeadFamily } = {}) {
  const leadFamily = options.leadFamily ?? 'claude'
  fixtureRunDir ??= mkdtempSync(join(tmpdir(), 'codorq-lead-wake-cadence-'))
  const dataDir = mkdtempSync(join(fixtureRunDir, 'service-'))
  const calls: string[][] = []
  const pane: { busy: boolean; input: boolean; visibleIdle?: boolean; leadBusy?: boolean; leadInput?: boolean } = { busy: false, input: false }
  const server: { socketPath?: string; startedAtSec?: number } = {}
  const isLeadPane = (target: string) => target.includes('rfd-lead') || target === '%920001'
  const isClaudePane = (target: string) => leadFamily === 'claude' && isLeadPane(target)
  const capturePane = createPaneCaptureStub({ claudeTargets: isClaudePane, codexTurnEvidence: leadFamily === 'codex', codexTurnFinishes: true })
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture([{ id: '%920001', session: 'tns-codorq-rfd-lead', family: leadFamily, index: 1 }, { id: '%920002', session: 'tns-codorq-rfd-dev', family: 'codex', index: 2 }])
  const service = new MemoryService(db, {
    redactSensitive: false, namespace: 'work', policy: 'default', sensitivity: 'private', semantic: semanticDisabled, dataDir,
    wakeLeadDebounceMs: 0, wakeAckTimeoutMs: 1, wakeLeadFloorMs: 120_000, wakeLeadCooldownMs: 120_000, workConservationGraceMs: 3_600_000,
    wakeIdleIntervalMs: options.wakeIdleIntervalMs,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      calls.push([...args])
      const target = args[args.indexOf('-t') + 1] || ''
      const paneBusy = target.includes('rfd-lead') && pane.leadBusy !== undefined ? pane.leadBusy : pane.busy
      const paneInput = target.includes('rfd-lead') && pane.leadInput !== undefined ? pane.leadInput : pane.input
      if (server.socketPath && args[0] === 'display-message' && args.includes('#{socket_path}')) return { status: 0, stdout: `${server.socketPath}\n`, stderr: '' }
      if (server.startedAtSec && args[0] === 'list-sessions' && args.includes('#{start_time}')) return { status: 0, stdout: `${server.startedAtSec}\n`, stderr: '' }
      const promptAlreadyPasted = calls.some(call => call[0] === 'paste-buffer' && call[call.indexOf('-t') + 1] === target)
      if (args[0] === 'capture-pane' && paneBusy) return { status: 0, stdout: isClaudePane(target) ? claudeComposerCapture(['❯ '], ['✳ Thinking…']) : '✳ Thinking…\n❯ \n', stderr: '' }
      if (args[0] === 'capture-pane' && paneInput) return { status: 0, stdout: isClaudePane(target) ? claudeComposerCapture(['❯ operator draft']) : '❯ operator draft\n', stderr: '' }
      if (args[0] === 'capture-pane' && pane.visibleIdle && target.includes('rfd-dev')) return { status: 0, stdout: '❯ \n', stderr: '' }
      if (args[0] === 'capture-pane' && pane.visibleIdle && target.includes('rfd-lead') && !promptAlreadyPasted) return { status: 0, stdout: isClaudePane(target) ? claudeComposerCapture() : '› \n', stderr: '' }
      if (options.livePane || provider.starting) {
        const evidence = provider.evidence(args)
        if (evidence) return evidence
      }
      if (options.livePane && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        const target = args[args.indexOf('-t') + 1] || ''
        return { status: 0, stdout: target.includes('rfd-dev') ? 'codex\n' : `${leadFamily}\n`, stderr: '' }
      }
      if (options.livePane && args[0] === 'list-panes') {
        return {
          status: 0,
          stdout: `%920001\ttns-codorq-rfd-lead\t0\t1\tlead pane\t/tmp/ws-rfd\t${leadFamily}\n` + '%920002\ttns-codorq-rfd-dev\t0\t2\tdev pane\t/tmp/ws-rfd\tcodex\n',
          stderr: ''
        }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  fixtureServices.push(service)
  provider.bindStartup(service)
  return { db, service, calls, pane, server, provider, dataDir }
}

export async function setup(wsId: string, options: { livePane?: boolean; wakeIdleIntervalMs?: number; leadFamily?: LeadFamily } = {}) {
  const { db, service, calls, pane, server, provider, dataDir } = await newService(options)
  service.upsertWorkspace({ id: wsId, title: wsId, paths: [`/tmp/${wsId}`] })
  const lead = await service.registerAgentInstance({ workspaceId: wsId, family: options.leadFamily ?? 'claude', roles: ['lead'], sessionId: 'sess-lead' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-rfd-lead', primaryWindowIndex: 0, primaryPaneId: '%920001' })
  await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead', tmuxSessionName: 'tns-codorq-rfd-lead', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-dev' })
  await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev', tmuxSessionName: 'tns-codorq-rfd-dev', primaryWindowIndex: 0, primaryPaneId: '%920002' })
  await service.createTerminalBinding({ workspaceId: wsId, agentId: dev.id, sessionId: 'sess-dev', tmuxSessionName: 'tns-codorq-rfd-dev', tmuxWindowIndex: 0, tmuxPaneIndex: 2 })
  // Idle but live, so an accepted wake injects instead of only recording attention.
  const old = new Date(Date.now() - 180_000).toISOString()
  for (const table of ['terminal_bindings', 'sessions']) {
    db.raw().prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(old, old, lead.id)
  }
  db.raw().prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(lead.id)
  const key = `${wsId}::${lead.id}`
  const s = service as any
  const flush = async () => { await s.flushLeadWakeAsync(wsId, [NAG]); await tick() }
  const outcome = () => s.leadWakeLastDecision.get(key)?.outcome as string | undefined
  const rows = (needle: string) => service.listChannelHistory(`workspace/${wsId}/scheduler`, 200)
    .filter((row) => typeof row.message === 'string' && row.message.includes(needle)).length
  const hold = () => s.contextProtectionHolds.set(lead.id, { ...HOLD, refreshedAtMs: Date.now() })
  const release = () => s.contextProtectionHolds.delete(lead.id)
  return { db, service, s, lead, dev, key, flush, outcome, rows, hold, release, calls, pane, server, provider, dataDir }
}

export function workAt(t: Awaited<ReturnType<typeof setup>>, at: number) {
  t.db.raw().prepare("UPDATE agent_instances SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.lastWorkActivityAt', ?) WHERE id = ?").run(new Date(at).toISOString(), t.lead.id)
  t.s.invalidateCaches(t.lead.workspaceId)
}

export async function heartbeat(t: Awaited<ReturnType<typeof setup>>) {
  await t.service.heartbeatRuntimeSessionAsync({ agentId: t.lead.id, sessionId: 'sess-lead' })
}

export const enters = (t: Awaited<ReturnType<typeof setup>>) => t.calls.filter(c => c[0] === 'send-keys' && (c.includes('Enter') || c.includes('C-m'))).length

export function expiryNotices(t: Awaited<ReturnType<typeof setup>>) {
  return t.service.listChannelHistory(`workspace/${t.lead.workspaceId}/human`, 50)
    .filter(row => (row.metadata as Record<string, unknown> | undefined)?.kind === 'lead_wake_redelivery_unacknowledged')
}

export async function send(t: Awaited<ReturnType<typeof setup>>, service: MemoryService, fingerprint: string, extra: Record<string, unknown> = {}) {
  const binding = await service.getTerminalBinding(t.lead.id, t.lead.workspaceId)
  return (service as any).sendWakeToBindingAsync({ workspaceId: t.lead.workspaceId, agent: t.lead, binding,
    target: 'tns-codorq-rfd-lead:0.1', taskId: 'workspace-event', title: 'Current lead attention',
    reason: 'lead_event', leadAttention: true, contentDedupedByCaller: true,
    routineLeadFingerprint: fingerprint, ...extra })
}
