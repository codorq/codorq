import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type Database from 'better-sqlite3'
import type { PoolClient } from 'pg'
import { record, type GitRunner } from './delivery-receipt.js'
import {
  hasCurrentRetentionExpiry, historicalRetentionComposition, readRetentionDecision, readRetentionPayload, readSharedRetentionObservation,
  retentionPayloadDigest, RETENTION_ATTESTATION_REQUEST, type RetentionAttestationPayload
} from './retention-attestation.js'
import {
  isRetainedSourceAuthor, retainedSourceOwner, retainedSourceProblems, sharedRetentionGit, sharedRetentionPathMatches
} from './retained-source.js'
import { resolveWorkspaceWorkRoots } from './workspace-work-roots.js'

type Row = Record<string, unknown>

function qaNamesCandidate(result: Row, candidate: RetentionAttestationPayload['target']): boolean {
  if (result.candidate_commit != null) return result.candidate_commit === candidate.commit
  return typeof result.workspace_id === 'string' && result.agent_id === 'codex-codorq-runtime-397' &&
    Boolean(historicalRetentionComposition(result.workspace_id, candidate))
}

export interface SharedRetainedSourceWrite {
  taskId: string
  sourceMetadata: Row | undefined
  cleanup: Row
  leadAgentId: string
  namespace: string
  legacyBaseDir?: string
}

function fail(reason: string): never {
  throw new Error(`Shared retained source refused: ${reason}.`)
}

function parseRecord(value: unknown): Row | undefined {
  if (typeof value !== 'string') return undefined
  return record(JSON.parse(value)) ?? undefined
}

function timestamp(value: unknown): string {
  const time = value instanceof Date ? +value : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) ? new Date(time).toISOString() : ''
}

function readRequest(input: SharedRetainedSourceWrite, row: Row | undefined) {
  const now = new Date().toISOString()
  const observation = readSharedRetentionObservation(input.cleanup)
  if (!row || row.request_type !== RETENTION_ATTESTATION_REQUEST || row.status !== 'approved' ||
      !observation || typeof row.description !== 'string') fail('a typed approved attestation is required')
  const payload = readRetentionPayload(row.description)
  const decision = readRetentionDecision(row.retention_attestation_json)
  const decidedAt = timestamp(row.decided_at)
  const createdAt = timestamp(row.created_at)
  if (!payload || !decision || row.id !== observation.attestationId || row.workspace_id !== payload.workspaceId ||
      payload.workspaceId !== input.sourceMetadata?.workspaceId || payload.target.taskId !== input.taskId ||
      decision.approvalId !== row.id || decision.reviewerAgentId !== payload.reviewerAgentId ||
      decision.payloadDigest !== observation.attestationDigest || retentionPayloadDigest(row.description) !== decision.payloadDigest ||
      row.agent_id !== decision.requesterAgentId || decision.requesterAgentId === decision.reviewerAgentId ||
      decision.reviewerAgentId === input.leadAgentId ||
      decision.reviewerAgentId === payload.ownerAgentId || payload.expiresAt !== timestamp(row.expires_at) ||
      !hasCurrentRetentionExpiry(payload.expiresAt, now) || !createdAt || !decidedAt ||
      createdAt > decidedAt || decidedAt > observation.observedAt || observation.observedAt > now) {
    fail('the approval decision, payload, scope, expiry or observation do not agree')
  }
  return { observation, payload, candidates: [payload.target, ...payload.peers] }
}

function requireRole(agent: Row | undefined, workspaceId: string, role: 'lead' | 'reviewer'): void {
  const roles: unknown = typeof agent?.role_json === 'string' ? JSON.parse(agent.role_json) : undefined
  if (!agent || agent.workspace_id !== workspaceId ||
      (agent.status !== 'active' && !(role === 'reviewer' && agent.status === 'idle')) ||
      !Array.isArray(roles) || !roles.includes(role)) fail(`current workspace ${role} authority is required`)
}

