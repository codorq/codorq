import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createApprovalRequest, resolveApprovalRequest, type ApprovalsDeps } from '../src/core/approvals.js'
import { MemoryService } from '../src/core/service.js'
import {
  readRetentionDecision, readRetentionPayload, readRetentionPending,
  retentionPayloadDigest, RETENTION_ATTESTATION_REQUEST, SHARED_SOURCE_CUSTODY_MODE
} from '../src/core/retention-attestation.js'
import { taskIntegrationPlan } from '../src/core/integration-plan.js'
import { retainedSourceProblems, sharedRetentionGit } from '../src/core/retained-source.js'
import { checkSharedRetentionSqlite } from '../src/core/shared-retained-source.js'
import { createTestMemoryDbWithConfig } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

test('shared retention changes Git executables only when the lazy-fetch guard is unsupported', () => {
  const repo = '/fixture/repo'
  const args = ['cat-file', '-t', 'fixture-tree']
  const unsupported = { status: 129, stdout: '', stderr: 'unknown option: --no-lazy-fetch\nusage: git' }
  const missingObject = { status: 128, stdout: 'unusable', stderr: 'fatal: missing object' }
  const supported = { status: 0, stdout: 'tree\n', stderr: '' }
  const unavailable = { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn failed'), { code: 'ENOENT' }) }
  for (const { first, second, executables, expected } of [
    { first: supported, second: supported, executables: ['git'], expected: { status: 0, stdout: 'tree\n' } },
    { first: missingObject, second: supported, executables: ['git'], expected: { status: 128, stdout: '' } },
    { first: unsupported, second: supported, executables: ['git', '/usr/bin/git'], expected: { status: 0, stdout: 'tree\n' } },
    { first: unsupported, second: missingObject, executables: ['git', '/usr/bin/git'], expected: { status: 128, stdout: '' } },
    { first: unsupported, second: unsupported, executables: ['git', '/usr/bin/git'],
      expected: { status: 129, stdout: '', lazyFetchGuardUnavailable: true } },
    { first: unsupported, second: unavailable, executables: ['git', '/usr/bin/git'],
      expected: { status: -1, stdout: '', lazyFetchGuardUnavailable: true } }
  ]) {
    const invocations: string[] = []
    const result = sharedRetentionGit(repo, args, (file, command, options) => {
      invocations.push(file)
      assert.deepEqual(command, [
        '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch', '-C', repo,
        '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args
      ])
      assert.deepEqual(Object.entries(options.env ?? {}).filter(([name]) => name.startsWith('GIT_')), [
        ['GIT_GRAFT_FILE', '/dev/null']
      ])
      assert.equal(options.env?.LC_ALL, 'C')
      assert.equal(options.timeout, 10_000)
      return file === 'git' ? first : second
    })
    assert.deepEqual(result, expected)
    assert.deepEqual(invocations, executables)
  }
})

test('shared retention requires authenticated decisions and rechecks the original delivery before close', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codorq-shared-retention-')))
  let closeDb: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await closeDb?.() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const repo = join(root, 'repo')
  const source = join(repo, '.worktrees', 'original-owner', 'combined', 'source')
  const evidence = join(repo, '.evidence')
  const branch = 'composition/fixture'
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args
  ], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
    }
  }).trim()
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'target')
  const target = { taskId: 'target', commit: git(repo, 'rev-parse', 'HEAD'), tree: git(repo, 'rev-parse', 'HEAD^{tree}'), qaResultId: 'qa-target' }
  git(repo, 'update-ref', 'refs/remotes/origin/main', target.commit)
  mkdirSync(join(source, '..'), { recursive: true })
  git(repo, 'worktree', 'add', '-q', '-b', branch, source)
  writeFileSync(join(source, 'fixture.txt'), 'peer content')
  git(source, 'add', 'fixture.txt')
  git(source, 'commit', '-q', '-m', 'peer')
  const peer = { taskId: 'peer', commit: git(source, 'rev-parse', 'HEAD'), tree: git(source, 'rev-parse', 'HEAD^{tree}'), qaResultId: 'qa-peer' }
  git(source, 'commit', '-q', '--allow-empty', '-m', 'advanced head')
  const observedHead = git(source, 'rev-parse', 'HEAD')
  const observedTree = git(source, 'rev-parse', 'HEAD^{tree}')
  mkdirSync(evidence)
  const artifactText = { peer: 'retained peer review bytes', target: 'retained target review bytes' }
  const artifacts = Object.entries(artifactText).map(([taskId, body]) => {
    const path = `${taskId}.json`
    writeFileSync(join(evidence, path), body)
    return { taskId, path, sha256: retentionPayloadDigest(body) }
  })

  const { db } = await createTestMemoryDbWithConfig({ dbEngine: 'sqlite', dataDir: join(root, 'runtime') })
  closeDb = () => db.close()
  const sqlite = db.getAdapter().requireSqlite()
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work', dataDir: join(root, 'runtime'), schedulerDisabled: true, autoContinueDisabled: true,
    agentWorktree: { enabled: false, baseDir: join(root, 'legacy') }
  }))
  const workspaceId = 'codorq-runtime'
  const listId = `work::workspace-${workspaceId}`
  const actors = { requester: 'requester', reviewer: 'reviewer', lead: 'lead', owner: 'original-owner' }
  const now = new Date().toISOString()
  sqlite.prepare(`INSERT INTO workspaces
    (id, title, namespace, primary_path, lead_agent_id, lead_state, created_at, updated_at)
    VALUES (?, 'Fixture', 'work', ?, ?, 'active', ?, ?)`).run(workspaceId, repo, actors.lead, now, now)
  sqlite.prepare('INSERT INTO workspace_paths (workspace_id, path, ord) VALUES (?, ?, 0)').run(workspaceId, repo)
  assert.deepEqual((await service.getWorkspaceByIdAsync(workspaceId))?.paths, [repo])
  const insertAgent = sqlite.prepare(`INSERT INTO agent_instances
    (id, workspace_id, family, display_name, role_json, session_id, is_lead, registered_at, updated_at)
    VALUES (?, ?, 'codex', ?, ?, ?, ?, ?, ?)`)
  const requesterSession = 'fixture-requester-session'
  await service.upsertSessionAsync({ id: requesterSession, agent: 'codex', title: 'Fixture requester' })
  insertAgent.run(actors.requester, workspaceId, 'Fixture requester', '["dev"]', requesterSession, 0, now, now)
  insertAgent.run(actors.reviewer, workspaceId, 'Fixture reviewer', '["reviewer"]', null, 0, now, now)
  insertAgent.run(actors.lead, workspaceId, 'Fixture lead', '["lead"]', null, 1, now, now)
  insertAgent.run(actors.owner, workspaceId, 'Fixture author', '["dev"]', null, 0, now, now)
  sqlite.prepare(`INSERT INTO task_lists (id, title, created_at, updated_at) VALUES (?, 'Fixture', ?, ?)`).run(listId, now, now)
  const makeMetadata = (candidate: typeof target) => ({
    namespace: 'work', workspaceId, completionPolicy: 'git', worktreePath: source,
    lastImplementerAgentId: actors.owner, assignedAgentId: actors.owner,
    evidence: { commit: candidate.commit, branch, worktreePath: source },
    reviewedCandidate: { commit: candidate.commit, branch, approvedBy: 'prior-reviewer', approvedAt: now },
    acceptedCandidate: { commit: candidate.commit, branch, qaResultId: candidate.qaResultId, qaAgentId: 'fixture-qa', acceptedAt: now },
    integrationLane: { holderAgentId: actors.owner, candidateCommit: candidate.commit, claimedAt: now },
    deliveryPolicy: { requires: ['push'], targetRef: 'refs/heads/main' },
    deliveryReceipt: {
      candidate: { commit: candidate.commit, qaResultId: candidate.qaResultId },
      integration: { state: 'pushed', targetRef: 'refs/heads/main', targetCommit: target.commit, method: 'ancestor' },
      push: { state: 'verified', remote: 'origin', ref: 'refs/heads/main', oid: target.commit }
    }
  })
  const writeTask = sqlite.prepare(`INSERT INTO tasks (id, list_id, title, status, created_at, updated_at, metadata_json, last_mcp_session_id)
    VALUES (?, ?, ?, 'tested', ?, ?, ?, 'fixture')`)
  for (const candidate of [target, peer]) {
    writeTask.run(candidate.taskId, listId, candidate.taskId, now, now, JSON.stringify(makeMetadata(candidate)))
    sqlite.prepare(`INSERT INTO qa_results (id, workspace_id, task_id, agent_id, outcome, executed_checks_json, candidate_commit, created_at)
      VALUES (?, ?, ?, 'fixture-qa', 'pass', '[]', ?, ?)`).run(candidate.qaResultId, workspaceId, candidate.taskId, candidate.commit, now)
  }
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString()
  const payload = {
    version: 1, basis: 'independent_documentary_recovery', workspaceId, reviewerAgentId: actors.reviewer,
    expiresAt, target, peers: [peer], ownerAgentId: actors.owner, worktreePath: source, sourceBranch: branch, artifacts
  }
  const description = JSON.stringify(payload)
  assert.ok(readRetentionPayload(description))
  assert.equal(readRetentionPayload(description + ' '), null)
  assert.equal(readRetentionPayload(JSON.stringify({ ...payload, peers: [target] })), null)
  const digest = retentionPayloadDigest(description)
  const deps: ApprovalsDeps = {
    getAdapter: () => db.getAdapter(),
    getAgentInstanceByIdAsync: id => service.getAgentInstanceByIdAsync(id),
    updateAgentInstanceAsync: input => service.updateAgentInstanceAsync(input),
    getWorkspaceByIdAsync: id => service.getWorkspaceByIdAsync(id)
  }
  const request = { workspaceId, sessionId: requesterSession, agentId: actors.requester, requestType: RETENTION_ATTESTATION_REQUEST, description, expiresAt }
  const requesterContext = { actorAgentId: actors.requester, actorWorkspaceId: workspaceId, actorSessionId: requesterSession }
  const reviewerContext = { route: 'agent', actorAgentId: actors.reviewer, actorWorkspaceId: workspaceId } as const
  await assert.rejects(createApprovalRequest(deps, request), /authenticated requester/)
  await assert.rejects(createApprovalRequest(deps, { ...request, agentId: actors.reviewer }, requesterContext), /authenticated requester/)
  const expired = new Date(Date.now() - 1_000).toISOString()
  await assert.rejects(createApprovalRequest(deps, {
    ...request, expiresAt: expired, description: JSON.stringify({ ...payload, expiresAt: expired })
  }, requesterContext), /payload or expiry/)
  const approval = await createApprovalRequest(deps, request, requesterContext)
  const readApproval = () => sqlite.prepare('SELECT * FROM approvals WHERE id = ?').get(approval.id) as Record<string, unknown>
  const pending = readApproval().retention_attestation_json
  assert.equal(readRetentionPending(pending)?.requesterAgentId, actors.requester)
  const decision = { id: approval.id, status: 'approved', decidedBy: 'Fixture reviewer', metadata: { attestationDigest: digest } }
  const decide = () => resolveApprovalRequest(deps, decision, reviewerContext)
  await assert.rejects(resolveApprovalRequest(deps, decision, { route: 'operator_ui' }), /authenticated agent/)
  await assert.rejects(resolveApprovalRequest(deps, decision, { ...reviewerContext, actorAgentId: actors.requester }), /self_approval/)
  await assert.rejects(resolveApprovalRequest(deps, decision, { ...reviewerContext, actorWorkspaceId: 'foreign' }), /cross_workspace/)
  await assert.rejects(resolveApprovalRequest(deps, { ...decision, metadata: { attestationDigest: '0'.repeat(64) } }, reviewerContext), /exact payload digest/)
  sqlite.prepare('UPDATE approvals SET retention_attestation_json = NULL WHERE id = ?').run(approval.id)
  await assert.rejects(decide(), /pending request marker/)
  sqlite.prepare('UPDATE approvals SET retention_attestation_json = ? WHERE id = ?').run(pending, approval.id)
  sqlite.prepare('UPDATE agent_instances SET role_json = ? WHERE id = ?').run('["dev"]', actors.reviewer)
  await assert.rejects(decide(), /distinct authenticated reviewer/)
  sqlite.prepare('UPDATE agent_instances SET role_json = ? WHERE id = ?').run('["reviewer"]', actors.reviewer)
  const setTaskMeta = sqlite.prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?')
  const peerWithContributor = { ...makeMetadata(peer), implementerAgentId: actors.owner, lastImplementerAgentId: actors.reviewer }
  setTaskMeta.run(JSON.stringify({ ...makeMetadata(peer), sourceSodActors: { implementers: [actors.reviewer] } }), peer.taskId)
  await assert.rejects(decide(), /independent reviewer/)
  setTaskMeta.run(JSON.stringify(peerWithContributor), peer.taskId)
  await assert.rejects(decide(), /independent reviewer/)
  setTaskMeta.run(JSON.stringify(makeMetadata(peer)), peer.taskId)
  assert.equal(readApproval().status, 'pending')
  await decide()
  const stamped = readApproval().retention_attestation_json
  assert.equal(readRetentionDecision(stamped)?.reviewerAgentId, actors.reviewer)

  const historicPeer = {
    taskId: '9ee6d96b-129d-49fb-8920-b548a54edc67', commit: '634bf2cadc07c42d095705ad78d7b38cd637c047',
    tree: peer.tree, qaResultId: '2607cb49-95e5-487d-b69f-0e5c9484ceae'
  }
  const originalQa = 'codex-codorq-runtime-397'
  const otherContributor = 'codex-codorq-runtime-398'
  const historicMetadata = makeMetadata(historicPeer)
  const historicAcceptance = {
    ...historicMetadata.acceptedCandidate, qaAgentId: originalQa, independent: false,
    sodException: {
      taskId: historicPeer.taskId, workspaceId, stage: 'qa', agentId: originalQa, candidateCommit: historicPeer.commit,
      authorizedBy: actors.lead, authorizedAt: now, independent: false, reason: 'The original QA actor contributed source'
    }
  }
  writeTask.run(historicPeer.taskId, listId, 'Historic peer', now, now, JSON.stringify({
    ...historicMetadata, acceptedCandidate: historicAcceptance
  }))
  for (const reviewerAgentId of [originalQa, otherContributor, actors.reviewer]) {
    if (reviewerAgentId !== actors.reviewer) {
      insertAgent.run(reviewerAgentId, workspaceId, reviewerAgentId, '["reviewer"]', null, 0, now, now)
    }
    const historicDescription = JSON.stringify({
      ...payload, reviewerAgentId, peers: [historicPeer],
      artifacts: artifacts.map(artifact => artifact.taskId === peer.taskId ? { ...artifact, taskId: historicPeer.taskId } : artifact)
    })
    const historicApproval = await createApprovalRequest(deps, { ...request, description: historicDescription }, requesterContext)
    const historicDecision = resolveApprovalRequest(deps, {
      ...decision, id: historicApproval.id, metadata: { attestationDigest: retentionPayloadDigest(historicDescription) }
    }, { ...reviewerContext, actorAgentId: reviewerAgentId })
    if (reviewerAgentId === actors.reviewer) {
      await historicDecision
    } else {
      await assert.rejects(historicDecision, /independent reviewer/)
    }
  }
  const savedHistoricPeer = await service.getTaskDetailAsync(historicPeer.taskId)
  assert.deepEqual(savedHistoricPeer?.metadata?.acceptedCandidate, historicAcceptance)

  const cleanup = {
    state: 'retained', custodyMode: SHARED_SOURCE_CUSTODY_MODE, worktreePath: source,
    sourceCommit: target.commit, sourceBranch: branch, ownerAgentId: actors.owner,
    approvedBy: actors.lead, reason: 'Shared composition evidence', nextAction: 'Review custody after validation',
    attestationId: approval.id, attestationDigest: digest, observedHead, observedTree, observedAt: new Date().toISOString()
  }
  const leadService = service.withVerifiedActor(actors.lead)
  const update = (value: Record<string, unknown>, caller = leadService) => caller.updateTaskAsync({
    id: target.taskId, actorAgentId: actors.lead, metadata: { deliveryReceipt: { ...makeMetadata(target).deliveryReceipt, cleanup: value } }
  })
  const close = () => leadService.updateTaskAsync({ id: target.taskId, actorAgentId: actors.lead, status: 'done' })
  const readTask = () => leadService.getTaskDetailAsync(target.taskId)
  const strict = {
    state: 'retained', worktreePath: source, sourceCommit: target.commit, sourceBranch: branch,
    ownerAgentId: actors.owner, approvedBy: actors.lead, reason: cleanup.reason, nextAction: cleanup.nextAction
  }
  assert.deepEqual(retainedSourceProblems(cleanup, {
    taskId: target.taskId, sourceMetadata: makeMetadata(target),
    workspace: { id: workspaceId, leadAgentId: actors.lead, primaryPath: repo },
    legacyBaseDir: join(root, 'legacy')
  }, () => ({ status: 129, stdout: '', lazyFetchGuardUnavailable: true })), [
    'shared retention requires a Git executable that supports --no-lazy-fetch (Git on PATH and /usr/bin/git were checked)'
  ])
  await assert.rejects(update(strict), /HEAD and branch must still be/)
  await assert.rejects(update({ ...cleanup, custodyMode: 'unknown' }), /unknown retained source custody mode/)
  await assert.rejects(update({ ...cleanup, peer: makeMetadata(peer) }), /complete attestation/)
  await assert.rejects(update(cleanup, service), /transport-bound lead/)
  await assert.rejects(leadService.updateTaskAsync({
    id: target.taskId, actorAgentId: actors.lead, status: 'done',
    metadata: { deliveryReceipt: { ...makeMetadata(target).deliveryReceipt, cleanup } }
  }), /recorded while tested/)
  sqlite.prepare('UPDATE approvals SET retention_attestation_json = NULL WHERE id = ?').run(approval.id)
  await assert.rejects(update(cleanup), /decision, payload, scope/)
  sqlite.prepare('UPDATE approvals SET retention_attestation_json = ? WHERE id = ?').run(stamped, approval.id)
  await assert.rejects(update({ ...cleanup, attestationDigest: 'f'.repeat(64) }), /decision, payload, scope/)
  sqlite.prepare('UPDATE qa_results SET candidate_commit = NULL WHERE id = ?').run(peer.qaResultId)
  await assert.rejects(update(cleanup), /persisted reviewed candidate/)
  sqlite.prepare('UPDATE qa_results SET candidate_commit = ? WHERE id = ?').run(peer.commit, peer.qaResultId)
  setTaskMeta.run(JSON.stringify({ ...makeMetadata(peer), worktreePath: repo }), peer.taskId)
  await assert.rejects(update(cleanup), /original durable or evidence path/)
  setTaskMeta.run(JSON.stringify(peerWithContributor), peer.taskId)
  await assert.rejects(update(cleanup), /source author/)
  setTaskMeta.run(JSON.stringify(makeMetadata(peer)), peer.taskId)
  for (const lost of ['cat-file', 'merge-base']) {
    const check = sqlite.transaction(() => checkSharedRetentionSqlite(sqlite, {
      taskId: target.taskId, sourceMetadata: makeMetadata(target), cleanup,
      leadAgentId: actors.lead, namespace: 'work', legacyBaseDir: join(root, 'legacy')
    }, (cwd, args) => args[0] === lost && (lost !== 'cat-file' || args[2] === target.tree)
      ? { status: 1, stdout: '' }
      : { status: 0, stdout: git(cwd, ...args) }))
    assert.throws(() => check.immediate(), /accepted commit or tree is missing, changed or diverged/)
  }
  assert.equal((await readTask())?.status, 'tested')
  await update(cleanup)
  await assert.rejects(update({ ...strict, state: 'retired' }), /follow-up remains/)

  sqlite.prepare('UPDATE agent_instances SET role_json = ? WHERE id = ?').run('["dev"]', actors.reviewer)
  await assert.rejects(close(), /current workspace reviewer authority/)
  sqlite.prepare('UPDATE agent_instances SET role_json = ? WHERE id = ?').run('["reviewer"]', actors.reviewer)
  setTaskMeta.run(JSON.stringify(peerWithContributor), peer.taskId)
  await assert.rejects(close(), /source author/)
  const staleReviewPeer = {
    ...makeMetadata(peer),
    implementerAgentId: actors.owner,
    lastImplementerAgentId: 'stale-review-actor',
    routing: { implementationAssignedAgentId: 'stale-review-actor' },
    execution: { lastTransition: { from: 'in_progress', to: 'ready_for_review', actorAgentId: 'stale-review-actor' } },
    openFindingVerification: { implementerAgentId: 'stale-review-actor', manifestSha256: 'a'.repeat(64), findingGeneration: '1' }
  }
  const staleTransitionOnlyPeer = {
    ...makeMetadata(peer),
    implementerAgentId: actors.owner,
    lastImplementerAgentId: 'stale-review-actor',
    execution: { lastTransition: { from: 'in_progress', to: 'ready_for_review', actorAgentId: 'stale-review-actor' } }
  }
  const conflictingRoutingPeer = makeMetadata(peer) as Record<string, unknown>
  delete conflictingRoutingPeer.lastImplementerAgentId
  conflictingRoutingPeer.implementerAgentId = actors.owner
  conflictingRoutingPeer.routing = { lastImplementerAgentId: 'rogue-routing-b' }
  for (const preservedPeer of [staleReviewPeer, staleTransitionOnlyPeer, conflictingRoutingPeer]) {
    setTaskMeta.run(JSON.stringify(preservedPeer), peer.taskId)
    const freshApproval = await createApprovalRequest(deps, request, requesterContext)
    await assert.doesNotReject(resolveApprovalRequest(deps, {
      ...decision,
      id: freshApproval.id,
      metadata: { attestationDigest: digest }
    }, reviewerContext))
    const checkPreserved = sqlite.transaction(() => checkSharedRetentionSqlite(sqlite, {
      taskId: target.taskId, sourceMetadata: makeMetadata(target), cleanup,
      leadAgentId: actors.lead, namespace: 'work', legacyBaseDir: join(root, 'legacy')
    }))
    assert.doesNotThrow(() => checkPreserved.immediate())
  }
  const divergentPeer = {
    ...makeMetadata(peer),
    evidence: { ...(makeMetadata(peer).evidence as Record<string, unknown>), worktreePath: source, worktree: repo }
  }
  setTaskMeta.run(JSON.stringify(divergentPeer), peer.taskId)
  const rejectedApproval = await createApprovalRequest(deps, request, requesterContext)
  await assert.rejects(resolveApprovalRequest(deps, {
    ...decision, id: rejectedApproval.id, metadata: { attestationDigest: digest }
  }, reviewerContext), /independent reviewer/)
  await assert.rejects(close(), /persisted reviewed candidate/)
  setTaskMeta.run(JSON.stringify(makeMetadata(peer)), peer.taskId)
  const parent = dirname(source)
  const movedParent = join(dirname(parent), 'relocated-composition')
  renameSync(parent, movedParent)
  let redirected = false
  try {
    symlinkSync(movedParent, parent, 'dir')
    redirected = true
    assert.equal(git(source, 'rev-parse', 'HEAD'), observedHead)
    assert.equal(git(source, 'rev-parse', 'HEAD^{tree}'), observedTree)
    assert.equal(git(source, 'symbolic-ref', 'HEAD'), `refs/heads/${branch}`)
    await assert.rejects(close(), /original physical repository path/)
    assert.equal((await readTask())?.status, 'tested')
  } finally {
    if (redirected) unlinkSync(parent)
    renameSync(movedParent, parent)
  }
  writeFileSync(join(evidence, 'peer.json'), 'changed documentary bytes')
  await assert.rejects(close(), /documentary artifact changed/)
  writeFileSync(join(evidence, 'peer.json'), artifactText.peer)
  git(source, 'checkout', '-q', '--detach', target.commit)
  await assert.rejects(close(), /HEAD or branch drifted|cannot verify the present/)
  assert.equal((await readTask())?.status, 'tested')
  git(source, 'checkout', '-q', branch)
  const final = await close()
  assert.equal(final.status, 'done')
  assert.deepEqual(final.metadata?.acceptedCandidate, makeMetadata(target).acceptedCandidate)
  assert.deepEqual(final.metadata?.evidence, makeMetadata(target).evidence)
  const plan = taskIntegrationPlan({ status: final.status, metadata: final.metadata })
  assert.equal(plan?.retainedSource?.acceptedSourceCommit, target.commit)
  assert.equal(plan?.retainedSource?.observedHead, observedHead)
  assert.equal(plan?.retainedSource?.observedTree, observedTree)
  assert.equal(git(source, 'rev-parse', 'HEAD'), observedHead)
})
