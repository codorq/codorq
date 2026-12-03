import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildAgentLaunchCommand, codexPostgresSslConfigArgs } from '../src/terminal/command-builder.js'
import { buildManualLaunchPlan } from '../src/terminal/manual-launch-planner.js'
import { launchCodexExec } from '../src/execution/launchers/codex.js'

// No provider, tmux, database or shell rc is used: each CLI is a private fixture that
// reads only synthetic fields and spawns a child standing in for a hook/CLI child.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codorq-launch-ssl-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  mkdirSync(join(root, 'scripts'))
  const marker = join(root, 'rc-loaded')
  writeFileSync(join(root, '.zshrc'), `touch '${marker}'\nexport CODORQ_PG_SSL=wrong\n`)
  const source = `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const result = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ ssl: process.env.CODORQ_PG_SSL ?? null }))'], { env: process.env, encoding: 'utf8' })
if (result.status !== 0) process.exit(21)
process.stdout.write(JSON.stringify({
  ssl: process.env.CODORQ_PG_SSL ?? null,
  hookSsl: JSON.parse(result.stdout).ssl,
  leakedUnrelated: Boolean(process.env.CODORQ_PG_PASSWORD || process.env.CODORQ_PG_URL || process.env.NODE_OPTIONS),
  args: process.argv.slice(2)
}))
`
  for (const name of ['codex', 'claude', 'agy', 'opencode']) {
    writeFileSync(join(bin, name), source, { mode: 0o700 })
  }
  // The opt-in linear OpenCode mode invokes node with this existing adapter path.
  writeFileSync(join(root, 'scripts', 'opencode-terminal-adapter.mjs'), source.replace("const { spawnSync } = require('node:child_process')", "import { spawnSync } from 'node:child_process'"))
  const path = `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`
  return { root, path, marker }
}

const families = [
  { family: 'codex' },
  { family: 'claude' },
  { family: 'antigravity' },
  { family: 'opencode', openCodeMode: 'native-tui' as const },
  { family: 'opencode', openCodeMode: 'linear' as const }
]

for (const family of families) {
  for (const ssl of ['false', 'true', undefined]) {
    for (const resume of [false, true]) {
      test(`launch TLS ${family.family}/${family.openCodeMode ?? 'cli'} ${ssl ?? 'unset'} ${resume ? 'restored' : 'fresh'}`, () => {
        const f = fixture()
        try {
          const command = buildAgentLaunchCommand({
            ...family,
            runtimeRoot: f.root,
            resumeId: resume ? 'fixture-conversation' : undefined,
            env: {
              CODORQ_PG_SSL: ssl,
              CODORQ_PG_URL: 'postgres://fixture-secret@invalid/fixture',
              CODORQ_PG_PASSWORD: 'fixture-password-never-forwarded',
              NODE_OPTIONS: '--import=fixture-hostile-module'
            }
          })
          assert.doesNotMatch(command, /fixture-secret|fixture-password|fixture-hostile|CODORQ_PG_URL|CODORQ_PG_PASSWORD|NODE_OPTIONS/)
          const shell = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'
          const result = spawnSync(shell, [...(shell.endsWith('zsh') ? ['-f'] : []), '-c', command], {
            // An explicit launcher flag must beat a conflicting target pane value. The unset
            // case leaves the target unset, preserving the runtime's secure default behavior.
            env: { PATH: f.path, HOME: f.root, ...(ssl === undefined ? {} : { CODORQ_PG_SSL: ssl === 'false' ? 'true' : 'false' }) },
            encoding: 'utf8'
          })
          assert.equal(result.status, 0, result.stderr)
          const actual = JSON.parse(result.stdout)
          assert.equal(actual.ssl, ssl ?? null)
          assert.equal(actual.hookSsl, ssl ?? null)
          assert.equal(actual.leakedUnrelated, false)
          assert.equal(existsSync(f.marker), false, 'launch must not load shell rc files')
          if (family.family === 'codex') {
            assert.equal(actual.args.includes('--no-daemon'), true)
            assert.equal(actual.args.includes(`shell_environment_policy.set.CODORQ_PG_SSL=${JSON.stringify(ssl)}`), ssl !== undefined)
            assert.equal(actual.args.includes('resume'), resume)
          }
        } finally { rmSync(f.root, { recursive: true, force: true }) }
      })
    }
  }
}

