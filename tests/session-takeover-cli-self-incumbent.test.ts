import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'

// Task c52a9bbc. An agent that restarted its conversation in its own pane ran `session-takeover`
// and was told to close the pane holding the incumbent pid, which was its own process. The
// self-incumbent refusal depends on the CLI passing its own pid, so this drives the real CLI: its
// parent is this test process, recorded as the incumbent, under a stub pane rooted at our parent.

test('session-takeover from inside the incumbent process says so instead of asking to close its pane', async () => {
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'codorq-takeover-self-cli-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  const config = buildTestMemoryConfig({ dataDir, dbPath: join(dataDir, 'memory.db') })
  const db = await createTestMemoryDb(config)
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: config.semantic })
  try {
    service.upsertWorkspace({ id: 'ws-self', title: 'Self takeover', paths: [root] })
    const agent = await service.registerAgentInstance({ workspaceId: 'ws-self', family: 'antigravity', roles: ['dev'], sessionId: 'sess-first-conversation' })
    await service.startRuntimeSessionAsync({ workspaceId: 'ws-self', agentId: agent.id, sessionId: 'sess-first-conversation' })
    db.raw().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(process.pid, 'sess-first-conversation')
    const approval = await service.createApprovalRequestAsync({
      workspaceId: 'ws-self',
      sessionId: 'sess-first-conversation',
      agentId: agent.id,
      requestType: 'identity_takeover',
      description: 'takeover for test',
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      metadata: { takeover: { workspaceId: 'ws-self', agentId: agent.id, incumbentSessionId: 'sess-first-conversation', targetSessionId: 'sess-second-conversation' } }
    })
    await service.resolveApprovalRequestAsync({ id: approval.id, status: 'approved', decidedBy: 'operator' }, { route: 'operator_ui' })

    const binDir = join(root, 'bin')
    mkdirSync(binDir)
    writeFileSync(join(binDir, 'tmux'), `#!/bin/sh\ncase "$*" in *pane_pid*) echo ${process.ppid}; exit 0 ;; esac\nexit 1\n`)
    chmodSync(join(binDir, 'tmux'), 0o755)

    const result = spawnSync(process.execPath, [
      '--import', 'tsx', join(repo, 'src/index.ts'), 'session-takeover',
      '--workspace', 'ws-self', '--agent-id', agent.id, '--session-id', 'sess-second-conversation',
      '--pane', '%900301', '--approval-id', approval.id
    ], {
      cwd: repo,
      encoding: 'utf-8',
      timeout: 30000,
      env: { ...process.env, NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite', CODORQ_DIR: dataDir, CODORQ_NAMESPACE: 'work',
        CODORQ_LOGGING_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false',
        CODORQ_TMUX_BIN: join(binDir, 'tmux'), TMUX: '/missing-takeover-test,0,0' }
    })

    assert.notEqual(result.status, 0, 'the takeover must be refused')
    assert.match(result.stderr, /is this caller's own process in pane %900301/, result.stderr)
    assert.doesNotMatch(result.stderr, /Close that pane/)
    const session = db.raw().prepare('SELECT status, agent_id as agentId FROM sessions WHERE id = ?').get('sess-first-conversation') as { status: string; agentId: string | null }
    assert.equal(session.status, 'active', 'the caller\'s own session is untouched')
    assert.equal(session.agentId, agent.id)
  } finally {
    await service.close()
    rmSync(root, { recursive: true, force: true })
  }
})
