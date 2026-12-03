
import assert from 'node:assert';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createTestMemoryDb } from './support/memory-db.js';
import { MemoryService } from '../src/core/service.js';

test('repro: warm-start v2 reclaim with heartbeat lag (30s window)', async () => {
  const db = await createTestMemoryDb();
  const service = new MemoryService(db);
  const workspaceId = 'test-ws';
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Test Workspace', paths: ['/path'] });

  // 1. Register predecessor agent A
  const agentA = await service.registerAgentInstance({
    workspaceId,
    family: 'antigravity',
    roles: ['dev'],
    metadata: { displayName: 'agent-A' }
  });
  
  const sessionIdA = randomUUID();
  await service.startRuntimeSessionAsync({
    workspaceId,
    agentId: agentA.id,
    sessionId: sessionIdA
  });

  // 2. Predecessor is "live" (updated_at is fresh)
  // Wait 1s and simulate death via markAgentTransportDeadAsync
  // This moves status to 'transport_dead' and session status to 'detached'
  await service.markAgentTransportDeadAsync(sessionIdA);

  // Check state
  const instanceA = (await service.listRegisteredAgentsAsync(workspaceId)).find(a => a.id === agentA.id);
  assert.equal(instanceA?.status, 'transport_dead', 'Agent A should be transport_dead');

  // 3. Successor agent B tries to warm-start from A
  // The query in service.ts:5616-5633 checks:
  // (ai.status = 'expired' OR (ai.status = 'active' AND s.id IS NULL))
  // BUT markAgentTransportDeadAsync sets status = 'transport_dead'
  
  const agentB = await service.registerAgentInstance({
    workspaceId,
    family: 'antigravity',
    roles: ['dev'],
    metadata: { warmStartFrom: agentA.id, displayName: 'agent-B' }
  });

  assert.equal(agentB.id, agentA.id, 'Agent B should have reclaimed Agent A id');
});
