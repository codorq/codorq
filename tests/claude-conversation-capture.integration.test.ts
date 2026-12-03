import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../src/core/service.js'
import { listConversationMessagesAsync } from '../src/core/conversation-store.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const NATIVE = 'd3ac2d5f-a1fb-4273-953c-ac3cd23e6bb1'
const RUNTIME = '7a150d95-b7d2-4e80-97ab-07f90d75e519'
const PANE = '%900881'
const ROOT_PID = 900880
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'claude-stop-capture-'))
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const config = buildTestMemoryConfig({ dataDir: join(root, 'data'), dbPath: join(root, 'data/memory.db') })
  mkdirSync(config.dataDir)
  const db = await createTestMemoryDb(config)
  const provider = providerProcessFixture()
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: config.semantic,
    processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: args => provider.merge(args, { status: 0, stderr: '', stdout: args[0] === 'list-panes' ? `${PANE}\ttns-fixture\t0\t1\tprivate\t${root}` : '0' }) })
  await service.upsertWorkspaceAsync({ id: 'claude-stop', title: 'Private capture', paths: [join(root, 'subrepo')], primaryPath: root })
  const agent = await service.registerAgentInstance({ workspaceId: 'claude-stop', family: 'claude', roles: ['lead'], sessionId: RUNTIME, claimLeadIfMissing: true })
  provider.declare({ id: PANE, window: 0, index: 1, session: 'tns-fixture', family: 'claude' })
  await service.startRuntimeSessionAsync({ workspaceId: 'claude-stop', agentId: agent.id, sessionId: RUNTIME, pid: process.pid, primaryPaneId: PANE, tmuxSessionName: 'tns-fixture', primaryWindowIndex: 0 })
  await service.createTerminalBinding({ workspaceId: 'claude-stop', agentId: agent.id, sessionId: RUNTIME, tmuxPaneId: PANE, tmuxSessionName: 'tns-fixture', tmuxWindowIndex: 0, tmuxPaneIndex: 1 })
  for (const dir of ['scripts', 'dist', 'bin', 'logs']) mkdirSync(join(root, dir))
  mkdirSync(join(root, 'scripts/hooks'))
  copyFileSync(join(repo, 'scripts/hooks/claude-post-response.sh'), join(root, 'scripts/hooks/claude-post-response.sh'))
  for (const name of ['session-channel-presence', 'claude-model-sync', 'context-measurement-heartbeat', 'channel-inbox-check', 'claude-turn-activity']) writeFileSync(join(root, `scripts/${name}.mjs`), 'process.exit(0)\n')
  copyFileSync(join(repo, 'scripts/conversation-capture-hook.mjs'), join(root, 'scripts/conversation-capture-hook.mjs'))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
  writeFileSync(join(root, 'dist/index.js'), `import('tsx/esm/api').then(({register}) => { register(); return import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)}) })`)
  // Owned executable process/pane fixtures. The real hook and CLI run against the real store,
  // while these stand in for native ownership inspection without touching the operator's tmux.
  writeFileSync(join(root, 'bin/tmux'), `#!/bin/sh\ncase "$*" in\n *list-panes*) printf '${PANE.replace('%', '%%')}\\t${ROOT_PID}\\ttns-fixture\\t0\\t1\\n';;\n *pane_pid*) echo '${ROOT_PID}';;\n *pane_current_command*) echo claude;;\n *pane_dead*) echo 0;;\n *) exit 1;;\nesac\n`)
  writeFileSync(join(root, 'bin/ps'), `#!${process.execPath}\nif(process.env.CQ_TEST_PS_REFUSE==='1')process.exit(1); const pid=process.ppid;const owner=Number(process.env.CQ_TEST_OWNER_PID);console.log(pid+' '+owner+' node capture-cli');console.log(owner+' ${ROOT_PID} claude --resume ${NATIVE}');console.log('${ROOT_PID} 1 zsh')\n`)
  chmodSync(join(root, 'bin/tmux'), 0o755); chmodSync(join(root, 'bin/ps'), 0o755)
  const transcript = join(root, 'private-source.jsonl')
  const at = new Date(Date.now() + 2000).toISOString()
  const source = (sessionId: string) => [
    { type: 'user', uuid: 'operator-visible', sessionId, timestamp: at, message: { role: 'user', content: `Please restore capture. token=${SECRET}` } },
    { type: 'user', uuid: 'runtime-hidden', sessionId, timestamp: at, message: { role: 'user', content: 'codorq-wake: automated runtime check-in (not operator-typed)' } },
    { type: 'assistant', uuid: 'reply-visible', sessionId, timestamp: at, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private hidden reasoning' }, { type: 'text', text: 'Capture is restored.' }] } }
  ].map(x => JSON.stringify(x)).join('\n') + '\n'
  writeFileSync(transcript, source(NATIVE))
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite', CODORQ_DIR: config.dataDir,
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false', CODORQ_NAMESPACE: 'work',
    CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'), CODORQ_CONVERSATION_CAPTURE_TIMEOUT_MS: '30000',
    CODORQ_TMUX_BIN: join(root, 'bin/tmux'), CQ_TEST_OWNER_PID: String(process.pid), PATH: `${join(root, 'bin')}:${process.env.PATH}`, TMUX_PANE: '%900999' }
  for (const key of ['CODORQ_AGENT_ID', 'CODORQ_SESSION_ID', 'CODORQ_WORKSPACE_ID', 'TMUX', 'NODE_OPTIONS']) delete env[key]
  const hook = (options: { cwd?: string; refuseProcess?: boolean } = {}) => spawnSync('bash', [join(root, 'scripts/hooks/claude-post-response.sh')], {
    env: { ...env, CQ_TEST_PS_REFUSE: options.refuseProcess ? '1' : '0' }, input: JSON.stringify({ session_id: NATIVE, transcript_path: transcript, cwd: options.cwd || root }), encoding: 'utf8', timeout: 60000 })
  const receipts = () => readdirSync(join(root, 'logs')).flatMap(name => readFileSync(join(root, 'logs', name), 'utf8').trim().split('\n').map(line => JSON.parse(line))) as Array<Record<string, unknown>>
  const count = () => (db.raw().prepare('SELECT count(*) AS n FROM conversation_messages').get() as { n: number }).n
  const close = async () => { await service.close(); rmSync(root, { recursive: true, force: true }) }
  return { root, db, agent, transcript, source, env, hook, receipts, count, close }
}

