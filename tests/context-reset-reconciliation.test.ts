process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, cpSync, readFileSync, readdirSync, statSync, renameSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import * as lifecycle from '../src/core/context-lifecycle.js'
import { parseContextResetBoundary } from '../src/core/context-reset-evidence.js'
import { evaluateAndInjectContextPolicyAsync, deriveContextLifecycleChecks } from '../src/core/context-policy.js'
import { sampleCodexContextUsage } from '../src/core/context-measurement.js'
import { createTestMemoryDb } from './support/memory-db.js'

const at = (offset = 0) => new Date(Date.now() + offset).toISOString()
const engines = [
  { name: 'sqlite', overrides: {} },
  { name: 'postgres', overrides: { dbEngine: 'postgres' as const, postgres: { host: 'localhost', port: 5432, database: 'codorq-test', user: process.env.CODORQ_PG_USER } } }
]
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n')
const native = (sessionId: string, observedAt: string) => jsonl(
  { type: 'session_meta', payload: { id: sessionId } },
  { type: 'compacted', timestamp: observedAt, payload: { message: 'summary' } }
)

for (const engine of engines) {
  async function fixture(family: 'codex' | 'claude' = 'codex', nativeThread?: string) {
    const dir = mkdtempSync(join(tmpdir(), 'codorq-reset-'))
    const path = join(dir, 'rollout-current.jsonl')
    const evidence = { calls: 0, files: () => [path], providerStart: '2026-10-03T00:00:00.000Z', providerCommand: `codex resume ${nativeThread}`, providerParent: process.pid, writes: 0 }
    const db = await createTestMemoryDb(structuredClone(engine.overrides))
    const service = new MemoryService(db, {
      namespace: 'work', policy: 'default', sensitivity: 'private', redactSensitive: false,
      backgroundTimersDisabled: true,
      semantic: { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
      // Pane snapshots and the provider tree describe the same initial client. The child Node
      // caller below remains distinct, so wrong ancestry and recycled-generation controls still run.
      tmuxRunner: args => {
        if (['send-keys', 'paste-buffer', 'set-buffer'].includes(args[0])) evidence.writes += 1
        return { status: 0, stderr: '', stdout: args[0] === 'list-panes'
        ? `%900007\ttns-fixture\t0\t7\tfixture\t/tmp\t${family}\t71010\t0\n`
        : args.at(-1) === '#{pane_pid}' ? '71010' : '' }
      },
      processStartTimeReader: pid => pid === 71012 ? evidence.providerStart : '2026-10-03T00:00:00.000Z',
      processLister: () => [{ pid: 71010, ppid: 1, command: 'zsh' },
        { pid: process.pid, ppid: 71010, command: nativeThread ? 'node /fixture/codex resume sess-old' : family },
        ...(nativeThread ? [{ pid: 71012, ppid: evidence.providerParent, command: evidence.providerCommand }] : []),
        { pid: 71013, ppid: process.pid, command: 'node' }],
      contextResetCodexSessionsRoot: dir,
      contextResetOpenFiles: pid => {
        assert.equal(pid, 71012)
        evidence.calls += 1
        return evidence.files().map(path => ({ path, device: statSync(path).dev, inode: statSync(path).ino }))
      }
    })
    const workspaceId = 'ws-reset-reconciliation'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'reset', paths: ['/tmp/reset'] })
    const agent = await service.registerAgentInstance({ workspaceId, family, roles: ['dev'], sessionId: 'sess-old' })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: 'sess-old', primaryPaneId: '%900007', tmuxSessionName: 'tns-fixture', primaryWindowIndex: 0 })
    const binding = await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId: 'sess-old', tmuxPaneId: '%900007', tmuxSessionName: 'tns-fixture', tmuxWindowIndex: 0, tmuxPaneIndex: 7 })
    const deps = { adapter: db.getAdapter() }
    const run = async (sql: string, values: unknown[]) => {
      if (deps.adapter.engine === 'sqlite') deps.adapter.requireSqlite().prepare(sql).run(...values as never[])
      else { let n = 0; await deps.adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++n}`), values) }
    }
    // Isolated fixture rows model an already-verified SessionStart client, not production registration.
    await run('UPDATE sessions SET pid = ?, process_start_time = ?, metadata_json = ? WHERE id = ?', [process.pid, '2026-10-03T00:00:00.000Z', JSON.stringify({ primaryPaneId: '%900007' }), 'sess-old'])
    const create = async (action: 'compact' | 'clear' = 'compact', status: lifecycle.ContextLifecycleStatus = 'awaiting_operator') => {
      const c = await lifecycle.createCycle(deps, { workspaceId, agentId: agent.id, sessionId: 'sess-old', bindingId: binding.id, tmuxPaneId: '%900007', family, action, mode: 'advisory', threshold: 75, pct: 88 })
      await run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(-1000), c.id])
      if (status !== 'pending') await lifecycle.transitionCycle(deps, c.id, ['pending'], status, 'fixture')
      return (await lifecycle.getCycle(deps, c.id))!
    }
    const close = async () => { await db.close(); rmSync(dir, { recursive: true, force: true }) }
    return { db, service, workspaceId, agent, binding, deps, run, create, path, evidence, close }
  }

  test(`${engine.name}: verified current native rollout closes uncertain canonical compact without rotating identity`, async () => {
    const h = await fixture('codex', 'native-current')
    try {
      const c = await h.create('compact', 'command_delivered')
      await h.run('UPDATE context_lifecycle_cycles SET last_outcome = ? WHERE id = ?', ['command_submission_uncertain:prompt_ownership_changed', c.id])
      const observedAt = at(-10)
      writeFileSync(h.path, jsonl({ type: 'session_meta', payload: { id: 'native-current' } },
        { type: 'compacted', timestamp: observedAt, payload: { replacement_history: [{ role: 'user', content: [{ type: 'input_text', text: 'synthetic summary' }] }] } }))
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary' as const, action: 'compact' as const, sourcePath: h.path }
      const before = await h.service.getRuntimeSessionByIdAsync('sess-old')
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [c.id])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.completedAt, observedAt)
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [], 'replay is idempotent')
      const after = await h.service.getRuntimeSessionByIdAsync('sess-old')
      assert.equal(after?.nativeSessionId, before?.nativeSessionId)
      assert.equal(after?.providerProcessSessionId, before?.providerProcessSessionId)
      assert.equal((await h.service.getAgentInstanceByIdAsync(h.agent.id))?.sessionId, 'sess-old')
      assert.ok(h.evidence.calls >= 2, 'source/process ownership is rechecked before completion')
      const later = await h.create('compact', 'command_delivered')
      await h.run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(), later.id])
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [])
    } finally { await h.close() }
  })

  test(`${engine.name}: delivered compact executor discovers resumed current rollout without notify and never resubmits`, async () => {
    const h = await fixture('codex', 'native-current')
    try {
      h.evidence.providerCommand = 'codex --no-daemon resume sess-old'
      const c = await h.create('compact', 'command_delivered')
      await h.run('UPDATE context_lifecycle_cycles SET last_outcome = ? WHERE id = ?', ['command_submission_uncertain:prompt_ownership_changed', c.id])
      const observedAt = at(-10)
      writeFileSync(h.path, native('native-current', observedAt))
      const workspace = await h.service.getWorkspaceByIdAsync(h.workspaceId)
      const execute = async () => (h.service as any).executeContextLifecycleCyclesAsync(workspace, [h.binding], [h.agent], [(await lifecycle.getCycle(h.deps, c.id))!])
      const before = await h.service.getRuntimeSessionByIdAsync('sess-old')
      await execute()
      await execute()
      const done = await lifecycle.getCycle(h.deps, c.id)
      assert.equal(done?.status, 'completed')
      assert.equal(done?.completedAt, observedAt)
      assert.equal(done?.lastOutcome, 'completed:observed_native_boundary')
      assert.equal(h.evidence.writes, 0, 'no slash command, paste, Enter or nudge')
      assert.ok(h.evidence.calls >= 3, 'discovery and renewed custody reach the existing observer')
      const after = await h.service.getRuntimeSessionByIdAsync('sess-old')
      assert.equal(after?.nativeSessionId, before?.nativeSessionId)
      assert.equal(after?.providerProcessSessionId, before?.providerProcessSessionId)
      assert.equal((await h.service.getAgentInstanceByIdAsync(h.agent.id))?.sessionId, 'sess-old')
      assert.equal((await h.service.getTerminalBinding(h.agent.id, h.workspaceId))?.id, h.binding.id)
    } finally { await h.close() }
  })

  // Task e71c338b: installed Codex keeps its internal guardian transcript open beside the primary
  // conversation. The read-only observer must still see the primary's explicit boundary.
  const guardianHeader = (source: unknown) => `${JSON.stringify({ type: 'session_meta', payload: { id: 'guardian-thread', source } })}\n`
  test(`${engine.name}: current-process observer completes from the primary beside an exact guardian rollout`, async () => {
    const h = await fixture('codex', 'native-current')
    try {
      h.evidence.providerCommand = 'codex resume sess-old'
      const c = await h.create('compact', 'command_delivered')
      const observedAt = at(-10)
      writeFileSync(h.path, native('native-current', observedAt))
      const guardian = join(h.path, '..', 'rollout-guardian.jsonl')
      // A guardian boundary would be a different conversation; only the primary's boundary counts.
      writeFileSync(guardian, guardianHeader({ subagent: { other: 'guardian' } }) + JSON.stringify({ type: 'compacted', timestamp: at(-20), payload: { message: 'guardian' } }))
      h.evidence.files = () => [guardian, h.path]
      const workspace = await h.service.getWorkspaceByIdAsync(h.workspaceId)
      await (h.service as any).executeContextLifecycleCyclesAsync(workspace, [h.binding], [h.agent], [c])
      const done = await lifecycle.getCycle(h.deps, c.id)
      assert.equal(done?.status, 'completed')
      assert.equal(done?.completedAt, observedAt, 'the primary boundary, not the guardian one')
      assert.equal(h.evidence.writes, 0, 'observation sends nothing')
      assert.ok(h.evidence.calls >= 2, 'custody is renewed before completion')

      // An explicit caller-named path keeps the strict single-open-rollout proof.
      const later = await h.create('compact', 'command_delivered')
      await h.run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(-5), later.id])
      writeFileSync(h.path, native('native-current', at(-1)))
      const explicit = await h.service.observeContextResetAsync({ workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary', action: 'compact', sourcePath: h.path })
      assert.equal(explicit.reason, 'reset_source_unverified')
      assert.equal((await lifecycle.getCycle(h.deps, later.id))?.status, 'command_delivered')
    } finally { await h.close() }
  })

  test(`${engine.name}: guardian filtering never observes an unacknowledged cycle`, async () => {
    const h = await fixture('codex', 'native-current')
    try {
      h.evidence.providerCommand = 'codex resume sess-old'
      const c = await h.create('compact', 'pending')
      writeFileSync(h.path, native('native-current', at(-10)))
      const guardian = join(h.path, '..', 'rollout-guardian.jsonl')
      writeFileSync(guardian, guardianHeader({ subagent: { other: 'guardian' } }))
      h.evidence.files = () => [guardian, h.path]
      const callsBefore = h.evidence.calls
      const workspace = await h.service.getWorkspaceByIdAsync(h.workspaceId)
      await (h.service as any).executeContextLifecycleCyclesAsync(workspace, [h.binding], [h.agent], [c])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'pending')
      assert.equal(h.evidence.calls - callsBefore, 0, 'no source proof is attempted for a cycle that sent no command')
      assert.equal(h.evidence.writes, 0)
    } finally { await h.close() }
  })

  for (const variant of ['multiple', 'non-open', 'missing-boundary', 'pre-cycle', 'future', 'generation', 'parent', 'inode', 'binding',
    'guardian-only', 'guardian-unknown', 'guardian-unclassified', 'guardian-malformed', 'guardian-inode'] as const) {
    test(`${engine.name}: current-process observer refuses ${variant} and retains written command claim`, async () => {
      const h = await fixture('codex', 'native-current')
      try {
        h.evidence.providerCommand = 'codex resume sess-old'
        const c = await h.create('compact', 'command_delivered')
        const stamp = variant === 'pre-cycle' ? at(-5000) : variant === 'future' ? at(60_000) : at(-10)
        writeFileSync(h.path, variant === 'missing-boundary' ? jsonl({ type: 'session_meta', payload: { id: 'native-current' } }) + '\n' : native('native-current', stamp))
        if (variant === 'multiple') {
          const other = join(h.path, '..', 'rollout-other.jsonl')
          writeFileSync(other, native('foreign', stamp))
          h.evidence.files = () => [h.path, other]
        }
        if (variant.startsWith('guardian-')) {
          const second = join(h.path, '..', 'rollout-guardian.jsonl')
          writeFileSync(second, variant === 'guardian-malformed' ? 'not-json\n'
            : guardianHeader(variant === 'guardian-unknown' ? { subagent: { other: 'unknown' } } : variant === 'guardian-unclassified' ? undefined : { subagent: { other: 'guardian' } }))
          h.evidence.files = variant === 'guardian-only' ? () => [second] : () => [h.path, second]
          if (variant === 'guardian-inode') {
            const original = (h.service as any).options.contextResetOpenFiles
            ;(h.service as any).options.contextResetOpenFiles = (pid: number) =>
              original(pid).map((file: { path: string; inode: number }) => file.path === second ? { ...file, inode: file.inode + 1 } : file)
          }
        }
        if (variant === 'non-open') h.evidence.files = () => []
        if (variant === 'generation') h.evidence.files = () => {
          if (h.evidence.calls === 2) h.evidence.providerStart = '2026-10-03T00:00:01.000Z'
          return [h.path]
        }
        if (variant === 'parent') h.evidence.files = () => {
          if (h.evidence.calls === 2) h.evidence.providerParent = 71013
          return [h.path]
        }
        if (variant === 'inode') {
          const callsBefore = h.evidence.calls
          h.evidence.files = () => {
            if (h.evidence.calls === callsBefore + 2) {
              renameSync(h.path, `${h.path}.old`)
              writeFileSync(h.path, native('native-current', stamp))
            }
            return [h.path]
          }
        }
        if (variant === 'binding') {
          const original = h.service.getTerminalBinding.bind(h.service)
          let reads = 0
          h.service.getTerminalBinding = async (...args) => {
            const binding = await original(...args)
            return ++reads > 1 && binding ? { ...binding, id: 'replaced-binding' } : binding
          }
        }
        const workspace = await h.service.getWorkspaceByIdAsync(h.workspaceId)
        await (h.service as any).executeContextLifecycleCyclesAsync(workspace, [h.binding], [h.agent], [c])
        assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'command_delivered')
        assert.equal(h.evidence.writes, 0)
      } finally { await h.close() }
    })
  }

  test(`${engine.name}: native mapping never bypasses event time, source ownership, action or current scope`, async () => {
    const h = await fixture('codex', 'native-current')
    try {
      const c = await h.create('compact', 'command_delivered')
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary' as const, action: 'compact' as const, sourcePath: h.path }
      for (const stamp of [at(-5000), at(60_000)]) {
        writeFileSync(h.path, native('native-current', stamp))
        assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [])
      }
      writeFileSync(h.path, native('foreign-native', at(-10)))
      assert.equal((await h.service.observeContextResetAsync(input)).reason, 'reset_source_unverified')
      writeFileSync(h.path, native('native-current', at(-10)))
      h.evidence.files = () => []
      assert.equal((await h.service.observeContextResetAsync(input)).reason, 'reset_source_unverified')
      h.evidence.files = () => [h.path]
      assert.equal((await h.service.observeContextResetAsync({ ...input, sessionId: 'foreign-runtime' })).reason, 'identity_or_binding_mismatch')
      assert.equal((await h.service.observeContextResetAsync({ ...input, action: 'clear' })).reason, 'unsupported_native_reset')
      await h.run('UPDATE terminal_bindings SET tmux_pane_id = ? WHERE id = ?', ['%900008', h.binding.id])
      assert.equal((await h.service.observeContextResetAsync(input)).reason, 'identity_or_binding_mismatch')
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'command_delivered')
    } finally { await h.close() }
  })

  test(`${engine.name}: provider generation or canonical binding changing after source read refuses completion`, async () => {
    for (const change of ['generation', 'binding', 'source'] as const) {
      const h = await fixture('codex', 'native-current')
      try {
        const c = await h.create('compact', 'command_delivered')
        writeFileSync(h.path, native('native-current', at(-10)))
        if (change === 'generation') h.evidence.files = () => {
          h.evidence.providerStart = '2026-10-03T00:00:01.000Z'
          return [h.path]
        }
        else if (change === 'source') h.evidence.files = () => {
          if (h.evidence.calls === 2) {
            renameSync(h.path, `${h.path}.old`)
            writeFileSync(h.path, native('native-current', at(-10)))
          }
          return [h.path]
        }
        else {
          const original = h.service.getTerminalBinding.bind(h.service)
          let reads = 0
          h.service.getTerminalBinding = async (...args) => {
            const binding = await original(...args)
            return ++reads > 1 && binding ? { ...binding, id: 'changed-binding' } : binding
          }
        }
        const result = await h.service.observeContextResetAsync({ workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary', action: 'compact', sourcePath: h.path })
        assert.equal(result.reason, 'reset_source_unverified', change)
        assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'command_delivered')
      } finally { await h.close() }
    }
  })

  test(`${engine.name}: large native compact JSONL record closes only its matching cycle and refuses later requests`, async () => {
    const h = await fixture()
    const dir = mkdtempSync(join(tmpdir(), 'cq386-large-compact-'))
    try {
      const c = await h.create()
      const observedAt = at(-10)
      const sourcePath = join(dir, 'rollout.jsonl')
      writeFileSync(sourcePath, jsonl(
        { type: 'session_meta', payload: { id: 'sess-old' } },
        { timestamp: observedAt, ordinal: 1, type: 'compacted', payload: { replacement_history: 'x'.repeat(18 * 1024 * 1024) } }
      ))
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary' as const, action: 'compact' as const, sourcePath }
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [c.id])
      const completed = (await lifecycle.getCycle(h.deps, c.id))!
      assert.equal(completed.status, 'completed')
      assert.equal(completed.completedAt, observedAt)
      let clock = Date.now() + 21 * 60_000
      const delivered: string[] = []
      const policyDeps = {
        now: () => clock, getLastDirective: () => undefined, setLastDirective: () => {}, recordCompactDirectiveEventAsync: async () => {},
        injectCompactDirectiveAsync: async ({ prompt }: { prompt: string }) => { delivered.push(prompt); return { ok: true } },
        lifecycle: { openCycles: [completed], createCycleAsync: async (input: object) => ({ ...completed, ...input, id: 'fresh', status: 'pending', issuedAt: new Date(clock).toISOString() }), markDeliveredAsync: async () => {}, supersedeAsync: async () => {}, recordOutcomeAsync: async () => {} }
      }
      const evaluate = (sourceEventAt: string) => evaluateAndInjectContextPolicyAsync(policyDeps as never, {
        workspace: { id: h.workspaceId, metadata: { contextPolicy: { mode: 'advisory', cooldownMinutes: 20 } } },
        agents: [{ id: h.agent.id, family: 'codex', status: 'active', sessionId: 'sess-old' }],
        bindings: [{ ...h.binding, status: 'live', contextUsage: { pct: 90, source: 'codex-rollout', measuredAt: new Date(clock).toISOString(), sourceEventAt } }]
      } as never)
      await evaluate(observedAt)
      assert.equal(delivered.length, 0, 'old/reordered usage stays fenced after the real large-record reset')
      await evaluate(new Date(clock).toISOString())
      assert.equal(delivered.length, 1, 'a genuine fresh threshold after cooldown creates a checkpoint request')
      assert.match(delivered[0], /^codorq-compact:/)
      assert.notEqual(delivered[0], '/compact', 'advisory never sends the slash command')
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [], 'duplicate boundary is idempotent')
      const later = await h.create()
      await h.run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(0), later.id])
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [], 'old boundary cannot close a later request')
      await h.run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(-1000), later.id])
      writeFileSync(sourcePath, jsonl(
        { type: 'session_meta', payload: { id: 'sess-old' } },
        { type: 'compacted', timestamp: at(-10), payload: { replacement_history: 'x'.repeat(33 * 1024 * 1024) } }
      ))
      assert.equal((await h.service.observeContextResetAsync(input)).reason, 'missing_explicit_compact_boundary', 'oversized record remains unavailable beyond the documented bounded scan')
    } finally { await h.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  test(`${engine.name}: native compaction closes only exact cycle, survives restart as a fence and is idempotent`, async () => {
    const h = await fixture()
    try {
      const c = await h.create()
      const foreign = await lifecycle.createCycle(h.deps, { ...c, agentId: 'foreign-agent', bindingId: 'foreign-binding' })
      writeFileSync(h.path, native('sess-old', at(-10)))
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary' as const, action: 'compact' as const, sourcePath: h.path }
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [c.id])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'completed')
      assert.equal((await lifecycle.getCycle(h.deps, foreign.id))?.status, 'pending')
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [])
      assert.equal((await lifecycle.listObservedResetFences(h.deps, h.workspaceId))[0].id, c.id)
      const later = await h.create()
      // Replay of the old explicit event cannot close a new cycle issued after it.
      await h.run('UPDATE context_lifecycle_cycles SET issued_at = ? WHERE id = ?', [at(), later.id])
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [])
      assert.equal((await lifecycle.getCycle(h.deps, later.id))?.status, 'awaiting_operator')
    } finally { await h.close() }
  })

  test(`${engine.name}: submitted compact waits for a real boundary and then closes once`, async () => {
    const h = await fixture()
    try {
      const c = await h.create('compact', 'command_delivered')
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary' as const, action: 'compact' as const, sourcePath: h.path }
      writeFileSync(h.path, jsonl({ type: 'session_meta', payload: { id: 'sess-old' } }, { type: 'response_item', payload: { text: '/compact submitted' } }))
      assert.equal((await h.service.observeContextResetAsync(input)).ok, false)
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'command_delivered')
      writeFileSync(h.path, native('sess-old', at(-10)))
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [c.id])
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [])
    } finally { await h.close() }
  })

  test(`${engine.name}: stale, future, foreign source and changed binding never reconcile`, async () => {
    const h = await fixture()
    try {
      const c = await h.create()
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'native_boundary' as const, action: 'compact' as const, sourcePath: h.path }
      for (const [identity, stamp] of [['sess-other', at(-10)], ['sess-old', at(-1200)], ['sess-old', at(1000)], ['sess-old', at(-6 * 60_000)]]) {
        writeFileSync(h.path, native(identity, stamp))
        assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [])
      }
      writeFileSync(h.path, native('sess-old', at(-10)))
      await h.run('UPDATE terminal_bindings SET tmux_pane_id = ? WHERE id = ?', ['%900008', h.binding.id])
      assert.equal((await h.service.observeContextResetAsync(input)).ok, false)
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'awaiting_operator')
    } finally { await h.close() }
  })

  test(`${engine.name}: driven clear retains the re-onboarding obligation; compact cannot satisfy clear`, async () => {
    const h = await fixture()
    try {
      const c = await h.create('clear', 'command_delivered')
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', bindingId: h.binding.id, tmuxPaneId: '%900007', family: 'codex', action: 'clear' as const, observedAt: at(-10), source: 'session_start' as const, nowMs: Date.now() }
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, input), [])
      assert.equal((await lifecycle.getCycle(h.deps, c.id))?.status, 'command_delivered')
      assert.deepEqual(await lifecycle.reconcileObservedReset(h.deps, { ...input, action: 'compact' }), [])
    } finally { await h.close() }
  })

  test(`${engine.name}: explicit compact hook needs client ancestry and transcript boundary`, async () => {
    const h = await fixture('claude')
    try {
      const c = await h.create()
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-old', source: 'session_start' as const, action: 'compact' as const, sourcePath: h.path, tmuxPaneId: '%900007', callerPid: 71013 }
      writeFileSync(h.path, jsonl({ type: 'system', subtype: 'compact_boundary', sessionId: 'sess-old', timestamp: at(-10) }))
      assert.equal((await h.service.observeContextResetAsync({ ...input, callerPid: 71014 })).ok, false)
      assert.equal((await h.service.observeContextResetAsync({ ...input, sourcePath: undefined })).ok, false)
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [c.id])
    } finally { await h.close() }
  })

  for (const action of ['clear', 'compact'] as const) test(`${engine.name}: ${action} session rotation requires the same process lifetime and cannot replay into later cycles`, async () => {
    const h = await fixture('claude')
    try {
      const c = await h.create(action)
      // Model successful clear registration without changing any production session or pane.
      await h.run('UPDATE agent_instances SET session_id = ? WHERE id = ?', ['sess-new', h.agent.id])
      await h.service.startRuntimeSessionAsync({ workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-new' })
      await h.run('UPDATE terminal_bindings SET session_id = ? WHERE id = ?', ['sess-new', h.binding.id])
      await h.run('UPDATE sessions SET pid = ?, process_start_time = ?, metadata_json = ? WHERE id = ?', [process.pid, '2026-10-03T00:00:01.000Z', JSON.stringify({ primaryPaneId: '%900007' }), 'sess-new'])
      if (action === 'compact') writeFileSync(h.path, jsonl({ type: 'system', subtype: 'compact_boundary', sessionId: 'sess-new', timestamp: at(-10) }))
      const input = { workspaceId: h.workspaceId, agentId: h.agent.id, sessionId: 'sess-new', source: 'session_start' as const, action, tmuxPaneId: '%900007', callerPid: 71013, sourcePath: h.path }
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [], 'recycled pid lifetime is insufficient')
      await h.run('UPDATE sessions SET process_start_time = ? WHERE id = ?', ['2026-10-03T00:00:00.000Z', 'sess-new'])
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [c.id])
      const later = await lifecycle.createCycle(h.deps, { ...c, sessionId: 'sess-new' })
      assert.deepEqual((await h.service.observeContextResetAsync(input)).completedCycleIds, [])
      assert.equal((await lifecycle.getCycle(h.deps, later.id))?.status, 'pending')
    } finally { await h.close() }
  })
}

test('explicit boundary parser ignores textual mentions, percentages and foreign sessions', () => {
  const stamp = at(-10)
  assert.equal(parseContextResetBoundary({ head: native('foreign', stamp), tail: native('foreign', stamp), family: 'codex', sessionId: 'own' }), null)
  assert.equal(parseContextResetBoundary({ head: native('own', stamp), tail: jsonl({ type: 'response_item', payload: { text: 'compacted 7%' } }), family: 'codex', sessionId: 'own' }), null)
  assert.equal(parseContextResetBoundary({ head: '', tail: jsonl({ type: 'system', subtype: 'compact_boundary', sessionId: 'foreign', timestamp: stamp }), family: 'claude', sessionId: 'own' }), null)
  const source = jsonl({ type: 'session_meta', payload: { session_id: 'own' } }, { type: 'compacted', timestamp: stamp, payload: {} })
  assert.deepEqual(parseContextResetBoundary({ head: source, tail: source, family: 'codex', sessionId: 'own' }), { action: 'compact', observedAt: stamp })
})

test('source usage timestamp stays old when a rollout is reread after compaction', () => {
  const stamp = at(-1000)
  const source = jsonl({ type: 'event_msg', timestamp: stamp, payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 180000 }, model_context_window: 200000 } } }, { type: 'compacted', timestamp: at(-10), payload: {} })
  const usage = sampleCodexContextUsage({ readFileText: () => source, now: () => Date.now() }, { rolloutPath: 'fixture' })!
  assert.equal(usage.sourceEventAt, stamp)
  assert.ok(Date.parse(usage.measuredAt) > Date.parse(stamp))
})

test('reset fences reject old/reordered/unknown samples, retain cooldown and permit a fresh threshold warning', async () => {
  const now = Date.now()
  const resetAt = new Date(now - 1000).toISOString()
  const reset = { id: 'reset', agentId: 'agent', bindingId: 'binding', sessionId: 'session', family: 'codex', action: 'compact' as const, status: 'completed', pct: 88, issuedAt: new Date(now - 2000).toISOString(), completedAt: resetAt, lastOutcome: 'completed:observed_native_boundary' }
  const delivered: string[] = []
  const times = new Map()
  let clock = now
  const deps = {
    now: () => clock, getLastDirective: (id: string) => times.get(id), setLastDirective: (id: string, value: unknown) => { times.set(id, value) },
    recordCompactDirectiveEventAsync: async () => {}, injectCompactDirectiveAsync: async ({ prompt }: { prompt: string }) => { delivered.push(prompt); return { ok: true } },
    lifecycle: { openCycles: [reset], createCycleAsync: async (input: object) => ({ ...reset, ...input, id: 'new-cycle', status: 'pending', issuedAt: new Date(clock).toISOString() }), markDeliveredAsync: async () => {}, supersedeAsync: async () => {}, recordOutcomeAsync: async () => {} }
  }
  const input = (pct: number, sourceEventAt?: string) => ({
    workspace: { id: 'ws', metadata: { contextPolicy: { mode: 'advisory', cooldownMinutes: 20 } } },
    agents: [{ id: 'agent', family: 'codex', status: 'active' }],
    bindings: [{ id: 'binding', agentId: 'agent', sessionId: 'session', status: 'live', contextUsage: { pct, source: 'codex-rollout', measuredAt: new Date(clock).toISOString(), sourceEventAt } }]
  })
  const evaluate = (pct: number, sourceEventAt?: string) => evaluateAndInjectContextPolicyAsync(deps as never, input(pct, sourceEventAt) as never)
  for (const sample of [undefined, 'invalid', new Date(now - 5000).toISOString(), resetAt, new Date(now + 5000).toISOString()]) await evaluate(88, sample)
  assert.equal(delivered.length, 0)
  await evaluate(7, new Date(now).toISOString())
  await evaluate(88, new Date(now).toISOString())
  assert.equal(delivered.length, 0, 'normal cooldown is retained')
  clock += 21 * 60_000
  await evaluate(88, new Date(clock).toISOString())
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /^codorq-compact:/)
  await evaluate(88, new Date(clock).toISOString())
  assert.equal(delivered.length, 1, 'no warning storm')
  assert.ok(!delivered.some(text => text === '/compact' || text === '/clear'), 'advisory never executes slash commands')
})

for (const action of ['compact', 'clear'] as const) test(`SessionStart ${action} preserves checkpoint restoration even when reset proof is refused`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-reset-hook-'))
  try {
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
    cpSync(new URL('../scripts/lib', import.meta.url), join(dir, 'scripts/lib'), { recursive: true })
    cpSync(new URL('../scripts/session-start-summary.mjs', import.meta.url), join(dir, 'scripts/session-start-summary.mjs'))
    // This fixture replaces only external pane discovery and backend effects, never the helper
    // under test. No operator pane, runtime database, proof or channel state is accessed.
    writeFileSync(join(dir, 'scripts/lib/current-tmux-pane.mjs'), "export function resolveCurrentTmuxPane() { return '%900007' }")
    writeFileSync(join(dir, 'dist/index.js'), `
      import { appendFileSync } from 'node:fs'
      const args = process.argv.slice(2)
      appendFileSync(process.env.RESET_FIXTURE_CALLS, JSON.stringify(args) + '\\n')
      const result = args[0] === 'workspace-bootstrap'
        ? { ok: true, bootstrap: { workspace: { id: 'ws-hook', title: 'fixture' }, me: { id: 'agent-hook', sessionId: 'session-hook', roles: ['dev'] }, tasks: {} } }
        : args[0] === 'agent-checkpoint-get'
          ? { ok: true, continuation: { kind: 'inline', data: { state: 'available', workspaceId: 'ws-hook', agentId: 'agent-hook', checkpointId: 'checkpoint-hook', sessionCorrelation: 'checkpoint_record', checkpoint: { recordId: 'checkpoint-hook', sessionId: 'session-hook', activeTaskId: 'task-kept', status: 'in_progress', nextSteps: ['continue exact work'] } } } }
          : { ok: false, reason: 'fixture_unverified_boundary' }
      console.log(JSON.stringify(result))
    `)
    const callsPath = join(dir, 'calls.jsonl')
    const result = spawnSync(process.execPath, [join(dir, 'scripts/session-start-summary.mjs'), '--agent', 'claude'], {
      cwd: dir, input: JSON.stringify({ source: action, session_id: 'session-hook', workspace_id: 'ws-hook', transcript_path: '/fixture/transcript' }), encoding: 'utf8',
      env: { ...process.env, TMUX: 'fixture', TMUX_PANE: '%900007', CODORQ_AGENT_ID: 'agent-hook', CODORQ_CHANNEL_STATE_DIR: join(dir, 'empty-state'), CODORQ_AUTO_SYNC_CLAUDE_MEMORY: '0', RESET_FIXTURE_CALLS: callsPath, CODORQ_CAPTURE_LOG_DIR: join(dir, 'capture') }
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /context-reset.*fixture_unverified_boundary/)
    const receipts = readdirSync(join(dir, 'capture')).flatMap(file => readFileSync(join(dir, 'capture', file), 'utf8').trim().split('\n'))
      .map(line => JSON.parse(line)).filter(entry => entry.trigger === 'session_start_reset')
    assert.equal(receipts.length, 1, 'one receipt per reset observation')
    assert.deepEqual(Object.keys(receipts[0]).sort(), ['action', 'agentId', 'at', 'completedCount', 'family', 'reason', 'sessionId', 'status', 'tmuxPane', 'trigger'])
    assert.deepEqual({ ...receipts[0], at: undefined }, { at: undefined, trigger: 'session_start_reset', family: 'claude', action, status: 'refused', reason: 'unrecognized', completedCount: 0, agentId: 'agent-hook', sessionId: 'session-hook', tmuxPane: '%900007' })
    assert.doesNotMatch(JSON.stringify(receipts), /fixture\/transcript|fixture_unverified_boundary/)
    assert.match(result.stdout, /task-kept/)
    assert.match(result.stdout, /continue exact work/)
    const calls = readFileSync(callsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    const reset = calls.find(args => args[0] === 'context-reset-observed')!
    assert.ok(reset)
    assert.equal(reset[reset.indexOf('--session') + 1], 'session-hook')
    assert.equal(reset[reset.indexOf('--action') + 1], action)
    assert.equal(reset[reset.indexOf('--tmux-pane') + 1], '%900007')
    assert.ok(calls.findIndex(args => args[0] === 'agent-checkpoint-get') > calls.indexOf(reset))
    const checkpoint = calls.find(args => args[0] === 'agent-checkpoint-get')!
    assert.ok(checkpoint.includes('--delivery'))
    assert.equal(checkpoint[checkpoint.indexOf('--session') + 1], 'session-hook')
    assert.doesNotMatch(result.stdout, /retrieval unavailable/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('submitted compact exposes completion verification instead of a second command', () => {
  const cycle = { id: 'cycle', agentId: 'agent', bindingId: 'binding', sessionId: 'session', family: 'codex', action: 'compact' as const, status: 'command_delivered', pct: 93, issuedAt: at(-1000), lastOutcome: 'command_delivered' }
  const checks = deriveContextLifecycleChecks({ cycles: [cycle], agents: [{ id: 'agent', displayName: 'fixture' }], nowMs: Date.now() })
  assert.equal(checks.length, 1)
  assert.match(checks[0].title, /^Verify \/compact completion/)
  assert.match(checks[0].detail, /no reset receipt has been observed/)
})
