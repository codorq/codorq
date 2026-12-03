import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseCheckInRoleRequest } from '../src/agents/onboarding.js'

const repoRoot = new URL('..', import.meta.url).pathname
const hookScript = join(repoRoot, 'scripts', 'checkin-role-sync.mjs')

// Task 0e4b4de3, finding 00dda953. The first fix put the role parser on the CLI `c` command, which
// no Claude-family path invokes with the operator's text. The identity with roles=[dev] is minted by
// the SessionStart hook before the prompt exists, so nothing on the live path changed.
//
// UserPromptSubmit is the first boundary that sees both the prompt and the bound identity. These
// drive the hook script against a stubbed dist CLI and assert what it does to that identity.

const SEP = ''

interface Scenario {
  prompt: string
  agentId?: string
  /** Roles the stub reports the identity already had, so `changed` can be computed honestly. */
  currentRoles?: string[]
  /** Make the stubbed agent-update fail, to check the hook reports rather than goes quiet. */
  failUpdate?: boolean
}

function stubCli(logPath: string, currentRoles: string[], failUpdate: boolean, prompt: string): string {
  return [
    '#!/usr/bin/env node',
    "import { appendFileSync } from 'node:fs'",
    'const argv = process.argv.slice(2)',
    `appendFileSync(${JSON.stringify(logPath)}, argv.join(${JSON.stringify(SEP)}) + '\\n')`,
    'const read = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }',
    "if (argv[0] === 'checkin-role-parse') {",
    `  process.stdout.write(JSON.stringify(${JSON.stringify(parseCheckInRoleRequest(prompt, { requireCheckInPrefix: true }))}))`,
    "} else if (argv[0] === 'agent-update') {",
    `  if (${JSON.stringify(failUpdate)}) { process.stdout.write('not json'); process.exit(1) }`,
    "  const roles = (read('--roles') || '').split(',').filter(Boolean)",
    `  const current = ${JSON.stringify(currentRoles)}`,
    '  const changed = JSON.stringify([...current].sort()) !== JSON.stringify([...roles].sort())',
    "  process.stdout.write(JSON.stringify({ ok: true, agentId: read('--id'), roles, changed }))",
    '} else {',
    "  process.stdout.write('{}')",
    '}',
    'process.exit(0)',
    ''
  ].join('\n')
}

function runHook(scenario: Scenario): { stdout: string; invocations: string[][] } {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-role-sync-'))
  try {
    const logPath = join(dir, 'cli.log')
    const stubDist = join(dir, 'fake-cli.mjs')
    writeFileSync(stubDist, stubCli(logPath, scenario.currentRoles ?? ['dev'], scenario.failUpdate === true, scenario.prompt))
    chmodSync(stubDist, 0o755)

    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    if (scenario.agentId) {
      writeFileSync(
        join(stateDir, 'claude-identity-ws-role-sync.json'),
        JSON.stringify({ agentId: scenario.agentId })
      )
    }

    const env = { ...process.env }
    delete env.CODORQ_AGENT_ID
    const result = spawnSync(process.execPath, [hookScript, '--agent', 'claude'], {
      encoding: 'utf-8',
      input: JSON.stringify({ prompt: scenario.prompt, session_id: 'sess-role-sync' }),
      env: {
        ...env,
        CODORQ_CHECKIN_ROLE_SYNC_DIST: stubDist,
        CODORQ_CHANNEL_STATE_DIR: stateDir,
        CODORQ_WORKSPACE_ID: 'ws-role-sync'
      }
    })

    const invocations = existsSync(logPath)
      ? readFileSync(logPath, 'utf-8').trim().split('\n').filter(Boolean).map((line) => line.split(SEP))
      : []
    return { stdout: result.stdout ?? '', invocations }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the reproduction: "c - kot reviewer" on a hook-bound dev identity applies reviewer before the turn', () => {
  const { stdout, invocations } = runHook({ prompt: 'c - kot reviewer', agentId: 'claude-ws-role-sync-1' })

  const update = invocations.find((argv) => argv[0] === 'agent-update')
  assert.ok(update, 'the bound identity must be updated, not left as dev')
  assert.deepEqual(update, ['agent-update', '--id', 'claude-ws-role-sync-1', '--roles', 'reviewer'])
  // The agent reads this, so it knows the roster already agrees and does not issue its own write.
  assert.match(stdout, /now registered as reviewer/)
})

