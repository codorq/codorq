// Task 86c67ae1: when several workspaces claim a project path equally, `workspace-resolve` reports
// the candidates instead of choosing one. The SessionStart hooks must then stop: a workspace id in
// the hook payload is a hint, not a selection, and must not register or bind into one of them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const AMBIGUOUS = { ok: false, workspace: null, ambiguousWorkspaceIds: ['tns-amb-a', 'tns-amb-b'] }

function fixture() {
  // A CommonJS fixture under an explicit ESM parent, as when TMPDIR lies inside the repository.
  const outer = mkdtempSync(join(tmpdir(), 'codorq-path-ambiguity-'))
  writeFileSync(join(outer, 'package.json'), JSON.stringify({ type: 'module' }))
  const root = join(outer, 'fixture')
  for (const dir of ['scripts', 'dist', 'state', 'bin']) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  cpSync(join(repo, 'scripts/lib'), join(root, 'scripts/lib'), { recursive: true })
  for (const script of ['session-channel-presence.mjs', 'channel-presence-heartbeat.mjs', 'session-start-summary.mjs']) {
    cpSync(join(repo, 'scripts', script), join(root, 'scripts', script))
  }
  writeFileSync(join(root, 'scripts/agent-tab-title.mjs'), 'process.exit(0)\n')
  const log = join(root, 'calls.jsonl')
  writeFileSync(join(root, 'dist/index.js'), `
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
    const out = (o) => process.stdout.write(JSON.stringify(o))
    const cmd = args[0]
    if (cmd === 'workspace-resolve') out(${JSON.stringify(AMBIGUOUS)})
    else if (cmd === 'agent-register') out({ agent: { id: 'claude-fixture', sessionId: 'canonical' } })
    else if (cmd === 'channel-register') out({ registration: { registrationId: 'fixture', heartbeatIntervalMs: 100 } })
    else out({ ok: true, bootstrap: { agents: [] } })
  `)
  const tmux = join(root, 'bin/tmux')
  writeFileSync(tmux, '#!/bin/sh\nexit 1\n')
  chmodSync(tmux, 0o755)
  const env: Record<string, string> = {
    PATH: `${join(root, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: root,
    CODORQ_CHANNEL_STATE_DIR: join(root, 'state'),
    CODORQ_AUTO_SYNC_CLAUDE_MEMORY: '0'
  }
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) : []
  return { outer, root, env, calls }
}

const payload = (root: string) => JSON.stringify({ session_id: 'native', source: 'startup', cwd: join(root, 'shared'), workspace_id: 'tns-hint' })

test('the presence hook does not register into a workspace hint when the path is ambiguous', () => {
  const h = fixture()
  try {
    const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'claude', '--mode', 'start'], {
      env: h.env, input: payload(h.root), encoding: 'utf8', timeout: 8000
    })
    assert.match(result.stderr, /workspace_path_ambiguous: .* belongs equally to workspaces tns-amb-a, tns-amb-b; not registering/)
    const calls = h.calls()
    assert.ok(calls.some(args => args[0] === 'workspace-resolve'))
    assert.equal(calls.some(args => args[0] === 'agent-register'), false, 'no registration')
    assert.equal(calls.some(args => args.includes('tns-hint')), false, 'the payload hint selects nothing')
  } finally { rmSync(h.outer, { recursive: true, force: true }) }
})

test('an explicit OpenCode payload workspace keeps its precedence over an ambiguous path', () => {
  const h = fixture()
  try {
    spawnSync(process.execPath, [join(h.root, 'scripts/session-channel-presence.mjs'), '--agent', 'opencode', '--mode', 'start'], {
      env: h.env, input: payload(h.root), encoding: 'utf8', timeout: 8000
    })
    const register = h.calls().find(args => args[0] === 'agent-register')
    assert.ok(register, 'OpenCode passes its workspace explicitly')
    assert.equal(register[register.indexOf('--workspace') + 1], 'tns-hint')
  } finally { rmSync(h.outer, { recursive: true, force: true }) }
})

test('the SessionStart summary reports the ambiguity and binds nothing from the payload hint', () => {
  const h = fixture()
  try {
    const result = spawnSync(process.execPath, [join(h.root, 'scripts/session-start-summary.mjs'), '--agent', 'claude'], {
      env: { ...h.env, TMUX_PANE: '%901042' }, input: payload(h.root), encoding: 'utf8', timeout: 8000
    })
    assert.match(result.stdout, /^Workspace: ambiguous - .* belongs equally to workspaces tns-amb-a, tns-amb-b\. No identity was bound/m)
    const calls = h.calls()
    assert.equal(calls.some(args => args[0] === 'identity-proof-mint'), false)
    assert.equal(calls.some(args => args.includes('tns-hint')), false)
  } finally { rmSync(h.outer, { recursive: true, force: true }) }
})
