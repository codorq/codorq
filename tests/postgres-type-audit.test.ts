
import assert from 'node:assert';
import test from 'node:test';
import { MemoryDb } from '../src/db/index.js';
import { MemoryService } from '../src/core/service.js';
import { listActiveAgentOperatorLabelsPostgres } from '../src/core/register-identity-reads.js';
import { HEARTBEAT_TTL_EXPIRED_EXIT_REASON, REVIVABLE_EXIT_REASON_VALUES } from '../src/core/agent-liveness.js';
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js';
import { providerProcessFixture } from './support/provider-process-fixture.js';
import * as pg from 'pg';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// MemoryDb checks <dataDir>/core-auth before any adapter exists; give these fake-pool
// fixtures a private empty data directory instead of an undefined path.
const auditDataDir = mkdtempSync(join(tmpdir(), 'codorq-pg-type-audit-'));

test('Postgres query audit: searchMemoryDocsFullText should use archived = 0', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = [];
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values });
      return { rows: [], rowCount: 0 };
    }
  } as unknown as pg.Pool;

  const memDb = new MemoryDb({
    dbEngine: 'postgres',
    dataDir: auditDataDir,
    postgres: { url: 'postgres://localhost:5432/test' }
  } as any);
  
  // Inject fake pool
  (memDb.getAdapter() as any).pool = fakePool;

  const service = new MemoryService(memDb);
  
  // Trigger search
  await service.searchMemory('test', { scope: 'global' });

  const searchQueries = captured.filter(q => q.text.includes('FROM memory_docs'));
  assert.ok(searchQueries.length > 0, 'Should have issued a search query');
  
  for (const q of searchQueries) {
    assert.ok(!q.text.includes('archived = false'), 'SQL should not contain "archived = false"');
    assert.ok(q.text.includes('archived = 0'), 'SQL should contain "archived = 0"');
  }
});

test('Postgres query audit: listWorkspaceDigestMemoryAsync should use archived = 0', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = [];
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values });
      if (text.includes('FROM workspaces')) {
        return { rows: [{ id: 'test-ws', title: 'Test Workspace', namespace: 'work', primary_path: '/path', status: 'active', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }], rowCount: 1 };
      }
      if (text.includes('FROM workspace_paths')) {
        return { rows: [{ path: '/path' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  } as unknown as pg.Pool;

  const memDb = new MemoryDb({
    dbEngine: 'postgres',
    dataDir: auditDataDir,
    postgres: { url: 'postgres://localhost:5432/test' }
  } as any);
  
  (memDb.getAdapter() as any).pool = fakePool;
  const service = new MemoryService(memDb);

  await service.workspaceBrief('test-ws');

  const digestQueries = captured.filter(q => q.text.includes('FROM memory_docs') && q.text.includes('WHERE archived = 0'));
  assert.ok(digestQueries.length > 0, 'Should have issued a digest memory query with archived = 0');
  assert.ok(!digestQueries.some(q => q.text.includes('archived = false')), 'SQL should not contain "archived = false"');
});

test('Postgres result audit: recoverTasksFromStaleAssignmentsPostgres should handle is_lead as integer', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = [];
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values });
      if (text.includes('FROM agent_instances')) {
        return {
          rows: [
            { id: 'agent-1', family: 'antigravity', roleJson: '["lead", "dev"]', isLead: 1 } // Note: 1 instead of true
          ],
          rowCount: 1
        };
      }
      if (text.includes('FROM tasks')) {
        return {
          rows: [
            { id: 'task-1', title: 'Test Task', status: 'ready', metadataJson: JSON.stringify({ assignedAgentId: 'stale-1', requiredRoles: ['dev'] }) }
          ],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    }
  } as unknown as pg.Pool;

  const memDb = new MemoryDb({
    dbEngine: 'postgres',
    dataDir: auditDataDir,
    postgres: { url: 'postgres://localhost:5432/test' }
  } as any);
  
  (memDb.getAdapter() as any).pool = fakePool;
  const service = new MemoryService(memDb);

  // We need to trigger a stale recovery. 
  // We'll mock the queries to make 'stale-1' appear stale.
  const originalPoolQuery = fakePool.query;
  fakePool.query = (async (text: string, values: unknown[] = []) => {
    captured.push({ text, values });
    // console.log('SQL:', text.trim().replace(/\s+/g, ' ').substring(0, 100));
    // The recovery write carries a live-assignee guard, so it also reads agent_instances;
    // it has to be recognised before the roster branches below.
    if (text.includes('UPDATE tasks')) {
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM agent_instances') && text.includes('status = \'active\'') && text.includes('is_lead = 1')) {
       return { rows: [], rowCount: 0 };
    }
    if (text.includes('SELECT ai.id, ai.family') && text.includes('ai.is_lead AS "isLead"')) {
      return {
        rows: [
          { id: 'agent-1', family: 'antigravity', roleJson: '["lead", "dev"]', isLead: 1 }
        ],
        rowCount: 1
      };
    }
    if (text.includes('FROM agent_instances') && text.includes('status = \'active\'')) {
      return {
        rows: [
          { id: 'stale-1', workspace_id: 'test-ws', family: 'antigravity' }
        ],
        rowCount: 1
      };
    }
    if (text.includes('UPDATE agent_instances SET status = \'expired\'')) {
      return { rowCount: 1 };
    }
    if (text.includes('FROM workspaces') && text.includes('lead_state')) {
       return { rows: [{ lead_state: 'provisional' }], rowCount: 1 };
    }
    if (text.includes('FROM tasks') && text.includes('list_id = $1')) {
      return {
        rows: [
          { id: 'task-1', title: 'Test Task', status: 'ready', metadataJson: JSON.stringify({ assignedAgentId: 'stale-1', requiredRoles: ['dev'], assignmentRecoveredFrom: 'agent-1' }) }
        ],
        rowCount: 1
      };
    }
    return originalPoolQuery(text, values);
  }) as unknown as typeof fakePool.query;

  await service.expireStaleAgents('test-ws');

  const updateQueries = captured.filter(q => q.text.includes('UPDATE tasks'));
  console.log('Captured queries:', captured.length);
  console.log('Update queries:', updateQueries.length);
  assert.ok(updateQueries.length > 0, 'Should have recovered the task');
  assert.ok(
    updateQueries.some(q => String(q.values[1]).includes('"assignedAgentId":"agent-1"')),
    'Should have assigned task to agent-1'
  );
});