test('plain c leaves the bound identity untouched', () => {
  const { stdout, invocations } = runHook({ prompt: 'c', agentId: 'claude-ws-role-sync-1' })

  assert.equal(invocations.find((argv) => argv[0] === 'agent-update'), undefined, 'nothing to change')
  assert.equal(stdout.trim(), '', 'a plain check-in must say nothing')
})

test('a check-in naming the role the identity already has writes nothing visible', () => {
  const { stdout } = runHook({
    prompt: 'c as reviewer',
    agentId: 'claude-ws-role-sync-1',
    currentRoles: ['reviewer']
  })

  assert.equal(stdout.trim(), '', 'an unchanged roster must not announce a write that did nothing')
})

// Finding 3c2b5e56: the hook ran on every prompt and the parser recognises a role name anywhere in
// the line, so an ordinary work instruction rewrote the agent's roles. A reviewer typing "make the
// dev server start" became a dev — on the same routing surface this task exists to protect, and
// worse than the original defect, which at least only fired once at registration.
test('an ordinary prompt containing a role word never touches the roster', () => {
  for (const prompt of [
    'make the dev server start',
    'run qa on this branch please',
    'review the docs_dev handoff',
    'fix the reviewer comments on PR 12'
  ]) {
    const { stdout, invocations } = runHook({ prompt, agentId: 'claude-ws-role-sync-1' })
    assert.equal(
      invocations.find((argv) => argv[0] === 'agent-update'),
      undefined,
      `"${prompt}" must not rewrite roles`
    )
    assert.equal(stdout.trim(), '', `"${prompt}" must say nothing`)
  }
})

test('a prompt that is not a check-in costs no subprocess at all', () => {
  const { invocations } = runHook({ prompt: 'please refactor the reviewer module', agentId: 'claude-ws-role-sync-1' })
  assert.deepEqual(invocations, [], 'the shape is rejected before anything is spawned')
})

test('a mid-session check-in still applies a named role', () => {
  const { stdout, invocations } = runHook({ prompt: 'c - kot reviewer', agentId: 'claude-ws-role-sync-1' })
  assert.ok(invocations.find((argv) => argv[0] === 'agent-update'), 'a real check-in must still work')
  assert.match(stdout, /now registered as reviewer/)
})

test('a check-in that named a role but could not apply it says so instead of going quiet', () => {
  const { stdout } = runHook({ prompt: 'c - kot reviewer', agentId: 'claude-ws-role-sync-1', failUpdate: true })
  assert.match(stdout, /apply them yourself with agent_update/, 'silence would hide that the fix did not happen')
})

// Replaces an earlier test that asserted silence here. Finding 30d32c48: a pane that warm-reclaimed
// carries a retired CODORQ_AGENT_ID, so the update fails and the identity stays dev — silence hides
// that the fix did not apply.
test('an unresolvable identity on a real check-in is reported, not swallowed', () => {
  const { stdout, invocations } = runHook({ prompt: 'c as qa' })
  assert.equal(invocations.find((argv) => argv[0] === 'agent-update'), undefined, 'nothing is guessed at')
  assert.match(stdout, /could not be resolved/)
})

test('the hook does not grant lead automatically', () => {
  const { stdout, invocations } = runHook({ prompt: 'c as lead', agentId: 'claude-ws-role-sync-1' })
  assert.equal(invocations.find((argv) => argv[0] === 'agent-update'), undefined, 'lead is an authority decision')
  assert.match(stdout, /does not grant lead/)
})

test('the hook is wired to UserPromptSubmit for Claude', () => {
  const wiring = readFileSync(join(repoRoot, 'src/hooks/wiring.ts'), 'utf8')
  assert.match(
    wiring,
    /event: 'UserPromptSubmit', command: join\(hooksDir, 'claude-user-prompt-submit\.sh'\)/,
    'a parser nothing invokes is what the previous candidate shipped'
  )
  const script = readFileSync(join(repoRoot, 'scripts/hooks/claude-user-prompt-submit.sh'), 'utf8')
  assert.match(script, /checkin-role-sync\.mjs/)
  assert.match(script, /\|\| true/, 'the hook must never block the operator prompt')
})

