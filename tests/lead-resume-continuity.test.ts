import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'
import { sameSessionLeadResumeState } from '../src/core/lead-continuity.js'

// Task ee65963c, the 19:17Z sequence: the lead's Claude Code session was resumed in its own pane.
// SessionEnd of the old process unregistered the lead (clearing the workspace lock), then the
// resume's SessionStart reclaimed the same row with the hook's fallback 'dev' role, so the former
// lead came back as a dev worker, isLead=false, and the scheduler routed dev work to it.

async function leadThatExited(extraClears = 0) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot() } as any)
  await service.upsertWorkspaceAsync({ id: 'ws-lead', title: 'Lead', paths: ['/tmp/ws-lead'] })
  service.upsertSession({ id: 'sess-lead', agent: 'claude' })
  const lead = await service.registerAgentInstance({ workspaceId: 'ws-lead', family: 'claude', roles: ['lead', 'reviewer'], sessionId: 'sess-lead' })
  await service.setWorkspaceLeadAsync({ workspaceId: 'ws-lead', agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
  // Closing and end may both unregister; the second call is intentionally idempotent.
  service.unregisterAgentInstance(lead.id, 'exit')
  service.unregisterAgentInstance(lead.id, 'exit')
  // Explicit lead clears are distinct operator actions, not duplicate unregister effects.
  for (let i = 0; i < extraClears; i++) await service.setWorkspaceLeadAsync({ workspaceId: 'ws-lead', agentId: null, actorAgentId: lead.id })
  const cleared = await service.getWorkspaceByIdAsync('ws-lead')
  assert.equal(cleared?.leadState, 'missing', 'precondition: the exit released the lock')
  return { db, service, lead }
}

// What claude-session-start.sh registers for source=resume: the hook's fallback role, same session.
function resumeRegistration(sessionId = 'sess-lead', sessionStartSource = 'resume') {
  return { workspaceId: 'ws-lead', family: 'claude' as const, roles: ['dev' as const], sessionId, metadata: { sessionStartSource } }
}

test('a resumed lead session gets its own identity, roles and locked lead back', async () => {
  const { db, service, lead } = await leadThatExited()
  try {
    const resumed = await service.registerAgentInstance(resumeRegistration())
    assert.equal(resumed.id, lead.id)
    assert.deepEqual(resumed.roles, ['lead', 'reviewer'], 'previous roles, not the fallback dev role')
    assert.equal(resumed.isLead, true)
    const ws = await service.getWorkspaceByIdAsync('ws-lead')
    assert.equal(ws?.leadAgentId, lead.id)
    assert.equal(ws?.leadState, 'locked')
  } finally {
    await db.close()
  }
})

test('explicit repeated lead clears remain missing and do not restore the old lock', async () => {
  const { db, service, lead } = await leadThatExited(4)
  try {
    const transitions = service.listLeadTransitions('ws-lead', 20)
    assert.equal(transitions.filter((t) => t.trigger === 'cleared' && t.prevLeadState === 'missing').length, 4, 'the lead-clear API records each explicit missing -> missing clear')
    const resumed = await service.registerAgentInstance(resumeRegistration())
    assert.equal(resumed.isLead, false, 'explicit lead removal cannot be undone by a resume')
    assert.equal((await service.getWorkspaceByIdAsync('ws-lead'))?.leadState, 'missing')
  } finally {
    await db.close()
  }
})

test('duplicate unregister is silent and still permits the same clean-exit lead to resume', async () => {
  const { db, service, lead } = await leadThatExited()
  try {
    const transitions = service.listLeadTransitions('ws-lead', 20)
    const retired = await service.getAgentInstanceByIdAsync(lead.id)
    service.unregisterAgentInstance(lead.id, 'exit')
    assert.deepEqual(service.listLeadTransitions('ws-lead', 20), transitions)
    assert.deepEqual(await service.getAgentInstanceByIdAsync(lead.id), retired)
    const resumed = await service.registerAgentInstance(resumeRegistration())
    assert.equal(resumed.id, lead.id)
    assert.equal(resumed.isLead, true)
    assert.deepEqual(resumed.roles, ['lead', 'reviewer'])
    assert.equal((await service.getWorkspaceByIdAsync('ws-lead'))?.leadState, 'locked')
  } finally { await db.close() }
})

test('a fresh startup of an exited lead session does not resurrect lead (a090ca0e)', async () => {
  const { db, service, lead } = await leadThatExited()
  try {
    const started = await service.registerAgentInstance(resumeRegistration('sess-lead', 'startup'))
    assert.equal(started.id, lead.id)
    assert.equal(started.isLead, false)
    assert.equal(started.roles.includes('lead'), false)
    assert.equal((await service.getWorkspaceByIdAsync('ws-lead'))?.leadState, 'missing')
  } finally {
    await db.close()
  }
})

test('a resume never takes back a lead lock another agent claimed in the meantime', async () => {
  const { db, service, lead } = await leadThatExited()
  try {
    service.upsertSession({ id: 'sess-new-lead', agent: 'codex' })
    const successor = await service.registerAgentInstance({ workspaceId: 'ws-lead', family: 'codex', roles: ['lead'], sessionId: 'sess-new-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: 'ws-lead', agentId: successor.id, actorAgentId: successor.id, trigger: 'manual', leadState: 'locked', operatorOverride: true })

    const resumed = await service.registerAgentInstance(resumeRegistration())
    assert.equal(resumed.id, lead.id)
    assert.equal(resumed.isLead, false)
    const ws = await service.getWorkspaceByIdAsync('ws-lead')
    assert.equal(ws?.leadAgentId, successor.id)
    assert.equal(ws?.leadState, 'locked')
  } finally {
    await db.close()
  }
})

test('a resume under a different session id is not treated as the lead coming back', async () => {
  const { db, service, lead } = await leadThatExited()
  try {
    service.upsertSession({ id: 'sess-other', agent: 'claude' })
    const other = await service.registerAgentInstance({ ...resumeRegistration('sess-other'), metadata: { sessionStartSource: 'resume', warmStartFrom: lead.id } })
    assert.equal(other.isLead, false)
    assert.equal((await service.getWorkspaceByIdAsync('ws-lead'))?.leadState, 'missing')
  } finally {
    await db.close()
  }
})

test('the SessionStart presence hook tells registration that the session was resumed', async () => {
  const { readFileSync } = await import('node:fs')
  const presence = readFileSync(new URL('../scripts/session-channel-presence.mjs', import.meta.url), 'utf8')
  assert.match(presence, /if \(sessionSource === 'resume'\) \{\s*registerArgs\.push\('--session-source', 'resume'\)/)
})

test('the restore reads the clear that released the lock and stops at any other lead change', () => {
  const resume = (recentLeadTransitions: Parameters<typeof sameSessionLeadResumeState>[0]['recentLeadTransitions']) => sameSessionLeadResumeState({
    sessionStartSource: 'resume',
    sessionId: 'sess-lead',
    reclaimed: { id: 'lead-1', sessionId: 'sess-lead', status: 'expired', exitReason: 'exit', isLead: true },
    workspaceLeadAgentId: null,
    workspaceLeadState: 'missing',
    hasOtherActiveLead: false,
    recentLeadTransitions
  })
  const repeat = { trigger: 'cleared', prevLeadAgentId: 'lead-1', prevLeadState: 'missing', newLeadAgentId: null }
  const release = { trigger: 'cleared', prevLeadAgentId: 'lead-1', prevLeadState: 'locked', newLeadAgentId: null }
  assert.equal(resume([repeat, repeat, release]), 'locked')
  assert.equal(resume([repeat, { ...release, prevLeadState: 'provisional' }]), 'provisional')
  // Someone else held lead in between: not this session's own lock any more.
  assert.equal(resume([repeat, { trigger: 'claimed', prevLeadAgentId: null, prevLeadState: 'missing', newLeadAgentId: 'lead-2' }, release]), null)
  assert.equal(resume([{ ...repeat, prevLeadAgentId: 'lead-2' }, release]), null)
  assert.equal(resume([]), null)
})

// Integration of 136b2a3b with ee65963c (task 714c7c74): the startup hook can also pass
// --replace-roles with the exported roles. A same-session lead resume still restores the lead's
// own roles, because replacing them there is the demotion ee65963c removed; a non-lead reclaim
// still takes the exported roles.
test('a resumed lead keeps its roles even when the hook asks to replace them', async () => {
  const { db, service, lead } = await leadThatExited()
  try {
    const resumed = await service.registerAgentInstance({ ...resumeRegistration(), replaceRoles: true })
    assert.equal(resumed.id, lead.id)
    assert.deepEqual(resumed.roles, ['lead', 'reviewer'])
    assert.equal(resumed.isLead, true)
  } finally {
    await db.close()
  }
})

test('replace-roles still replaces the roles of a reclaimed non-lead identity', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, { namespace: 'work', dataDir: testFixtureRoot() } as any)
  try {
    await service.upsertWorkspaceAsync({ id: 'ws-worker', title: 'Worker', paths: ['/tmp/ws-worker'] })
    service.upsertSession({ id: 'sess-worker', agent: 'claude' })
    const worker = await service.registerAgentInstance({ workspaceId: 'ws-worker', family: 'claude', roles: ['dev', 'reviewer'], sessionId: 'sess-worker' })
    service.unregisterAgentInstance(worker.id, 'exit')
    const resumed = await service.registerAgentInstance({ workspaceId: 'ws-worker', family: 'claude', roles: ['docs_dev'], sessionId: 'sess-worker', replaceRoles: true, metadata: { sessionStartSource: 'resume' } })
    assert.equal(resumed.id, worker.id)
    assert.deepEqual(resumed.roles, ['docs_dev'])
  } finally {
    await db.close()
  }
})
