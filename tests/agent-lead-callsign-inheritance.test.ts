import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import {
  isLeadReservedCallsign,
  seedReclaimedOperatorCallsignHint
} from '../src/core/register-identity-helpers.js'
import type { AgentInstanceRecord } from '../src/core/agents-service.js'

const TTL = 30 * 60 * 1000

type FixturePane = { paneId: string; session: string; window: number; pane: number; title?: string }

// The pane title is the stale evidence under test, so the suite keeps its own rows (a declared
// fixture row would replace the title) and takes only the provider process columns from the fixture.
function paneRunner(panes: FixturePane[], provider: ReturnType<typeof providerProcessFixture>) {
  const panePid = (paneId: string) => provider.evidence(['display-message', '-p', '-t', paneId, '#{pane_pid}'])?.stdout ?? ''
  return (args: string[]) => {
    if (args[0] === 'list-panes') {
      const stdout = panes
        .map((p) => `${p.paneId}\t${p.session}\t${p.window}\t${p.pane}\t${p.title || ''}\t/tmp/ws\tclaude\t${panePid(p.paneId)}\t0`)
        .join('\n')
      return { status: 0, stdout, stderr: '' }
    }
    return provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  }
}

async function newService(panes: FixturePane[]) {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture(panes.map((p) => ({ id: p.paneId, session: p.session, window: p.window, index: p.pane, family: 'claude' })))
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: '/tmp/codorq-lead-callsign-inheritance',
    agentHeartbeatTtlMs: TTL,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: paneRunner(panes, provider)
  } as any)
  return { db, service }
}

function identityValues(agent: AgentInstanceRecord): string[] {
  const metadata = agent.metadata || {}
  return [
    agent.displayName,
    agent.logicalName,
    agent.operatorLabel,
    String(metadata.displayName ?? ''),
    String(metadata.logicalDisplayName ?? ''),
    String(metadata.operatorLabel ?? ''),
    String(metadata.operatorCallsign ?? '')
  ].filter(Boolean)
}

// Task 66175a00: after a machine restart the pane that used to run the lead is picked up by a
// dev/reviewer agent. With the workspace lead MISSING, guards keyed on a live lead stay quiet, so
// the agent must not persist the stale `<prefix>-lead.<n>` title as its own durable label.
test('a non-lead agent does not inherit a lead callsign from a stale pane title with no live lead', async () => {
  const { db, service } = await newService([
    { paneId: '%900011', session: 'tns-orb2', window: 1, pane: 3, title: 'cl-orb2-lead.17 DRQ' }
  ])
  try {
    const workspaceId = 'orb2'
    service.upsertWorkspace({ id: workspaceId, title: 'ORB2', paths: ['/tmp/orb2'] })

    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer']
    })
    const ownLabel = agent.operatorLabel
    assert.equal(agent.isLead, false)
    assert.ok(!isLeadReservedCallsign(ownLabel), `allocated callsign must not be lead-reserved: ${ownLabel}`)

    const workspace = (await service.listWorkspacesAsync()).find((ws) => ws.id === workspaceId)
    assert.ok(!workspace?.leadAgentId, 'the incident had no workspace lead; that is the point of the fixture')

    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'orb2-restart-1',
      primaryPaneId: '%900011',
      tmuxSessionName: 'tns-orb2',
      tmuxWindowIndex: 1
    })
    const binding = await service.ensureTerminalBindingFromPaneEvidenceAsync({
      workspaceId,
      agentId: agent.id,
      sessionId: 'orb2-restart-1',
      primaryPaneId: '%900011',
      tmuxSessionName: 'tns-orb2',
      tmuxWindowIndex: 1
    })
    assert.ok(binding && binding.status === 'live', 'the pane must actually bind, or the guard is untested')

    const afterBind = await service.getAgentInstanceByIdAsync(agent.id)
    assert.ok(afterBind)
    for (const value of identityValues(afterBind!)) {
      assert.ok(
        !isLeadReservedCallsign(value),
        `durable identity must stay unpolluted, found lead-reserved label: ${value}`
      )
    }
    assert.equal(afterBind!.operatorLabel, ownLabel)
    assert.equal(afterBind!.displayName, agent.displayName)
    assert.equal(afterBind!.isLead, false)
    assert.deepEqual([...afterBind!.roles].sort(), ['dev', 'reviewer'])
  } finally {
    await db.close()
  }
})