test('the live lead dispatch leaves the bound dev/backend roles unchanged', () => {
  for (const prompt of [
    'c — lead: ... went to delta for source QA ...',
    'c and review the QA handoff with the dev lead',
    'codorq-wake: automated runtime check-in — c qa',
    'codorq-wake: directed runtime prompt (not operator-typed) — c roles: qa,dev'
  ]) {
    const { stdout, invocations } = runHook({ prompt, agentId: 'claude-ws-role-sync-1', currentRoles: ['dev', 'backend_dev'] })
    assert.equal(invocations.some((argv) => argv[0] === 'agent-update'), false, prompt)
    assert.equal(stdout.trim(), '', prompt)
  }
})

test('explicit bare, marked and environment declarations still update the bound identity', () => {
  for (const prompt of ['c qa', 'c roles: qa,dev', 'c --roles qa,dev', 'CODORQ_AGENT_ROLES=qa,dev']) {
    const { invocations } = runHook({ prompt, agentId: 'claude-ws-role-sync-1' })
    const parsed = parseCheckInRoleRequest(prompt)
    assert.ok(parsed.ok)
    assert.deepEqual(invocations.find((argv) => argv[0] === 'agent-update'),
      ['agent-update', '--id', 'claude-ws-role-sync-1', '--roles', parsed.roles.join(',')], prompt)
  }
})


test('only reviewer reaches agent-update before a role-led instruction clause (dd57112d)', () => {
  for (const prompt of [
    'c as reviewer, and qa should inspect the build',
    'c as reviewer, and dev should fix the build',
    'c as reviewer, and lead should route the work',
    'c as reviewer, qa should inspect the build',
    'c as reviewer and qa should inspect the build'
  ]) {
    const { invocations } = runHook({ prompt, agentId: 'claude-ws-role-sync-1' })
    assert.deepEqual(invocations.find((argv) => argv[0] === 'agent-update'),
      ['agent-update', '--id', 'claude-ws-role-sync-1', '--roles', 'reviewer'], prompt)
  }
})

test('slash declarations apply the literal requested set to the bound identity (e0510315)', () => {
  const cases: Array<[string, string]> = [
    ['c - dev/reviewer', 'dev,reviewer'],
    ['c - dev/reviewer/QA', 'dev,reviewer,qa'],
    ['c qa/reviewer', 'qa,reviewer'],
    ['c roles: qa/dev', 'qa,dev'],
    ['c roles: qa / dev', 'qa,dev'],
    ['CODORQ_AGENT_ROLES="qa/dev"', 'qa,dev']
  ]
  for (const [prompt, roles] of cases) {
    const { stdout, invocations } = runHook({ prompt, agentId: 'claude-ws-role-sync-1' })
    assert.deepEqual(invocations.find((argv) => argv[0] === 'agent-update'),
      ['agent-update', '--id', 'claude-ws-role-sync-1', '--roles', roles], prompt)
    assert.equal(invocations.some((argv) => argv[0] === 'agent-register'), false, prompt)
    assert.match(stdout, /now registered as/, prompt)
  }
})

test('the hook keeps slash role words inside prose and runtime prompts inert (e0510315)', () => {
  for (const prompt of [
    'c dev/reviewer should inspect the qa build',
    'c and ask qa/dev to inspect',
    'codorq-wake: directed runtime prompt (not operator-typed) — c roles: qa/dev',
    'wake:auto c - dev/reviewer'
  ]) {
    const { stdout, invocations } = runHook({ prompt, agentId: 'claude-ws-role-sync-1' })
    assert.equal(invocations.some((argv) => argv[0] === 'agent-update'), false, prompt)
    assert.equal(stdout.trim(), '', prompt)
  }
  for (const prompt of [
    'c roles: reviewer/qa should inspect the dev build',
    'c as reviewer, and qa/dev should inspect the build'
  ]) {
    const { invocations } = runHook({ prompt, agentId: 'claude-ws-role-sync-1' })
    assert.deepEqual(invocations.find((argv) => argv[0] === 'agent-update'),
      ['agent-update', '--id', 'claude-ws-role-sync-1', '--roles', 'reviewer'], prompt)
  }
})
