import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('test isolation guard: ws-* fixtures never create directories under real ~/.codorq', async () => {
  const realCodorqDir = resolve(homedir(), '.codorq')
  const prevCodorqDir = process.env.CODORQ_DIR
  const prevDataDir = process.env.CODORQ_DATA_DIR
  const prevChannelDir = process.env.CODORQ_CHANNEL_STATE_DIR
  const wsId = `ws-isolation-guard-${process.pid}-${Date.now()}`
  const symlinkRoot = mkdtempSync(join(tmpdir(), 'codorq-symlink-guard-'))
  const symlinkAlias = join(symlinkRoot, 'alias-codorq')
  mkdirSync(realCodorqDir, { recursive: true })
  symlinkSync(realCodorqDir, symlinkAlias)

  try {
    // Even if CODORQ_DIR is a symlink inside tmpdir pointing to real ~/.codorq, isolation must redirect it
    process.env.CODORQ_DIR = symlinkAlias
    process.env.CODORQ_CHANNEL_STATE_DIR = join(realCodorqDir, 'channel-state')
    const db = await createTestMemoryDb()
    try {
      const isolatedDir = realpathSync(process.env.CODORQ_DIR || '')
      assert.notEqual(isolatedDir, realpathSync(realCodorqDir), 'CODORQ_DIR must be redirected away from ~/.codorq')
      assert.ok(isolatedDir.startsWith(realpathSync(tmpdir())), `CODORQ_DIR must live under tmpdir: ${isolatedDir}`)
      assert.equal(realpathSync(process.env.CODORQ_DATA_DIR || ''), isolatedDir)
      assert.equal(process.env.CODORQ_CHANNEL_STATE_DIR, undefined, 'live CODORQ_CHANNEL_STATE_DIR must be cleared so dataDir/CODORQ_DIR takes effect')

      const service = new MemoryService(db)
      await service.upsertWorkspaceAsync({ id: wsId, title: 'Isolation Guard', paths: [join(isolatedDir, wsId)] })
      const agent = await service.registerAgentInstance({
        workspaceId: wsId,
        family: 'codex',
        roles: ['dev'],
        sessionId: `${wsId}-sess`
      })
      await service.startRuntimeSessionAsync({
        workspaceId: wsId,
        agentId: agent.id,
        sessionId: `${wsId}-sess`
      })
      service.createTask({
        listId: `work::workspace-${wsId}`,
        title: 'Guard task',
        status: 'ready',
        priority: 3,
        metadata: {
          workspaceId: wsId,
          requiredRoles: ['dev'],
          assignedAgentId: agent.id,
          acceptanceCriteria: ['isolated'],
          testPlan: ['guard test']
        }
      })
      await service.workspaceMyWork(wsId, agent.id)

      assert.equal(existsSync(join(realCodorqDir, 'worktrees', wsId)), false, 'must not create worktrees/<ws-*> in ~/.codorq')
      assert.equal(existsSync(join(realCodorqDir, 'workspaces', wsId)), false, 'must not create workspaces/<ws-*> in ~/.codorq')
      assert.equal(existsSync(join(isolatedDir, 'workspaces', wsId)), true, 'must write workspace mirrors under isolated CODORQ_DIR')
    } finally {
      await db.close()
    }
  } finally {
    rmSync(symlinkRoot, { recursive: true, force: true })
    if (prevCodorqDir === undefined) delete process.env.CODORQ_DIR
    else process.env.CODORQ_DIR = prevCodorqDir
    if (prevDataDir === undefined) delete process.env.CODORQ_DATA_DIR
    else process.env.CODORQ_DATA_DIR = prevDataDir
    if (prevChannelDir === undefined) delete process.env.CODORQ_CHANNEL_STATE_DIR
    else process.env.CODORQ_CHANNEL_STATE_DIR = prevChannelDir
  }
})
