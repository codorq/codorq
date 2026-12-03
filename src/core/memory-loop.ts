import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { MemoryCandidateRecord } from './memory-candidates.js'
import type { DistillRunRecord } from './memory-maintenance.js'

const id = z.string().min(1).max(256)
const legacyProposal = z.object({
  key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  summary: z.string().trim().min(1).max(4000).refine(value => !/[\r\n]/.test(value), 'one bounded lesson per proposal'),
  supersedesCandidateId: id.optional()
}).strict()
const sourceIds = z.array(id).min(1).max(32).refine(ids => new Set(ids).size === ids.length, 'unique sourceIds required')
const proposal = legacyProposal.extend({ sourceIds })
const common = { workspaceId: id, taskId: id }
export const MemoryLoopInputSchema = z.discriminatedUnion('action', [
  z.object({ ...common, action: z.literal('prepare'), sourceCandidateIds: z.array(id).min(1).max(32), provider: id, model: id }).strict(),
  z.object({ ...common, action: z.literal('submit'), runId: id, snapshotId: id, proposals: z.array(proposal).min(1).max(8) }).strict(),
  z.object({ ...common, action: z.literal('fail'), runId: id, snapshotId: id, reason: z.enum(['provider_unavailable', 'generation_failed', 'invalid_output']) }).strict(),
  z.object({ ...common, action: z.literal('review'), candidateId: id, decision: z.enum(['accept', 'reject']), expectedDigest: id }).strict(),
  z.object({ ...common, action: z.literal('apply'), candidateId: id, expectedDigest: id }).strict(),
  z.object({ ...common, action: z.literal('retrieve'), query: z.string().min(1).max(2000), limit: z.number().int().min(1).max(20).default(5), retrievalMode: z.enum(['lexical', 'vector', 'hybrid']).default('lexical') }).strict(),
  z.object({ ...common, action: z.literal('use'), candidateId: id, expectedDigest: id, feedback: z.enum(['helpful', 'unhelpful']).optional() }).strict()
])
export type MemoryLoopInput = z.input<typeof MemoryLoopInputSchema>
interface Actor { id: string; workspaceId?: string; roles: string[]; status: string }
interface Task { id: string; listId: string; metadata?: Record<string, unknown> }
export interface MemoryLoopEvent { eventType: string; actorAgentId?: string; payload?: Record<string, unknown> }
interface Snapshot {
  version: 1; attributionContractVersion?: 1; namespace: string; workspaceId: string; taskId: string; provider: string; model: string
  sources: Array<{ id: string; digest: string; content: string }>
}
export interface MemoryLoopDeps {
  namespace: string
  actorId?: string
  getActor(id: string): Promise<Actor | null>
  getWorkspace(id: string): Promise<{ id: string; primaryPath?: string; paths: string[]; namespace?: string } | null>
  getTask(id: string): Promise<Task | null>
  getCandidate(id: string): Promise<MemoryCandidateRecord | null>
  listCandidates(workspaceId: string): Promise<MemoryCandidateRecord[]>
  createCandidate(input: unknown): Promise<MemoryCandidateRecord>
  updateCandidate(id: string, updates: { status: 'accepted' | 'rejected'; decidedBy: string }): Promise<MemoryCandidateRecord>
  getRun(id: string): Promise<DistillRunRecord | null>
  createRun(input: { id: string; workspaceId: string; agentId: string; metadata: Record<string, unknown> }): Promise<DistillRunRecord>
  finishRun(id: string, count: number): Promise<void>
  failRun(id: string): Promise<void>
  isIndexed(path: string, digest: string, projectPath: string): Promise<boolean>
  events(taskId: string): Promise<MemoryLoopEvent[]>
  append(task: Task, type: string, payload: Record<string, unknown>, actorId: string): Promise<void>
  /** Immutable, workspace-scoped file; reapplying equal bytes is safe, changed bytes refuse. */
  publish(candidate: MemoryCandidateRecord, projectPath: string): Promise<{ path: string; digest: string }>
  readPublished(candidate: MemoryCandidateRecord, projectPath: string): Promise<{ path: string; digest: string } | null>
  /** Existing scoped search/index adapters. Never substitutes JS cosine for a real vector gate. */
  search(query: string, projectPath: string, limit: number, paths: string[], mode: 'lexical' | 'vector' | 'hybrid'): Promise<Array<{ path?: string; score: number; snippet: string }>>
}
export const memoryLoopDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function memoryLoopCandidateDigest(candidate: MemoryCandidateRecord): string {
  return memoryLoopDigest([candidate.id, candidate.workspaceId, candidate.taskId, candidate.scope, candidate.summary,
    candidate.distillRunId, candidate.metadata?.memoryLoop])
}
const captureDigest = (c: MemoryCandidateRecord) => memoryLoopDigest([c.id, c.workspaceId, c.scope, c.source,
  c.candidateType, c.summary, c.status, c.evidenceRefs ?? [], c.sourceSessionId ?? null])