// AC3: the four identity fields must survive a restart on the same pane unchanged. A rebind is
// the moment the pane title is re-read, so it is the moment a stale title could win.
test('displayName, logicalName, logicalDisplayName and operatorLabel stay canonical across a restart rebind', async () => {
  const { db, service } = await newService([
    { paneId: '%900011', session: 'tns-orb2', window: 1, pane: 3, title: 'cl-orb2-lead.17 DRQ' }
  ])
  try {
    const workspaceId = 'orb2'
    service.upsertWorkspace({ id: workspaceId, title: 'ORB2', paths: ['/tmp/orb2'] })

    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'claude',
      roles: ['dev', 'reviewer']
    })
    const before = await service.getAgentInstanceByIdAsync(agent.id)
    assert.ok(before)

    for (const sessionId of ['orb2-restart-1', 'orb2-restart-2']) {
      await service.startRuntimeSessionAsync({
        workspaceId,
        agentId: agent.id,
        sessionId,
        primaryPaneId: '%900011',
        tmuxSessionName: 'tns-orb2',
        tmuxWindowIndex: 1
      })
      await service.ensureTerminalBindingFromPaneEvidenceAsync({
        workspaceId,
        agentId: agent.id,
        sessionId,
        primaryPaneId: '%900011',
        tmuxSessionName: 'tns-orb2',
        tmuxWindowIndex: 1
      })
    }

    const after = await service.getAgentInstanceByIdAsync(agent.id)
    assert.ok(after)
    assert.equal(after!.displayName, before!.displayName)
    assert.equal(after!.logicalName, before!.logicalName)
    assert.equal(after!.operatorLabel, before!.operatorLabel)
    assert.equal(
      String((after!.metadata || {}).logicalDisplayName ?? ''),
      String((before!.metadata || {}).logicalDisplayName ?? '')
    )
  } finally {
    await db.close()
  }
})

// The other half of AC2: warm-start metadata. A reclaimed record carrying the lead's callsign
// must not seed it back onto an agent that is not registering as lead — the same rule
// resolveRegisterRoles already applies to the lead ROLE (finding a090ca0e).
test('a warm reclaim does not seed a lead callsign hint onto a non-lead registration', () => {
  const reclaimed = {
    metadata: { operatorCallsign: 'cl-orb2-lead.17' }
  } as unknown as AgentInstanceRecord

  const nonLead: Record<string, unknown> = {}
  seedReclaimedOperatorCallsignHint(nonLead, reclaimed, false)
  assert.equal(nonLead.operatorCallsign, undefined, 'unseeded hint falls through to slot allocation')

  const asLead: Record<string, unknown> = {}
  seedReclaimedOperatorCallsignHint(asLead, reclaimed, true)
  assert.equal(asLead.operatorCallsign, 'cl-orb2-lead.17', 'a genuine lead re-registration keeps its callsign')

  // Callsign stickiness (task 78cb6e59) is unchanged for every ordinary label.
  const ordinary: Record<string, unknown> = {}
  seedReclaimedOperatorCallsignHint(
    ordinary,
    { metadata: { operatorCallsign: 'cl-orb2-gamma' } } as unknown as AgentInstanceRecord,
    false
  )
  assert.equal(ordinary.operatorCallsign, 'cl-orb2-gamma')
})

test('isLeadReservedCallsign matches the lead callsign shapes and nothing else', () => {
  for (const label of ['cl-orb2-lead', 'cl-orb2-lead.17', 'cx-codorq-lead', 'CL-ORB2-LEAD.2']) {
    assert.equal(isLeadReservedCallsign(label), true, label)
  }
  for (const label of ['cl-orb2-gamma', 'cl-orb2-leader', 'cl-lead-alpha', 'cl-orb2-lead.x', '', undefined]) {
    assert.equal(isLeadReservedCallsign(label), false, String(label))
  }
})