test('Postgres audit: stale blocked sweep heals legacy assignment recovery block to review stage', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = []
  let winsCas = true
  const taskMetadata = {
    workspaceId: 'ws-postgres-legacy-block',
    namespace: 'work',
    requiredRoles: ['reviewer'],
    routing: {
      requiredRoles: ['reviewer'],
      implementationAssignedAgentId: 'impl-1',
      implementationRequiredRoles: ['dev']
    },
    assignmentRecoveredFrom: 'expired-reviewer',
    blockedReason: 'assignment_recovery_no_replacement',
    acceptanceCriteria: ['ac1'],
    testPlan: ['tp1']
  }
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values })
      if (text.includes('FROM tasks') && text.includes("WHERE status = 'blocked'")) {
        return {
          rows: [
            {
              id: 'task-legacy-review',
              listId: 'work::workspace-ws-postgres-legacy-block',
              title: 'Legacy review block',
              rowVersion: '73',
              metadataJson: JSON.stringify(taskMetadata)
            }
          ],
          rowCount: 1
        }
      }
      if (text.includes('UPDATE tasks')) {
        assert.match(text, /WHERE id = \$5 AND xmin = \$6::xid/)
        assert.equal(values[5], '73')
        return { rows: [], rowCount: winsCas ? 1 : 0 }
      }
      if (text.includes('FROM task_dependencies')) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const memDb = new MemoryDb({
    dbEngine: 'postgres',
    dataDir: auditDataDir,
    postgres: { url: 'postgres://localhost:5432/test' }
  } as any)
  ;(memDb.getAdapter() as any).pool = fakePool
  const service = new MemoryService(memDb, { namespace: 'work' } as any)

  const recovered = await (service as any).sweepStaleBlockedTasksPostgres('2026-06-11T21:56:00.000Z', fakePool)

  assert.equal(recovered, 1)
  const update = captured.find(q => q.text.includes('UPDATE tasks') && q.text.includes('SET status = $1'))
  assert.ok(update, 'Should update the legacy blocked task')
  assert.equal(update.values[0], 'ready_for_review')
  const updatedMetadata = JSON.parse(update.values[1] as string)
  assert.equal(updatedMetadata.blockedReason, undefined)
  assert.equal(updatedMetadata.assignedAgentId, undefined)
  assert.deepEqual(updatedMetadata.requiredRoles, ['reviewer'])
  assert.deepEqual(updatedMetadata.routing.requiredRoles, ['reviewer'])
  assert.equal(updatedMetadata.routing.implementationAssignedAgentId, 'impl-1')

  const event = captured.find(q => q.text.includes('INSERT INTO task_events'))
  assert.ok(event, 'Should insert a recovery task event')
  const eventPayload = JSON.parse(event.values[5] as string)
  assert.deepEqual(eventPayload.status, { from: 'blocked', to: 'ready_for_review' })
  assert.equal(eventPayload.staleBlockedRecovery.previousAgentId, 'expired-reviewer')
  assert.equal(eventPayload.staleBlockedRecovery.legacyAssignmentRecoveryBlock, true)

  // The same versioned write losing its race must not count or publish a recovery.
  captured.length = 0
  winsCas = false
  assert.equal(await (service as any).sweepStaleBlockedTasksPostgres('2026-06-11T21:56:01.000Z', fakePool), 0)
  assert.equal(captured.filter(q => q.text.includes('UPDATE tasks')).length, 1)
  assert.equal(captured.some(q => q.text.includes('INSERT INTO task_events')), false)
})