function checkArtifact(root: string, artifact: RetentionAttestationPayload['artifacts'][number]): void {
  const parts = artifact.path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0'))) {
    fail('a documentary artifact path is invalid')
  }
  const path = resolve(root, ...parts)
  const real = realpathSync(path)
  const before = lstatSync(path)
  const maxSize = 2 * 1024 * 1024
  if (!real.startsWith(root + sep) || !before.isFile() || before.size > maxSize) fail('a documentary artifact is unavailable')
  const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const data = Buffer.alloc(before.size + 1)
    const read = readSync(fd, data, 0, data.length, 0)
    const after = fstatSync(fd)
    if (read !== before.size || !after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        realpathSync(path) !== real || createHash('sha256').update(data.subarray(0, read)).digest('hex') !== artifact.sha256) {
      fail('a documentary artifact changed')
    }
  } finally {
    closeSync(fd)
  }
}

function checkCohort(
  input: SharedRetainedSourceWrite,
  request: ReturnType<typeof readRequest>,
  facts: { workspace: Row | undefined; agents: Row[]; tasks: Row[]; qa: Row[] },
  git: GitRunner
): void {
  const { payload, observation, candidates } = request
  const { workspace: rawWorkspace, agents, tasks, qa } = facts
  if (!rawWorkspace || rawWorkspace.namespace !== input.namespace || rawWorkspace.lead_agent_id !== input.leadAgentId ||
      typeof rawWorkspace.primary_path !== 'string') fail('the current workspace or lead changed')
  requireRole(agents.find(row => row.id === input.leadAgentId), payload.workspaceId, 'lead')
  requireRole(agents.find(row => row.id === payload.reviewerAgentId), payload.workspaceId, 'reviewer')
  const workspace = {
    id: payload.workspaceId, leadAgentId: input.leadAgentId, primaryPath: rawWorkspace.primary_path,
    metadata: parseRecord(rawWorkspace.metadata_json)
  }
  if (input.cleanup.worktreePath !== payload.worktreePath || input.cleanup.sourceBranch !== payload.sourceBranch ||
      input.cleanup.sourceCommit !== payload.target.commit || input.cleanup.ownerAgentId !== payload.ownerAgentId) {
    fail('the cleanup does not match the attested source identity')
  }

  try {
    const heldPath = payload.worktreePath
    if (realpathSync(heldPath) !== heldPath) fail('shared retained source must name the original physical repository path')
    const roots = resolveWorkspaceWorkRoots(workspace)
    const evidenceRoot = realpathSync(roots.evidenceDir)
    const evidenceLocation = relative(realpathSync(roots.root), evidenceRoot)
    if (!evidenceLocation || evidenceLocation === '..' || evidenceLocation.startsWith('..' + sep) || isAbsolute(evidenceLocation)) {
      fail('the evidence root is outside the registered workspace')
    }
    for (const artifact of payload.artifacts) checkArtifact(evidenceRoot, artifact)

    for (const candidate of candidates) {
      const task = tasks.find(row => row.id === candidate.taskId)
      const metadata = parseRecord(task?.metadata_json)
      const reviewed = record(metadata?.reviewedCandidate)
      const accepted = record(metadata?.acceptedCandidate)
      const evidence = record(metadata?.evidence)
      const result = qa.find(row => row.id === candidate.qaResultId)
      if (!task || (task.status !== 'tested' && task.status !== 'done') ||
          task.list_id !== `${input.namespace}::workspace-${payload.workspaceId}` || metadata?.workspaceId !== payload.workspaceId ||
          retainedSourceOwner(metadata, { taskId: candidate.taskId, workspace, legacyBaseDir: input.legacyBaseDir }) !== payload.ownerAgentId ||
          isRetainedSourceAuthor(metadata, payload, candidate) ||
          reviewed?.commit !== candidate.commit || reviewed.branch !== payload.sourceBranch || typeof reviewed.approvedBy !== 'string' ||
          accepted?.commit !== candidate.commit || accepted.branch !== payload.sourceBranch || accepted.qaResultId !== candidate.qaResultId ||
          evidence?.commit !== candidate.commit || evidence.branch !== payload.sourceBranch || !result ||
          result.outcome !== 'pass' || result.task_id !== task.id || result.workspace_id !== payload.workspaceId ||
          typeof accepted.qaAgentId !== 'string' || accepted.qaAgentId !== result.agent_id ||
          !qaNamesCandidate(result, candidate)) {
        fail('a persisted reviewed candidate, accepted peer, source author or QA result does not match')
      }
      const evidencePaths = [evidence.worktreePath, evidence.worktree].filter((value): value is string => typeof value === 'string' && value.length > 0)
      const originalPath = metadata.worktreePath
      if (typeof originalPath !== 'string' || evidencePaths.length === 0 ||
          [originalPath, ...evidencePaths].some(path => !sharedRetentionPathMatches(heldPath, path, workspace.primaryPath))) {
        fail('an original durable or evidence path does not match the shared source')
      }
    }
    const problems = retainedSourceProblems(input.cleanup, {
      taskId: input.taskId, sourceMetadata: input.sourceMetadata, workspace, legacyBaseDir: input.legacyBaseDir
    }, git)
    if (problems.length) fail(problems.join(', '))
    for (const candidate of candidates) {
      const tree = git(heldPath, ['rev-parse', '--verify', `${candidate.commit}^{tree}`])
      const object = git(heldPath, ['cat-file', '-t', candidate.tree])
      const ancestor = git(heldPath, ['merge-base', '--is-ancestor', candidate.commit, observation.observedHead])
      if (tree.status !== 0 || tree.stdout.trim() !== candidate.tree ||
          object.status !== 0 || object.stdout.trim() !== 'tree' || ancestor.status !== 0) {
        fail('an accepted commit or tree is missing, changed or diverged')
      }
    }
    if (!hasCurrentRetentionExpiry(payload.expiresAt, new Date().toISOString())) fail('the attestation expired during verification')
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Shared retained source refused:')) throw error
    fail('an original repository, path or documentary artifact could not be verified')
  }
}