test('only explicit SSL boolean semantics cross the command and Codex policy boundary', () => {
  for (const [input, expected] of [['off', 'false'], ['  NO ', 'false'], ['0', 'false'], ['n', 'false'], ['on', 'true'], ['yes', 'true'], ['', 'true'], ['fixture-secret-$(not-a-command)', 'true']]) {
    const env = { CODORQ_PG_SSL: input }
    assert.deepEqual(codexPostgresSslConfigArgs(env), ['-c', `shell_environment_policy.set.CODORQ_PG_SSL=${JSON.stringify(expected)}`])
    assert.equal(buildAgentLaunchCommand({ family: 'claude', env }), `env CODORQ_PG_SSL=${expected} claude`)
  }
  assert.deepEqual(codexPostgresSslConfigArgs({}), [])
  assert.equal(buildAgentLaunchCommand({ family: 'unknown-client', env: { CODORQ_PG_SSL: 'false' } }), 'unknown-client')
})

test('the configured launcher environment is used without sourcing a profile or copying other values', () => {
  const previous = process.env.CODORQ_PG_SSL
  try {
    process.env.CODORQ_PG_SSL = 'false'
    assert.equal(buildAgentLaunchCommand({ family: 'claude' }), 'env CODORQ_PG_SSL=false claude')
    assert.equal(buildAgentLaunchCommand({ family: 'claude', env: { CODORQ_PG_SSL: 'true' } }), 'env CODORQ_PG_SSL=true claude')
    assert.equal(buildAgentLaunchCommand({ family: 'claude', env: {} }), 'claude', 'an explicit source with no flag stays unset')
  } finally {
    if (previous === undefined) delete process.env.CODORQ_PG_SSL
    else process.env.CODORQ_PG_SSL = previous
  }
})

test('manual plan captures only explicit nonsecret launch TLS and preserves identity arguments', () => {
  const plan = buildManualLaunchPlan({
    workspaceId: 'fixture-workspace', projectPath: '/fixture/project',
    env: { CODORQ_PG_SSL: 'false', CODORQ_PG_PASSWORD: 'not-for-plan' },
    roster: [{ label: 'fixture-client', family: 'codex', role: 'dev' }]
  })
  assert.match(plan.panes[0].launchCommand, /env CODORQ_PG_SSL=false CODORQ_WORKSPACE_ID=fixture-workspace codex --no-daemon/)
  assert.match(plan.panes[0].launchCommand, /shell_environment_policy\.set\.CODORQ_PG_SSL="false"/)
  assert.doesNotMatch(JSON.stringify(plan), /not-for-plan|CODORQ_PG_PASSWORD/)
})

test('managed Codex exec applies request TLS precedence to the process, hook child and tool policy', async () => {
  const f = fixture()
  const previous = process.env.CODORQ_PG_SSL
  try {
    process.env.CODORQ_PG_SSL = 'false'
    let stdout = ''
    let stderr = ''
    const result = await new Promise<{ exitCode: number | null }>((resolve, reject) => {
      const child = launchCodexExec({
        cwd: f.root, prompt: 'fixture-only',
        env: { PATH: f.path, HOME: f.root, CODORQ_PG_SSL: 'true', CODORQ_PG_URL: '', CODORQ_PG_PASSWORD: '', NODE_OPTIONS: '' },
        onStdout: chunk => { stdout += chunk }, onStderr: chunk => { stderr += chunk },
        onExit: resolve
      })
      child.on('error', reject)
    })
    assert.equal(result.exitCode, 0, stderr)
    const actual = JSON.parse(stdout)
    assert.equal(actual.ssl, 'true')
    assert.equal(actual.hookSsl, 'true')
    assert.equal(actual.args.includes('shell_environment_policy.set.CODORQ_PG_SSL="true"'), true)
  } finally {
    if (previous === undefined) delete process.env.CODORQ_PG_SSL
    else process.env.CODORQ_PG_SSL = previous
    rmSync(f.root, { recursive: true, force: true })
  }
})