test('native env-less Stop capture reaches original lead store with no channel mapping, redacts both visible turns and deduplicates replay', async () => {
  const s = await fixture()
  try {
    const before = JSON.stringify(s.db.raw().prepare('SELECT * FROM sessions').all())
    assert.equal(s.hook().status, 0)
    assert.equal(s.count(), 2, JSON.stringify(s.receipts()))
    mkdirSync(join(s.root, 'state'))
    writeFileSync(join(s.root, 'state', `claude-${NATIVE}.json`), JSON.stringify({ agentId: null, workspaceId: null, sessionId: NATIVE, tmuxPane: PANE, watchPid: process.pid }))
    assert.equal(s.hook({ cwd: join(s.root, 'subrepo') }).status, 0)
    assert.equal(s.count(), 2, JSON.stringify(s.receipts()))
    assert.equal(s.receipts().filter(x => x.status === 'captured').length, 2, 'null-agent pane state permits verified replay, not a swallowed refusal')
    const page = await listConversationMessagesAsync({ getAdapter: () => s.db.getAdapter() }, { workspaceId: 'claude-stop', audience: 'operator-lead' })
    assert.deepEqual(page.messages.map(x => [x.agentId, x.role]), [[s.agent.id, 'operator'], [s.agent.id, 'agent']])
    assert.equal(page.captureHealth.configured, true)
    assert.ok(page.captureHealth.lastSuccessfulCaptureAt)
    const text = page.messages.map(x => x.content).join('\n')
    for (const hidden of [SECRET, 'private hidden reasoning', 'codorq-wake']) assert.ok(!text.includes(hidden))
    assert.equal(JSON.stringify(s.db.raw().prepare('SELECT * FROM sessions').all()), before, 'capture does not rotate runtime session or heartbeat')
    assert.equal((s.db.raw().prepare('SELECT count(*) AS n FROM agent_instances').get() as { n: number }).n, 1, 'no new registration')
    const receipts = s.receipts()
    assert.ok(receipts.some(x => x.status === 'captured' && x.attribution === 'process_verified_claude'))
    const logged = JSON.stringify(receipts)
    for (const privateValue of [SECRET, s.transcript, s.root, NATIVE, RUNTIME, 'Please restore', 'private hidden']) assert.ok(!logged.includes(privateValue), 'receipt contains no private prose/path/session')
  } finally { await s.close() }
})

for (const scenario of ['stale channel mapping', 'foreign transcript', 'mixed source sessions', 'unreadable process evidence', 'foreign project'] as const) {
  test(`native capture records sanitized refusal for ${scenario} and leaves store unconfigured`, async () => {
    const s = await fixture()
    try {
      if (scenario === 'stale channel mapping') {
        mkdirSync(join(s.root, 'state'))
        writeFileSync(join(s.root, 'state', `claude-${NATIVE}.json`), JSON.stringify({ agentId: 'stale-foreign-agent' }))
      }
      if (scenario === 'foreign transcript') writeFileSync(s.transcript, s.source('foreign-native-session'))
      if (scenario === 'mixed source sessions') writeFileSync(s.transcript, s.source(NATIVE) + s.source('foreign-native-session'))
      assert.equal(s.hook({ refuseProcess: scenario === 'unreadable process evidence', cwd: scenario === 'foreign project' ? s.root + '-sibling' : undefined }).status, 0)
      assert.equal(s.count(), 0)
      const page = await listConversationMessagesAsync({ getAdapter: () => s.db.getAdapter() }, { workspaceId: 'claude-stop', audience: 'operator-lead' })
      assert.equal(page.captureHealth.configured, false)
      assert.ok(s.receipts().some(x => x.status === 'refused' && String(x.reason).startsWith('capture_')))
    } finally { await s.close() }
  })
}
