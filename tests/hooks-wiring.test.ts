import test from 'node:test'
import assert from 'node:assert/strict'
import {
  codexNotifyTomlConfigured,
  codexNotifyLine,
  doctorHooks,
  ensureJsonEventCommand,
  installHooks,
  jsonEventHasCommand,
  parseJsonObjectOrNull,
  upsertCodexNotifyToml
} from '../src/hooks/wiring.js'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('ensureJsonEventCommand adds command hook once', () => {
  const config = parseJsonObjectOrNull('{}')
  assert.ok(config)
  const command = '/tmp/hooks/claude-session-start.sh'

  const changedFirst = ensureJsonEventCommand(config, 'SessionStart', command)
  const changedSecond = ensureJsonEventCommand(config, 'SessionStart', command)

  assert.equal(changedFirst, true)
  assert.equal(changedSecond, false)
  assert.equal(jsonEventHasCommand(config, 'SessionStart', command), true)
})

test('upsertCodexNotifyToml appends notify when missing', () => {
  const commandParts = ['node', '/tmp/codex-notify.mjs']
  const { next, changed } = upsertCodexNotifyToml('model = "gpt-5"\n', commandParts)
  assert.equal(changed, true)
  assert.match(next, /^model = "gpt-5"\nnotify = \[/m)
  assert.match(next, /codex-notify\.mjs/)
})

test('upsertCodexNotifyToml replaces existing notify line', () => {
  const commandParts = ['node', '/tmp/codex-notify.mjs']
  const initial = 'model = "gpt-5"\nnotify = ["python3", "/tmp/old.py"]\n'
  const { next, changed } = upsertCodexNotifyToml(initial, commandParts)
  assert.equal(changed, true)
  assert.match(next, new RegExp(codexNotifyLine(commandParts).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.doesNotMatch(next, /old\.py/)
})

test('upsertCodexNotifyToml inserts top-level notify before TOML tables', () => {
  const commandParts = ['node', '/tmp/codex-notify.mjs']
  const initial = [
    'model = "gpt-5"',
    '',
    '[tui.model_availability_nux]',
    'notify = ["node", "/tmp/codex-notify.mjs"]'
  ].join('\n')

  const { next, changed } = upsertCodexNotifyToml(initial, commandParts)
  assert.equal(changed, true)
  assert.match(next, /^model = "gpt-5"\n\nnotify = \["node", "\/tmp\/codex-notify\.mjs"\]\n\[tui\.model_availability_nux\]/)
})

test('codexNotifyTomlConfigured ignores commented notify wiring', () => {
  const script = '/repo/scripts/codex-notify.mjs'
  const content = [
    'model = "gpt-5"',
    '# notify = ["node", "/repo/scripts/codex-notify.mjs"]'
  ].join('\n')

  assert.equal(codexNotifyTomlConfigured(content, script), false)
})

test('codexNotifyTomlConfigured requires the active expected notify script', () => {
  const script = '/repo/scripts/codex-notify.mjs'
  const content = [
    'model = "gpt-5"',
    'notify = ["node", "/repo/scripts/codex-notify.mjs"] # active fallback'
  ].join('\n')

  assert.equal(codexNotifyTomlConfigured(content, script), true)
  assert.equal(codexNotifyTomlConfigured(content, '/other/scripts/codex-notify.mjs'), false)
})

test('codexNotifyTomlConfigured ignores notify inside TOML tables', () => {
  const script = '/repo/scripts/codex-notify.mjs'
  const content = [
    'model = "gpt-5"',
    '[tui.model_availability_nux]',
    'notify = ["node", "/repo/scripts/codex-notify.mjs"]'
  ].join('\n')

  assert.equal(codexNotifyTomlConfigured(content, script), false)
})

test('doctorHooks does not treat commented Codex notify as configured', () => {
  const root = mkdtempSync(join(tmpdir(), 'memorybridge-hooks-'))
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  const originalHome = process.env.HOME
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'codex-notify.mjs'), '#!/usr/bin/env node\n', 'utf-8')
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      '# notify = ["node", "/repo/scripts/codex-notify.mjs"]\n',
      'utf-8'
    )

    process.env.HOME = home
    const doctor = doctorHooks(root)
    const codexDoctor = doctor.agents.find((agent) => agent.agent === 'codex')
    assert.equal(doctor.ok, false)
    assert.equal(codexDoctor?.hooksOk, false)
    assert.equal(codexDoctor?.checks[0]?.configured, false)

    const report = installHooks(root, { dryRun: true, agents: ['codex'] })
    assert.equal(report.ok, true)
    assert.equal(report.agents[0]?.changed, true)
    assert.equal(report.agents[0]?.checks[0]?.configured, true)
    assert.equal(codexNotifyTomlConfigured(readFileSync(join(home, '.codex', 'config.toml'), 'utf-8'), join(root, 'scripts', 'codex-notify.mjs')), false)
  } finally {
    process.env.HOME = originalHome
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('doctorHooks does not treat table-scoped Codex notify as configured', () => {
  const root = mkdtempSync(join(tmpdir(), 'memorybridge-hooks-'))
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  const originalHome = process.env.HOME
  try {
    const notifyScript = join(root, 'scripts', 'codex-notify.mjs')
    mkdirSync(join(root, 'scripts'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(notifyScript, '#!/usr/bin/env node\n', 'utf-8')
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      [
        'model = "gpt-5"',
        '',
        '[tui.model_availability_nux]',
        `${codexNotifyLine([process.execPath, notifyScript])}`
      ].join('\n'),
      'utf-8'
    )

    process.env.HOME = home
    const doctor = doctorHooks(root)
    const codexDoctor = doctor.agents.find((agent) => agent.agent === 'codex')
    assert.equal(doctor.ok, false)
    assert.equal(codexDoctor?.hooksOk, false)
    assert.equal(codexDoctor?.checks[0]?.configured, false)

    const report = installHooks(root, { dryRun: true, agents: ['codex'] })
    assert.equal(report.ok, true)
    assert.equal(report.agents[0]?.changed, true)
    assert.equal(report.agents[0]?.checks[0]?.configured, true)
    assert.equal(codexNotifyTomlConfigured(readFileSync(join(home, '.codex', 'config.toml'), 'utf-8'), notifyScript), false)
  } finally {
    process.env.HOME = originalHome
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('doctorHooks resolves relative root before validating Codex notify command', () => {
  const root = mkdtempSync(join(tmpdir(), 'memorybridge-hooks-'))
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  const originalHome = process.env.HOME
  const originalCwd = process.cwd()
  try {
    const notifyScript = join(root, 'scripts', 'codex-notify.mjs')
    mkdirSync(join(root, 'scripts'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(notifyScript, '#!/usr/bin/env node\n', 'utf-8')
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      `${codexNotifyLine([process.execPath, notifyScript])}\n`,
      'utf-8'
    )

    process.env.HOME = home
    process.chdir(root)
    const doctor = doctorHooks('.')
    const codexDoctor = doctor.agents.find((agent) => agent.agent === 'codex')
    assert.equal(realpathSync(codexDoctor?.checks[0]?.command || ''), realpathSync(notifyScript))
    assert.equal(codexDoctor?.hooksOk, true)
    assert.equal(codexDoctor?.checks[0]?.configured, true)
  } finally {
    process.chdir(originalCwd)
    process.env.HOME = originalHome
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('Antigravity installs native named hooks, preserves user hooks/MCP, and migrates only old managed commands', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-hooks-'))
  const home = mkdtempSync(join(tmpdir(), 'antigravity-home-'))
  const originalHome = process.env.HOME
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'antigravity-native-hook.mjs'), '// fixture')
    const configDir = join(home, '.gemini', 'config')
    mkdirSync(configDir, { recursive: true })
    const native = join(configDir, 'hooks.json')
    const legacy = join(configDir, 'mcp_config.json')
    const user = { PostInvocation: [{ command: '/user/lint' }] }
    writeFileSync(native, JSON.stringify({ user }))
    writeFileSync(legacy, JSON.stringify({ mcpServers: { user: { serverUrl: 'http://fixture' } }, hooks: {
      PreCompress: [{ hooks: [{ type: 'command', command: '/old/codorq/scripts/hooks/antigravity-precompact.sh' }, { type: 'command', command: '/user/keep.sh' }] }]
    } }))
    process.env.HOME = home
    const dry = installHooks(root, { dryRun: true, agents: ['antigravity'] })
    assert.equal(dry.ok, true)
    assert.deepEqual(JSON.parse(readFileSync(native, 'utf8')), { user })
    const installed = installHooks(root, { agents: ['antigravity'] })
    assert.equal(installed.ok, true)
    assert.equal(installed.agents[0].configPath, native)
    const next = JSON.parse(readFileSync(native, 'utf8'))
    assert.deepEqual(next.user, user)
    assert.deepEqual(Object.keys(next['codorq-runtime']).sort(), ['PostInvocation', 'PreInvocation', 'Stop', 'enabled'])
    assert.match(next['codorq-runtime'].PreInvocation[0].command, /antigravity-native-hook\.mjs.*--mode start/)
    assert.equal(next['codorq-runtime'].PreInvocation[0].hooks, undefined, 'native non-tool handlers must be direct')
    assert.match(next['codorq-runtime'].Stop[0].command, /--mode stop/)
    const migrated = JSON.parse(readFileSync(legacy, 'utf8'))
    assert.deepEqual(migrated.mcpServers, { user: { serverUrl: 'http://fixture' } })
    assert.deepEqual(migrated.hooks.PreCompress[0].hooks, [{ type: 'command', command: '/user/keep.sh' }])
    assert.equal(doctorHooks(root).agents.find((entry) => entry.agent === 'antigravity')?.hooksOk, true)
    assert.equal(installHooks(root, { agents: ['antigravity'] }).agents[0].changed, false)
  } finally {
    process.env.HOME = originalHome
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('installHooks writes the SessionEnd timeout into Claude settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'memorybridge-hooks-'))
  const home = mkdtempSync(join(tmpdir(), 'claude-home-'))
  const settingsPath = join(home, '.claude', 'settings.json')
  const originalHome = process.env.HOME
  try {
    mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
    mkdirSync(join(home, '.claude'), { recursive: true })
    for (const name of [
      'claude-session-start.sh',
      'claude-session-end.sh',
      'claude-precompact.sh',
      'claude-post-response.sh',
      'claude-stop-failure.sh',
      'claude-user-prompt-submit.sh'
    ]) {
      writeFileSync(join(root, 'scripts', 'hooks', name), '#!/usr/bin/env bash\n', 'utf-8')
    }
    writeFileSync(settingsPath, '{}\n', 'utf-8')

    process.env.HOME = home
    const report = installHooks(root, { dryRun: false, agents: ['claude'] })
    const next = parseJsonObjectOrNull(readFileSync(settingsPath, 'utf-8'))
    assert.ok(report.ok)
    assert.ok(next)
    const sessionEnd = (next.hooks as any).SessionEnd[0].hooks[0]
    assert.equal(sessionEnd.timeout, 10)
  } finally {
    process.env.HOME = originalHome
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('post-response hooks refresh session channel presence before title sync', () => {
  const repoRoot = process.cwd()
  for (const family of ['codex', 'claude', 'antigravity']) {
    const hook = readFileSync(join(repoRoot, 'scripts', 'hooks', `${family}-post-response.sh`), 'utf-8')
    const presenceIndex = hook.indexOf('session-channel-presence.mjs')
    const titleIndex = hook.indexOf('agent:title')
    assert.ok(presenceIndex >= 0, `${family} post-response hook must call session-channel-presence`)
    assert.ok(titleIndex >= 0, `${family} post-response hook must refresh title`)
    assert.ok(presenceIndex < titleIndex, `${family} presence refresh must run before title sync`)
    assert.match(hook, /--mode start/)
    assert.match(hook, /--watch-pid "\$PPID"/)
  }
})

test('session-start hooks refresh session channel presence before title sync', () => {
  const repoRoot = process.cwd()
  for (const family of ['codex', 'claude', 'antigravity']) {
    const hook = readFileSync(join(repoRoot, 'scripts', 'hooks', `${family}-session-start.sh`), 'utf-8')
    const presenceIndex = hook.indexOf('session-channel-presence.mjs')
    const titleIndex = hook.indexOf('agent:title')
    assert.ok(presenceIndex >= 0, `${family} session-start hook must call session-channel-presence`)
    assert.ok(titleIndex >= 0, `${family} session-start hook must refresh title`)
    assert.ok(presenceIndex < titleIndex, `${family} startup presence must run before title sync`)
    assert.match(hook, /--mode start/)
    assert.match(hook, /--watch-pid "\$PPID"/)
    assert.match(hook, /HOOK_PAYLOAD="\$\(cat 2>\/dev\/null \|\| true\)"/)
    assert.equal((hook.match(/<<< "\$HOOK_PAYLOAD"/g) || []).length, 2, `${family} presence and summary must receive the same SessionStart payload`)
  }
})

test('doctorHooks reports stale Antigravity hook pointing to a different checkout', () => {
  const originalHome = process.env.HOME
  const root = mkdtempSync(join(tmpdir(), 'codorq-ag-doctor-root-'))
  const previousRoot = mkdtempSync(join(tmpdir(), 'codorq-ag-doctor-prev-'))
  const home = mkdtempSync(join(tmpdir(), 'codorq-ag-doctor-home-'))
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'antigravity-native-hook.mjs'), '// current\n')
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'config', 'hooks.json'), JSON.stringify({
      'codorq-runtime': {
        enabled: true,
        PreInvocation: [{ type: 'command', command: `node "${join(previousRoot, 'scripts', 'antigravity-native-hook.mjs')}" --mode start`, timeout: 30 }],
        PostInvocation: [{ type: 'command', command: `node "${join(previousRoot, 'scripts', 'antigravity-native-hook.mjs')}" --mode turn`, timeout: 30 }],
        Stop: [{ type: 'command', command: `node "${join(previousRoot, 'scripts', 'antigravity-native-hook.mjs')}" --mode stop`, timeout: 30 }]
      }
    }))
    process.env.HOME = home
    const report = doctorHooks(root)
    const ag = report.agents.find((entry) => entry.agent === 'antigravity')
    assert.ok(ag)
    assert.equal(ag.hooksOk, false)
    assert.ok(ag.notes.some((note) => /Stale Antigravity hook configuration points to a different checkout/.test(note)))
  } finally {
    process.env.HOME = originalHome
    rmSync(root, { recursive: true, force: true })
    rmSync(previousRoot, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})
