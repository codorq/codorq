import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildIsolatedScriptEnv } from './support/isolated-script-env.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('buildIsolatedScriptEnv strips terminal pane vars and pins tmux/wezterm inside the sandbox', () => {
  const prev = {
    TMUX: process.env.TMUX,
    TMUX_PANE: process.env.TMUX_PANE,
    WEZTERM_PANE: process.env.WEZTERM_PANE
  }
  process.env.TMUX = '/tmp/real-tmux,123,0'
  process.env.TMUX_PANE = '%999999'
  process.env.WEZTERM_PANE = '999999'
  const root = mkdtempSync(join(tmpdir(), 'codorq-isolated-env-'))
  try {
    const env = buildIsolatedScriptEnv(root)
    assert.equal(env.TMUX, undefined)
    assert.equal(env.TMUX_PANE, undefined)
    assert.equal(env.WEZTERM_PANE, undefined)
    assert.ok(env.CODORQ_SESSION_PRESENCE_TMUX?.startsWith(root))
    assert.ok(env.CODORQ_AGENT_TAB_TITLE_TMUX?.startsWith(root))
    assert.ok(env.CODORQ_AGENT_TAB_TITLE_WEZTERM?.startsWith(root))
    assert.ok(env.TMUX_TMPDIR?.startsWith(root))
  } finally {
    rmSync(root, { recursive: true, force: true })
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('isolated script runs never invoke PATH tmux or wezterm binaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-shim-guard-'))
  try {
    const shimDir = join(root, 'shims')
    const scriptsDir = join(root, 'scripts')
    const distDir = join(root, 'dist')
    const stateDir = join(root, 'state')
    const shimLog = join(root, 'shim.log')
    mkdirSync(shimDir, { recursive: true })
    mkdirSync(scriptsDir, { recursive: true })
    mkdirSync(distDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })

    for (const bin of ['tmux', 'wezterm']) {
      const binPath = join(shimDir, bin)
      writeFileSync(binPath, `#!/bin/sh\necho "${bin} $*" >> "${shimLog}"\nexit 0\n`)
      chmodSync(binPath, 0o700)
    }

    copyFileSync(join(repoRoot, 'scripts', 'codex-notify.mjs'), join(scriptsDir, 'codex-notify.mjs'))
    copyFileSync(join(repoRoot, 'scripts', 'session-channel-presence.mjs'), join(scriptsDir, 'session-channel-presence.mjs'))
    copyFileSync(join(repoRoot, 'scripts', 'agent-tab-title.mjs'), join(scriptsDir, 'agent-tab-title.mjs'))
    cpSync(join(repoRoot, 'scripts', 'lib'), join(scriptsDir, 'lib'), { recursive: true })
    writeFileSync(join(scriptsDir, 'channel-presence-heartbeat.mjs'), '#!/usr/bin/env node\nprocess.exit(0)\n')
    writeFileSync(join(scriptsDir, 'channel-inbox-poller.mjs'), '#!/usr/bin/env node\nprocess.exit(0)\n')
    writeFileSync(join(distDir, 'index.js'), '#!/usr/bin/env node\nprocess.stdout.write("{}")\n')

    const isolatedEnv = buildIsolatedScriptEnv(root, {
      PATH: `${shimDir}:${process.env.PATH || ''}`,
      CODORQ_CHANNEL_STATE_DIR: stateDir
    })

    const notify = spawnSync(
      process.execPath,
      [join(scriptsDir, 'codex-notify.mjs'), JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'shim-guard', cwd: root })],
      { cwd: root, env: isolatedEnv, encoding: 'utf8' }
    )
    assert.equal(notify.status, 0, notify.stderr)

    const presence = spawnSync(
      process.execPath,
      [join(scriptsDir, 'session-channel-presence.mjs'), '--agent', 'codex', '--mode', 'start'],
      { cwd: root, env: isolatedEnv, input: JSON.stringify({ source: 'startup', sessionId: 'sess-shim-guard', workspaceId: 'codorq-runtime' }), encoding: 'utf8' }
    )
    assert.equal(presence.status, 0, presence.stderr)

    assert.equal(existsSync(shimLog) ? readFileSync(shimLog, 'utf8').trim() : '', '', 'isolated scripts must not call PATH tmux/wezterm')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-channel-presence.test.ts does not pass bare process.env to child processes', () => {
  const source = readFileSync(join(repoRoot, 'tests', 'session-channel-presence.test.ts'), 'utf8')
  assert.doesNotMatch(source, /\.\.\.process\.env/, 'use buildIsolatedScriptEnv instead of spreading process.env')
})