test('Postgres query audit: listActiveAgentInstancesAsync includes live terminal bindings in roster liveness', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = []
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values })
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const memDb = new MemoryDb({
    dbEngine: 'postgres',
    dataDir: auditDataDir,
    postgres: { url: 'postgres://localhost:5432/test' }
  } as any)

  ;(memDb.getAdapter() as any).pool = fakePool
  const service = new MemoryService(memDb)

  await service.listActiveAgentInstancesAsync('ws-postgres-liveness')

  const rosterQuery = captured.find((q) => q.text.includes('FROM agent_instances ai') && q.text.includes('terminal_bindings tb'))
  assert.ok(rosterQuery, 'active roster query must join terminal_bindings')
  assert.ok(rosterQuery.text.includes('CASE WHEN tb.id IS NOT NULL THEN 1 ELSE 0 END as "hasLiveTerminalBinding"'))
  assert.ok(rosterQuery.text.includes('OR tb.id IS NOT NULL'), 'live terminal binding must satisfy the non-historical liveness clause')
})

test('Postgres query audit: agentHoldsPanePostgres matches a null window index without duplicating the parameter', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = []
  const now = new Date().toISOString()
  const fakePool = {
    connect: async () => ({ query: fakePool.query.bind(fakePool), release: () => {} }),
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values })
      if (text.includes('FROM agent_instances ai') && text.includes('WHERE ai.id = $1')) {
        return {
          rows: [{
            id: 'agent-live', workspaceId: 'ws-pane-audit', family: 'claude', displayName: 'cl-pane-audit',
            roleJson: '["dev"]', sessionId: 'sess-live', isLead: 0, leadState: null, status: 'active',
            registeredAt: now, expiresAt: null, exit_reason: null, metadataJson: '{"namespace":"work"}',
            agentUpdatedAt: now, sessionPid: null, sessionUpdatedAt: now
          }],
          rowCount: 1
        }
      }
      // The live session the identity is already bound to. It carries no pane id of its own, which
      // is what forces the reclaim check past the cheap record comparison into the pane query.
      if (text.includes('FROM sessions') && values[0] === 'sess-live') {
        return {
          rows: [{
            id: 'sess-live', agent: 'claude', agentId: 'agent-live', workspaceId: 'ws-pane-audit',
            hostId: 'host-1', pid: null, status: 'active', startedAt: now, lastHeartbeatAt: now,
            title: null, projectPath: null, updatedAt: now, metadataJson: '{"namespace":"work"}'
          }],
          rowCount: 1
        }
      }
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  const provider = providerProcessFixture([{ id: '%900314', session: 'tns-codorq', window: 0, index: 4, family: 'claude' }])
  const tmuxRunner: TmuxRunner = (args) => provider.merge(args, args[0] === 'list-panes'
    ? { status: 0, stdout: '%900314\ttns-codorq\t0\t4\tpane\t/tmp\tnode', stderr: '' }
    : { status: 0, stdout: '', stderr: '' })

  const memDb = new MemoryDb({
    dbEngine: 'postgres',
    dataDir: auditDataDir,
    postgres: { url: 'postgres://localhost:5432/test' }
  } as any)

  ;(memDb.getAdapter() as any).pool = fakePool
  const service = new MemoryService(memDb, { namespace: 'work', tmuxRunner,
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader } as any)

  // No live binding comes back, so the identity is not reclaimed from this pane and the rebind is
  // refused. The refusal is not the subject here; the pane query it issued on the way is.
  await assert.rejects(
    service.startRuntimeSessionAsync({
      workspaceId: 'ws-pane-audit', agentId: 'agent-live', sessionId: 'sess-new', primaryPaneId: '%900314'
    }),
    /already live on session sess-live/
  )

  const paneQuery = captured.find((q) => q.text.includes('FROM terminal_bindings') && q.text.includes('tmux_pane_index'))
  assert.ok(paneQuery, 'the same-pane reclaim check must query terminal_bindings')
  assert.ok(
    paneQuery.text.includes('tmux_window_index IS NOT DISTINCT FROM $3'),
    'Postgres has no ? placeholder repetition, so the null-safe comparison must be IS NOT DISTINCT FROM'
  )
  // The SQLite twin passes tmux_window_index twice to emulate null-safety. Repeating it here would
  // shift tmux_pane_index onto $5 and silently never match.
  assert.deepEqual(paneQuery.values, ['agent-live', 'tns-codorq', 0, 4, '%900314'])
  assert.ok(captured.some((q) => q.text.includes('pg_advisory_lock(')))
  assert.ok(captured.some((q) => q.text.includes('pg_advisory_unlock(')), 'rejection must release the lock')
})