/** Called inside the same immediate transaction as the SQLite task write. */
export function checkSharedRetentionSqlite(db: Database.Database, input: SharedRetainedSourceWrite, git = sharedRetentionGit): void {
  const approval = db.prepare('SELECT * FROM approvals WHERE id = ?').get(input.cleanup.attestationId) as Row | undefined
  const request = readRequest(input, approval)
  const { payload, candidates } = request
  const marks = candidates.map(() => '?').join(', ')
  checkCohort(input, request, {
    workspace: db.prepare('SELECT * FROM workspaces WHERE id = ?').get(payload.workspaceId) as Row | undefined,
    agents: db.prepare('SELECT * FROM agent_instances WHERE id IN (?, ?)').all(input.leadAgentId, payload.reviewerAgentId) as Row[],
    tasks: db.prepare(`SELECT * FROM tasks WHERE id IN (${marks})`).all(...candidates.map(candidate => candidate.taskId)) as Row[],
    qa: db.prepare(`SELECT * FROM qa_results WHERE id IN (${marks})`).all(...candidates.map(candidate => candidate.qaResultId)) as Row[]
  }, git)
}

/** Keep all authoritative rows stable through the PostgreSQL task CAS and commit. */
export async function checkSharedRetentionPostgres(client: PoolClient, input: SharedRetainedSourceWrite, git = sharedRetentionGit): Promise<void> {
  const approval = (await client.query<Row>('SELECT * FROM approvals WHERE id = $1 FOR SHARE', [input.cleanup.attestationId])).rows[0]
  const request = readRequest(input, approval)
  const { payload, candidates } = request
  const workspace = (await client.query<Row>('SELECT * FROM workspaces WHERE id = $1 FOR SHARE', [payload.workspaceId])).rows[0]
  const agents = (await client.query<Row>('SELECT * FROM agent_instances WHERE id IN ($1, $2) ORDER BY id FOR SHARE', [input.leadAgentId, payload.reviewerAgentId])).rows
  const tasks = (await client.query<Row>('SELECT * FROM tasks WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE', [candidates.map(candidate => candidate.taskId)])).rows
  const qa = (await client.query<Row>('SELECT * FROM qa_results WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE', [candidates.map(candidate => candidate.qaResultId)])).rows
  checkCohort(input, request, { workspace, agents, tasks, qa }, git)
}
