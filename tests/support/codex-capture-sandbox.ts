import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryService } from '../../src/core/service.js'
import { createTestMemoryDb, buildTestMemoryConfig } from './memory-db.js'
import { upsertCodexNotifyToml } from '../../src/hooks/wiring.js'
import { providerProcessFixture } from './provider-process-fixture.js'

export const THREAD = '01a0aaaa-bbbb-7ccc-8ddd-eeeeffff0f1e'
export const WS = 'ws-codex-capture'
export const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

export const line = (value: unknown) => JSON.stringify(value)
export const message = (id: string, role: 'user' | 'assistant', text: string, timestamp: string) => line({
  timestamp, type: 'response_item',
  payload: { type: 'message', id, role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }
})

// Turns happen after the lead claim, which the sandbox records at the real current time.
export function rollout(threadId: string): string {
  const base = Date.now() + 60_000
  const at = (second: number) => new Date(base + second * 1000).toISOString()
  return [
    line({ timestamp: at(0), type: 'session_meta', payload: { id: threadId } }),
    message('m-inj', 'user', '<environment_context>cwd=/repo</environment_context>', at(1)),
    message('m-wake', 'user', 'codorq-wake: automated runtime check-in (not operator-typed) - run workspace_my_work', at(2)),
    message('m-op', 'user', `Please ship the capture fix. token=${SECRET}`, at(3)),
    line({ timestamp: at(4), type: 'response_item', payload: { type: 'function_call', name: 'mcp__codorq__task_update', arguments: '{"taskId":"x"}' } }),
    line({ timestamp: at(5), type: 'response_item', payload: { type: 'function_call_output', output: 'tool result body' } }),
    line({ timestamp: at(6), type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hidden thought' }] } }),
    message('m-lead', 'assistant', 'Capture fix is under way.', at(7))
  ].join('\n') + '\n'
}

export async function sandbox(options: { rolloutThread?: string; blockedStartup?: boolean; interruptAfterStore?: boolean } = {}) {
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'codorq-codex-capture-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  const config = buildTestMemoryConfig({ dataDir, dbPath: join(dataDir, 'memory.db') })
  const db = await createTestMemoryDb(config)
  const provider = providerProcessFixture([{ id: '%900511', session: 'tns-codex-capture', window: 0, index: 1, family: 'codex' }])
  const service = new MemoryService(db, { namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: config.semantic,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    // Fixture-owned pane snapshot: session setup never inspects the operator's tmux server.
    // Notify children deliberately have no pane below, preserving thread/daemon capture guards.
    tmuxRunner: (args) => provider.merge(args, { status: 0, stderr: '', stdout: args[0] === 'list-panes'
      ? '%900511\ttns-codex-capture\t0\t1\tfixture\t' + root : '' })
  })
  service.upsertWorkspace({ id: WS, title: 'Codex capture', paths: [root] })
  const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['lead', 'dev'], sessionId: THREAD, claimLeadIfMissing: true })
  await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId: THREAD, primaryPaneId: '%900511', tmuxSessionName: 'tns-codex-capture', primaryWindowIndex: 0 })
  await service.createTerminalBinding({ workspaceId: WS, agentId: agent.id, sessionId: THREAD, tmuxSessionName: 'tns-codex-capture', tmuxWindowIndex: 0, tmuxPaneIndex: 1, tmuxPaneId: '%900511' })

  for (const dir of ['scripts', 'logs', 'bin', 'codex/sessions/2026/10/06']) mkdirSync(join(root, dir), { recursive: true })
  for (const script of ['codex-notify.mjs', 'conversation-capture-hook.mjs']) copyFileSync(join(repo, 'scripts', script), join(root, 'scripts', script))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  mkdirSync(join(root, 'dist'))
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
  writeFileSync(join(root, 'dist/index.js'), `
import { existsSync, writeFileSync } from 'node:fs'
import { register } from 'tsx/esm/api'
register()
${options.blockedStartup ? `
const { MemoryService } = await import(${JSON.stringify(new URL('../../src/core/service.ts', import.meta.url).href)})
MemoryService.prototype.init = async function () {
  writeFileSync(${JSON.stringify(join(root, 'startup-entered'))}, 'global startup entered')
  await new Promise(resolve => setTimeout(resolve, 60000))
}
` : ''}
${options.interruptAfterStore ? `
const { MemoryService } = await import(${JSON.stringify(new URL('../../src/core/service.ts', import.meta.url).href)})
const getAdapter = MemoryService.prototype.getAdapter
let wrapped = false
MemoryService.prototype.getAdapter = function () {
  const adapter = getAdapter.call(this)
  if (!wrapped) {
    wrapped = true
    const sqlite = adapter.requireSqlite()
    const prepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = function (sql) {
      const statement = prepare(sql)
      if (/INSERT OR IGNORE INTO conversation_messages/.test(sql)) {
        const run = statement.run.bind(statement)
        statement.run = function (...args) {
          const result = run(...args)
          const marker = ${JSON.stringify(join(root, 'store-interrupted'))}
          if (!existsSync(marker)) {
            writeFileSync(marker, 'one committed row, no checkpoint')
            process.exit(9)
          }
          return result
        }
      }
      return statement
    }
  }
  return adapter
}
` : ''}
await import(${JSON.stringify(new URL('../../src/index.ts', import.meta.url).href)})
`)
  writeFileSync(join(root, 'bin/tmux'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(root, 'bin/tmux'), 0o755)
  const rolloutPath = join(root, `codex/sessions/2026/10/06/rollout-2026-10-06-${THREAD}.jsonl`)
  writeFileSync(rolloutPath, rollout(options.rolloutThread ?? THREAD))

  const { next } = upsertCodexNotifyToml('', [process.execPath, join(root, 'scripts/codex-notify.mjs')])
  const command = JSON.parse(next.match(/^notify = (.+)$/m)![1]) as string[]
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', CODORQ_DB_ENGINE: 'sqlite', CODORQ_DIR: dataDir,
    CODORQ_LOGGING_ENABLED: 'false', CODORQ_SEMANTIC_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false',
    CODORQ_NAMESPACE: 'work', CODEX_HOME: join(root, 'codex'), PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    CODORQ_CHANNEL_STATE_DIR: join(root, 'state'), CODORQ_CAPTURE_LOG_DIR: join(root, 'logs'),
    CODORQ_CONVERSATION_CAPTURE_TIMEOUT_MS: options.blockedStartup ? '5000' : '60000' }
  for (const key of Object.keys(env)) {
    if (key === 'TMUX' || key === 'TMUX_PANE' || key === 'WEZTERM_PANE' || ['CODORQ_AGENT_ID', 'CODORQ_SESSION_ID', 'CODORQ_WORKSPACE_ID', 'CODORQ_AGENT_ROLES', 'CODORQ_AGENT_ROLE'].includes(key)) delete env[key]
  }
  const notify = () => spawnSync(command[0], [...command.slice(1), JSON.stringify({ type: 'agent-turn-complete', 'thread-id': THREAD, cwd: root })], { env, encoding: 'utf8', timeout: 90000 })
  const captureHook = (payload: Record<string, unknown>) => spawnSync(process.execPath, [join(root, 'scripts/conversation-capture-hook.mjs'), '--agent', 'codex'], { env, input: JSON.stringify(payload), encoding: 'utf8', timeout: 90000 })
  const familyCaptureHook = (family: string, agentId: string, transcriptPath: string) => spawnSync(process.execPath, [join(root, 'scripts/conversation-capture-hook.mjs'), '--agent', family], {
    env: { ...env, CODORQ_AGENT_ID: agentId, CODORQ_WORKSPACE_ID: WS }, input: JSON.stringify({ transcript_path: transcriptPath, cwd: root }), encoding: 'utf8', timeout: 90000
  })
  // A native hook's own payload and env, as an adapter such as the Antigravity hook forwards them.
  const nativeCaptureHook = (family: string, payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [join(root, 'scripts/conversation-capture-hook.mjs'), '--agent', family], {
    env: { ...env, ...extraEnv }, input: JSON.stringify(payload), encoding: 'utf8', timeout: 90000
  })
  const rows = () => db.raw().prepare('SELECT agent_id, role, content, redaction_state, session_id FROM conversation_messages WHERE workspace_id = ? ORDER BY occurred_at').all(WS) as Array<{ agent_id: string; role: string; content: string; redaction_state: string | null; session_id: string | null }>
  const append = (...lines: string[]) => appendFileSync(rolloutPath, lines.join('\n') + '\n')
  const dropCheckpoints = () => rmSync(join(dataDir, 'conversation-capture'), { recursive: true, force: true })
  const cleanup = async () => {
    await service.close()
    rmSync(root, { recursive: true, force: true })
  }
  const receipts = () => readdirSync(join(root, 'logs')).flatMap(name => readFileSync(join(root, 'logs', name), 'utf8')
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
  return { db, service, agent, root, notify, captureHook, familyCaptureHook, nativeCaptureHook, rows, append, dropCheckpoints, receipts, cleanup }
}