test('Postgres query audit: the TTL sweep passes the exit reason as its own parameter ahead of the id array', async () => {
  const stale = '2020-01-01T00:00:00.000Z'
  const staleCandidate = {
    id: 'agent-stale', workspaceId: 'ws-ttl-audit', family: 'claude', sessionId: 'sess-stale',
    agentUpdatedAt: stale, sessionPid: null, sessionUpdatedAt: stale, hasLiveBinding: false
  }

  const runSweep = async (sweep: (service: MemoryService) => Promise<unknown>) => {
    const captured: Array<{ text: string; values: unknown[] }> = []
    const fakePool = {
      query: async (text: string, values: unknown[] = []) => {
        captured.push({ text, values })
        if (text.includes('FROM agent_instances ai') && text.includes('LEFT JOIN sessions s')) {
          return { rows: [staleCandidate], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
    } as unknown as pg.Pool

    const memDb = new MemoryDb({
      dbEngine: 'postgres',
      dataDir: auditDataDir,
      postgres: { url: 'postgres://localhost:5432/test' }
    } as any)
    ;(memDb.getAdapter() as any).pool = fakePool
    await sweep(new MemoryService(memDb, { namespace: 'work' } as any))
    return captured
  }

  for (const [label, sweep] of [
    ['expireAllStaleAgentsPostgres', (service: MemoryService) => service.expireAllStaleAgents()],
    ['expireStaleAgentsPostgres', (service: MemoryService) => service.expireStaleAgents('ws-ttl-audit')]
  ] as const) {
    const captured = await runSweep(sweep)

    const expiry = captured.find((q) => q.text.includes('UPDATE agent_instances') && q.text.includes("SET status = 'expired'"))
    assert.ok(expiry, `${label} must expire the stale identity`)
    assert.ok(expiry.text.includes('exit_reason = $2'), `${label}: the exit reason is a bound parameter, not inlined SQL`)
    assert.ok(expiry.text.includes('WHERE id = ANY($3::text[])'), `${label}: adding the exit reason renumbers the id array to $3`)
    assert.equal(expiry.values[1], HEARTBEAT_TTL_EXPIRED_EXIT_REASON)
    assert.deepEqual(expiry.values[2], ['agent-stale'])

    // The session detach keeps its own numbering; only the identity write gained a parameter.
    const detach = captured.find((q) => q.text.includes('UPDATE sessions') && q.text.includes('agent_id = NULL'))
    assert.ok(detach, `${label} must detach the expired identity's session`)
    assert.ok(detach.text.includes('WHERE agent_id = ANY($2::text[])'), `${label}: session detach still binds the id array at $2`)
    assert.deepEqual(detach.values[1], ['agent-stale'])
  }
})

test('Postgres query audit: listActiveAgentOperatorLabelsPostgres binds revivable exit reasons as an array parameter', async () => {
  const captured: Array<{ text: string; values: unknown[] }> = []
  const fakePool = {
    query: async (text: string, values: unknown[] = []) => {
      captured.push({ text, values })
      return { rows: [], rowCount: 0 }
    }
  } as unknown as pg.Pool

  await listActiveAgentOperatorLabelsPostgres(fakePool, 'ws-label-audit', 'agent-self')
  await listActiveAgentOperatorLabelsPostgres(fakePool, 'ws-label-audit', null)

  const [excluding, including] = captured
  assert.ok(excluding, 'the exclude-self variant must issue a query')
  // SQLite expands one ? per revivable reason; Postgres binds the whole list as a single text[],
  // so the cutoff and the excluded id sit at fixed positions no matter how many reasons exist.
  assert.ok(excluding.text.includes('exit_reason = ANY($2::text[])'), 'revivable reasons bind as a single array parameter')
  assert.ok(excluding.text.includes('expires_at >= $3'), 'the reservation cutoff follows the reason array at $3')
  assert.ok(excluding.text.includes('id != $4'), 'the excluded id is renumbered to $4 behind the array')
  assert.equal(excluding.values.length, 4)
  assert.deepEqual(excluding.values[1], [...REVIVABLE_EXIT_REASON_VALUES])
  assert.equal(excluding.values[3], 'agent-self')

  assert.ok(including, 'the include-all variant must issue a query')
  assert.equal(including.values.length, 3, 'without an excluded id the array parameter still occupies $2')
  assert.ok(!including.text.includes('$4'), 'no $4 placeholder may survive when no id is excluded')
})