function fail(reason: string): never { throw new Error(`MEMORY_LOOP_${reason}`) }

/** Manual opt-in orchestration. Authority is injected from the verified transport, never a body field. */
export async function runMemoryLoop(deps: MemoryLoopDeps, raw: unknown): Promise<Record<string, unknown>> {
  const input = MemoryLoopInputSchema.parse(raw)
  if (!deps.actorId) fail('UNBOUND_ACTOR')
  const actor = await deps.getActor(deps.actorId)
  if (!actor || actor.workspaceId !== input.workspaceId || !['active', 'idle'].includes(actor.status)) fail('ACTOR_SCOPE')
  const workspace = await deps.getWorkspace(input.workspaceId)
  const task = await deps.getTask(input.taskId)
  if (!workspace || (workspace.namespace ?? deps.namespace) !== deps.namespace || !task || task.metadata?.workspaceId !== input.workspaceId ||
    !task.listId.startsWith(`${deps.namespace}::`) || (task.metadata?.namespace ?? deps.namespace) !== deps.namespace) fail('TASK_SCOPE')
  const projectPath = workspace.primaryPath || workspace.paths[0]
  if (!projectPath) fail('WORKSPACE_PATH_REQUIRED')
  const event = (type: string, payload: Record<string, unknown>) => deps.append(task, `memory_loop_${type}`, payload, actor.id)
  const history = async (taskId: string) => {
    const events = await deps.events(taskId)
    if (events.length >= 1000) fail('HISTORY_INCOMPLETE')
    return events
  }
  const get = async (candidateId: string) => {
    const c = await deps.getCandidate(candidateId)
    if (!c || c.workspaceId !== input.workspaceId || c.scope !== 'workspace' || (c.metadata?.namespace ?? deps.namespace) !== deps.namespace) fail('CANDIDATE_SCOPE')
    return c
  }
  const snapshot = async (sourceIds: string[], provider: string, model: string): Promise<Snapshot> => {
    if (new Set(sourceIds).size !== sourceIds.length) fail('DUPLICATE_SOURCE')
    const sources: Snapshot['sources'] = []
    for (const sourceId of [...sourceIds].sort()) {
      const c = await get(sourceId)
      if (c.source !== 'operator' || !['capture', 'lesson', 'decision'].includes(c.candidateType) ||
        !['candidate', 'accepted'].includes(c.status)) fail('INVALID_CAPTURE')
      sources.push({ id: c.id, digest: captureDigest(c), content: c.summary })
    }
    if (sources.reduce((sum, source) => sum + source.content.length, 0) > 64000) fail('INPUT_TOO_LARGE')
    return { version: 1, attributionContractVersion: 1, namespace: deps.namespace, workspaceId: input.workspaceId, taskId: input.taskId, provider, model, sources }
  }
  const runSnapshot = (run: DistillRunRecord): Snapshot => {
    const s = run.metadata?.memoryLoopSnapshot as Snapshot | undefined
    if (!s || s.version !== 1 || s.namespace !== deps.namespace || s.workspaceId !== input.workspaceId || run.workspaceId !== input.workspaceId) fail('RUN_SCOPE')
    if (s.attributionContractVersion !== undefined && s.attributionContractVersion !== 1) fail('ATTRIBUTION_CONTRACT_VERSION')
    if (run.id !== `memory-loop-${memoryLoopDigest(s)}`) fail('RUN_SNAPSHOT_HASH')
    return s
  }
  const validateSources = async (s: Snapshot) => {
    for (const source of s.sources) if (captureDigest(await get(source.id)) !== source.digest) fail('SOURCE_CHANGED')
  }
  const loopCandidate = async (candidateId: string) => {
    const c = await get(candidateId)
    const run = c.distillRunId ? await deps.getRun(c.distillRunId) : null
    if (!run || run.status !== 'completed' || c.source !== 'distill' || c.candidateType !== 'lesson') fail('RUN_INCOMPLETE')
    const s = runSnapshot(run)
    if (c.metadata?.curatedTarget) fail('UNEXPECTED_CURATED_TARGET')
    // Historical b6 records keep their original digest/lineage; never backfill attribution.
    const attributed = s.attributionContractVersion === 1
    if (attributed ? c.metadata?.memoryLoopAttributionVersion !== 1 : c.metadata?.memoryLoopAttributionVersion !== undefined) fail('ATTRIBUTION_CONTRACT_MISMATCH')
    const p = attributed ? proposal.parse(c.metadata?.memoryLoop) : legacyProposal.parse(c.metadata?.memoryLoop)
    if (attributed) {
      const refs = (p as z.infer<typeof proposal>).sourceIds
      if (refs.some(sourceId => !s.sources.some(source => source.id === sourceId))) fail('PROPOSAL_SOURCE_SCOPE')
      const expected = refs.map(sourceId => `memory_candidate:${sourceId}`)
      if (JSON.stringify(c.evidenceRefs) !== JSON.stringify(expected)) fail('PROPOSAL_EVIDENCE_CONFLICT')
      const submitted = (await history(s.taskId)).filter(e => e.eventType === 'memory_loop_submitted' && e.payload?.runId === run.id)
      const receipt = submitted.length === 1 ? submitted[0].payload : undefined
      if (!receipt || receipt.outputDigest !== c.metadata?.memoryLoopOutputDigest ||
        !Array.isArray(receipt.candidateIds) || !receipt.candidateIds.includes(c.id)) fail('CANDIDATE_OUTPUT_UNPROVEN')
    }
    if (c.id !== `memory-loop-${memoryLoopDigest([run.id, p.key])}` || c.summary !== p.summary) fail('CANDIDATE_CONTENT')
    if (c.taskId !== s.taskId || !c.metadata?.memoryLoop || c.metadata.memoryLoopSnapshotId !== memoryLoopDigest(s)) fail('CANDIDATE_LINEAGE')
    return { c, run, s, digest: memoryLoopCandidateDigest(c) }
  }
  const reviewed = async (candidateId: string, checkSources = true) => {
    const item = await loopCandidate(candidateId)
    if (item.c.status !== 'accepted' || !item.c.taskId) fail('NOT_ACCEPTED')
    const events = await history(item.c.taskId)
    const approval = events.find(e => e.eventType === 'memory_loop_review' && e.payload?.candidateId === item.c.id &&
      e.payload?.digest === item.digest && e.payload?.decision === 'accept' && e.actorAgentId && e.actorAgentId !== item.run.agentId)
    if (!approval) fail(`REVIEW_UNPROVEN:${item.c.id}`)
    if (checkSources) await validateSources(item.s)
    return { ...item, events }
  }
  let acceptedCache: MemoryCandidateRecord[] | undefined
  const allAccepted = async () => {
    if (acceptedCache) return acceptedCache
    const candidates = await deps.listCandidates(input.workspaceId)
    if (candidates.length > 200) fail('INVENTORY_TOO_LARGE')
    acceptedCache = candidates.filter(c => c.status === 'accepted' && c.metadata?.memoryLoop)
    return acceptedCache
  }

  if (input.action === 'prepare') {
    if (task.metadata?.assignedAgentId !== actor.id && !actor.roles.includes('lead')) fail('TASK_OWNER_REQUIRED')
    const s = await snapshot(input.sourceCandidateIds, input.provider, input.model)
    const snapshotId = memoryLoopDigest(s)
    const runId = `memory-loop-${snapshotId}`
    let run = await deps.getRun(runId)
    if (run && memoryLoopDigest(runSnapshot(run)) !== snapshotId) fail('RUN_CONFLICT')
    if (!run) {
      try {
        run = await deps.createRun({ id: runId, workspaceId: input.workspaceId, agentId: actor.id, metadata: { memoryLoopSnapshot: s } })
      } catch (error) {
        run = await deps.getRun(runId)
        if (!run || memoryLoopDigest(runSnapshot(run)) !== snapshotId) throw error
      }
    }
    await event('prepared', { runId, snapshotId, noop: run.status === 'completed', sourceIds: s.sources.map(source => source.id) })
    return { runId, snapshotId, noop: run.status === 'completed', snapshot: s, status: run.status }
  }
  if (input.action === 'fail') {
    const run = await deps.getRun(input.runId)
    if (!run || run.agentId !== actor.id) fail('RUN_OWNER_REQUIRED')
    const s = runSnapshot(run)
    if (s.taskId !== task.id || memoryLoopDigest(s) !== input.snapshotId || run.status !== 'running') fail('RUN_CONFLICT')
    await deps.failRun(run.id)
    await event('failed', { runId: run.id, snapshotId: input.snapshotId, reason: input.reason })
    return { runId: run.id, status: 'failed' }
  }
  if (input.action === 'submit') {
    const run = await deps.getRun(input.runId)
    if (!run) fail('RUN_NOT_FOUND')
    const s = runSnapshot(run)
    if (s.taskId !== task.id || run.agentId !== actor.id || memoryLoopDigest(s) !== input.snapshotId) fail('RUN_OWNER_OR_SNAPSHOT')
    if (s.attributionContractVersion !== 1) fail('LEGACY_RUN_READ_ONLY')
    await validateSources(s)
    if (run.status === 'failed') fail('FAILED_RUN_REQUIRES_NEW_INPUT_OR_PLAN')
    if (new Set(input.proposals.map(p => p.key)).size !== input.proposals.length) fail('DUPLICATE_KEY')
    // Validate the complete batch before any candidate is created (including later proposals).
    const snapshotSourceIds = new Set(s.sources.map(source => source.id))
    for (const p of input.proposals) {
      if (p.sourceIds.some(sourceId => !snapshotSourceIds.has(sourceId))) fail('PROPOSAL_SOURCE_SCOPE')
    }
    const outputDigest = memoryLoopDigest(input.proposals)
    if (run.status === 'completed') {
      const submitted = (await history(task.id)).filter(e => e.eventType === 'memory_loop_submitted' && e.payload?.runId === run.id)
      if (submitted.length !== 1 || typeof submitted[0].payload?.outputDigest !== 'string') fail('SUBMITTED_OUTPUT_UNPROVEN')
      if (submitted[0].payload.outputDigest !== outputDigest) fail('OUTPUT_CONFLICT')
      return { runId: run.id, noop: true }
    }
    const desired = input.proposals.map(p => ({
      id: `memory-loop-${memoryLoopDigest([run.id, p.key])}`, source: 'distill', workspaceId: input.workspaceId,
      taskId: task.id, agentId: actor.id, scope: 'workspace', candidateType: 'lesson', summary: p.summary,
      evidenceRefs: p.sourceIds.map(sourceId => `memory_candidate:${sourceId}`), distillRunId: run.id,
      metadata: { memoryLoop: p, memoryLoopAttributionVersion: 1, memoryLoopSnapshotId: input.snapshotId, memoryLoopOutputDigest: outputDigest }
    }))
    const validateExisting = (existing: MemoryCandidateRecord, wanted: typeof desired[number]) => {
      // Normalize object-key order only (e.g. PostgreSQL JSONB), never arrays or unknown fields.
      const stored = proposal.safeParse(existing.metadata?.memoryLoop)
      if (!stored.success || memoryLoopDigest(stored.data) !== memoryLoopDigest(wanted.metadata.memoryLoop) ||
        existing.id !== wanted.id || existing.summary !== wanted.summary || existing.distillRunId !== run.id || existing.workspaceId !== input.workspaceId ||
        existing.taskId !== task.id || existing.agentId !== actor.id || existing.scope !== 'workspace' ||
        existing.source !== 'distill' || existing.candidateType !== 'lesson' || existing.status !== 'candidate' ||
        existing.metadata?.memoryLoopAttributionVersion !== 1 || existing.metadata?.memoryLoopSnapshotId !== input.snapshotId ||
        existing.metadata?.memoryLoopOutputDigest !== outputDigest ||
        JSON.stringify(existing.evidenceRefs) !== JSON.stringify(wanted.evidenceRefs)) fail('OUTPUT_CONFLICT')
    }
    const intents = (await history(task.id)).filter(e => e.eventType === 'memory_loop_submission_started' && e.payload?.runId === run.id)
    if (intents.length > 1) fail('SUBMISSION_INTENT_UNPROVEN')
    if (intents.length === 1 && (intents[0].payload?.snapshotId !== input.snapshotId ||
      intents[0].payload?.outputDigest !== outputDigest ||
      JSON.stringify(intents[0].payload?.candidateIds) !== JSON.stringify(desired.map(c => c.id)))) fail('OUTPUT_CONFLICT')
    const inventory = await deps.listCandidates(input.workspaceId)
    if (inventory.length > 200) fail('INVENTORY_TOO_LARGE')
    const retained = inventory.filter(c => c.distillRunId === run.id)
    if (!intents.length && retained.length) fail('SUBMISSION_INTENT_UNPROVEN')
    // Check every retained candidate, including IDs absent from this retry, before new writes.
    for (const existing of retained) {
      const wanted = desired.find(c => c.id === existing.id)
      if (!wanted) fail('OUTPUT_CONFLICT')
      validateExisting(existing, wanted)
    }
    if (!intents.length) await event('submission_started', { runId: run.id, snapshotId: input.snapshotId, outputDigest, candidateIds: desired.map(c => c.id) })
    const ids: string[] = []
    for (const wanted of desired) {
      const existing = await deps.getCandidate(wanted.id)
      if (existing) validateExisting(existing, wanted)
      else await deps.createCandidate(wanted)
      ids.push(wanted.id)
    }
    await deps.finishRun(run.id, ids.length)
    await event('submitted', { runId: run.id, snapshotId: input.snapshotId, outputDigest, candidateIds: ids })
    return { runId: run.id, candidateIds: ids, noop: false }
  }
  if (input.action === 'review') {
    if (!actor.roles.some(role => role === 'reviewer' || role === 'lead')) fail('REVIEW_ROLE_REQUIRED')
    const item = await loopCandidate(input.candidateId)
    if (actor.id === item.run.agentId) fail('INDEPENDENT_REVIEW_REQUIRED')
    if (item.c.taskId !== task.id || item.c.status !== 'candidate' || item.digest !== input.expectedDigest) fail('REVIEW_CONFLICT')
    await validateSources(item.s)
    const p = legacyProposal.passthrough().parse(item.c.metadata!.memoryLoop)
    // Explicit supersession is a new review decision; accepted candidate history never changes.
    const accepted = await allAccepted()
    const retired = new Set<string>()
    for (const c of accepted) {
      const supersedes = (c.metadata?.memoryLoop as { supersedesCandidateId?: string })?.supersedesCandidateId
      if (supersedes) { await reviewed(c.id, false); retired.add(supersedes) }
    }
    const conflicts = accepted.filter(c => !retired.has(c.id) && (c.metadata?.memoryLoop as { key?: string })?.key === p.key)
    if (input.decision === 'accept' && conflicts.some(c => c.id !== p.supersedesCandidateId)) fail('EXPLICIT_CONFLICT_REVIEW_REQUIRED')
    if (p.supersedesCandidateId && !conflicts.some(c => c.id === p.supersedesCandidateId)) fail('SUPERSESSION_SCOPE')
    await event('review', { candidateId: item.c.id, digest: item.digest, decision: input.decision, supersedesCandidateId: p.supersedesCandidateId ?? null })
    await deps.updateCandidate(item.c.id, { status: input.decision === 'accept' ? 'accepted' : 'rejected', decidedBy: actor.id })
    return { candidateId: item.c.id, digest: item.digest, decision: input.decision }
  }
  if (input.action === 'apply') {
    const item = await reviewed(input.candidateId)
    if (item.c.taskId !== task.id || item.digest !== input.expectedDigest) fail('APPLY_CONFLICT')
    const published = await deps.publish(item.c, projectPath)
    await event('applied', { candidateId: item.c.id, digest: item.digest, path: published.path, documentDigest: published.digest })
    return { candidateId: item.c.id, digest: item.digest, path: published.path, documentDigest: published.digest }
  }
  const eligible = async (candidateId: string) => {
    const item = await reviewed(candidateId)
    const newer = (await allAccepted()).filter(c => (c.metadata?.memoryLoop as { supersedesCandidateId?: string })?.supersedesCandidateId === candidateId)
    for (const c of newer) { await reviewed(c.id); fail('SUPERSEDED') }
    const doc = await deps.readPublished(item.c, projectPath)
    if (!doc || !item.events.some(e => e.eventType === 'memory_loop_applied' && e.payload?.candidateId === item.c.id &&
      e.payload?.digest === item.digest && e.payload?.documentDigest === doc.digest && e.payload?.path === doc.path)) fail('APPLY_OR_INDEX_UNPROVEN')
    if (!await deps.isIndexed(doc.path, doc.digest, projectPath)) fail('INDEX_STALE_OR_ARCHIVED')
    return { ...item, doc }
  }
  if (input.action === 'retrieve') {
    // Build the complete bounded eligible corpus BEFORE any provider/ranking/limit operation.
    const items: Array<Awaited<ReturnType<typeof eligible>>> = []
    const out: Array<Record<string, unknown>> = []
    for (const c of await allAccepted()) {
      try {
        items.push(await eligible(c.id))
      } catch (error) {
        // Denied/stale/superseded entries are negative retrieval results, never successful reuse.
        if (!(error instanceof Error) || !error.message.startsWith('MEMORY_LOOP_')) throw error
      }
    }
    // Provider/store failures are outside negative-item filtering: vector/hybrid never fall back.
    const hits = await deps.search(input.query, projectPath, items.length, items.map(item => item.doc.path), input.retrievalMode)
    for (const item of items) {
      const hit = hits.find(h => h.path === item.doc.path)
      if (hit) out.push({ candidateId: item.c.id, digest: item.digest, path: item.doc.path, score: hit.score, snippet: hit.snippet })
    }
    out.sort((a, b) => Number(b.score) - Number(a.score) || String(a.candidateId).localeCompare(String(b.candidateId)))
    const results = out.slice(0, input.limit)
    await event('retrieved', { results, query: input.query, retrievalMode: input.retrievalMode, eligibleCount: items.length })
    return { results, retrievalMode: input.retrievalMode, eligibleCount: items.length }
  }
  if (task.metadata?.assignedAgentId !== actor.id && !actor.roles.includes('lead')) fail('TASK_OWNER_REQUIRED')
  const item = await eligible(input.candidateId)
  if (item.digest !== input.expectedDigest) fail('STALE_REFERENCE')
  if (!(await history(task.id)).some(e => e.eventType === 'memory_loop_retrieved' && e.actorAgentId === actor.id &&
    Array.isArray(e.payload?.results) && e.payload.results.some((r: any) => r.candidateId === item.c.id && r.digest === item.digest))) fail('RETRIEVAL_REQUIRED')
  await event('used', { candidateId: item.c.id, digest: item.digest, path: item.doc.path, documentDigest: item.doc.digest, feedback: input.feedback ?? null })
  return { recorded: true, taskId: task.id, candidateId: item.c.id, feedback: input.feedback ?? null }
}
