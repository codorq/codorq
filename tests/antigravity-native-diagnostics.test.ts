import test from 'node:test'
import assert from 'node:assert/strict'
import { runNativeAntigravityHook } from '../scripts/antigravity-native-hook.mjs'

function fixture(failure?: string) {
  const calls: any[] = []
  const receipts: any[] = []
  const runtime = {
    owner: { ok: true, primaryPaneId: '%900042', clientPid: 101 }, env: {}, rootDir: '/fixture',
    resolveProject: () => ({ ok: true, projectPath: '/repo', source: 'client_cwd' }),
    diagnostic: (receipt: any) => receipts.push(receipt),
    probe: (_command: string, args: string[], options: any) => {
      calls.push({ args, options })
      if (failure && args.some(arg => arg.includes(failure))) return { status: 7, stderr: 'SECRET private payload conversation proof', stdout: 'SECRET' }
      return { status: 0, stdout: args.includes('workspace-resolve')
        ? JSON.stringify({ ok: true, workspace: { id: 'native-workspace' } })
        : args[0].endsWith('session-start-summary.mjs') ? 'Bound Identity fixture\nIdentity Proof: pass identityProof=PRIVATE_TOKEN to your first workspace_my_work call with workspaceId=fixture' : '' }
    }
  }
  return { runtime, calls, receipts }
}
const payload = { conversationId: 'SECRET_conversation', invocationNum: 0, workspaceId: 'foreign', agentId: 'foreign', cwd: '/foreign' }

test('sanitized receipts distinguish successful context/proof output without persisting sensitive output', () => {
  const { runtime, calls, receipts } = fixture()
  const output = runNativeAntigravityHook(payload, 'start', runtime)
  assert.match(JSON.stringify(output), /PRIVATE_TOKEN/)
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].outcome, 'startup_injected')
  assert.equal(receipts[0].proofEmitted, true)
  assert.equal(receipts[0].startupContextEmitted, true)
  assert.doesNotMatch(JSON.stringify(receipts), /SECRET|PRIVATE_TOKEN|foreign|\/repo/)
  const normalized = JSON.parse(calls[1].options.input)
  assert.equal(normalized.workspaceId, 'native-workspace')
  assert.equal(normalized.projectPath, '/repo')
  assert.equal(normalized.cwd, '/repo')
  assert.equal(normalized.agentId, undefined)
})

for (const [stage, reason] of [['workspace-resolve', 'workspace_resolution_failed'], ['session-channel-presence', 'presence_failed'], ['session-start-summary', 'startup_summary_failed']] as const) {
  test(`child ${stage} nonzero exit is recorded and cannot claim startup success`, () => {
    const { runtime, calls, receipts } = fixture(stage)
    const output = runNativeAntigravityHook(payload, 'start', runtime)
    assert.match(JSON.stringify(output), new RegExp(reason))
    assert.equal(receipts[0].outcome, reason)
    assert.equal(receipts[0].startupContextEmitted, false)
    assert.equal(receipts[0].stages.at(-1).exitCode, 7)
    assert.ok(!calls.slice(calls.findIndex(call => call.args.some((arg: string) => arg.includes(stage))) + 1).length)
    assert.doesNotMatch(JSON.stringify(receipts), /SECRET|PRIVATE_TOKEN/)
  })
}

test('throw, timeout and exhausted shared deadline have fixed sanitized error codes', () => {
  for (const error of [Object.assign(new Error('SECRET'), { code: 'ETIMEDOUT' }), new Error('SECRET'), Object.assign(new Error('SECRET'), { code: 'ENOENT' })]) {
    const { runtime, receipts } = fixture()
    runtime.probe = () => { throw error }
    runNativeAntigravityHook(payload, 'start', runtime)
    assert.equal(receipts[0].stages.at(-1).timeout, (error as any).code === 'ETIMEDOUT')
    assert.doesNotMatch(JSON.stringify(receipts), /SECRET/)
  }
  const { runtime, calls, receipts } = fixture()
  let clock = 0
  const output = runNativeAntigravityHook(payload, 'start', { ...runtime, now: () => clock,
    resolveProject: () => { clock = 20001; return { ok: true, projectPath: '/repo', source: 'client_cwd' } } })
  assert.equal(calls.length, 0)
  assert.match(JSON.stringify(output), /workspace_resolution_failed/)
  assert.equal(receipts[0].stages.at(-1).error, 'deadline_exhausted')
})

test('no owner and unresolved workspace refuse before presence, without echoing arbitrary reasons', () => {
  const { runtime, calls, receipts } = fixture()
  runNativeAntigravityHook(payload, 'start', { ...runtime, owner: { ok: false, reason: 'SECRET' } })
  assert.equal(calls.length, 0)
  assert.equal(receipts[0].outcome, 'owner_unverified')
  runtime.probe = () => ({ status: 0, stdout: '{}' })
  runNativeAntigravityHook(payload, 'start', runtime)
  assert.equal(receipts[1].outcome, 'workspace_unresolved')
  assert.doesNotMatch(JSON.stringify(receipts), /SECRET/)
})

test('resume stays on turn path for nonzero invocation, retains conversation correlation and never ends client', () => {
  const { runtime, calls, receipts } = fixture()
  const output = runNativeAntigravityHook({ ...payload, invocationNum: 1 }, 'stop', runtime)
  assert.deepEqual(output, { decision: 'stop' })
  assert.ok(calls.every(call => !call.args.includes('end') && !call.args[0].endsWith('session-start-summary.mjs')))
  assert.equal(JSON.parse(calls[1].options.input).sessionId, payload.conversationId)
  assert.equal(receipts[0].proofEmitted, false)
})

test('empty startup output and context without proof do not establish onboarding', () => {
  for (const text of ['', 'Bound Identity: none\nUseful memory', 'Guidance mentions identityProof and Identity Proof: but contains no handoff.']) {
    const { runtime, receipts } = fixture()
    const original = runtime.probe
    runtime.probe = (command, args, options) => args[0].endsWith('session-start-summary.mjs') ? { status: 0, stdout: text } : original(command, args, options)
    runNativeAntigravityHook(payload, 'start', runtime)
    assert.equal(receipts[0].proofEmitted, false)
    assert.equal(receipts[0].outcome, text ? 'startup_context_unverified' : 'startup_summary_failed')
  }
})

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('real Node child exit and timeout are recorded in persistent sanitized capture receipts', () => {
  const logDir = mkdtempSync(join(tmpdir(), 'cq388-native-receipts-'))
  const stderr: string[] = []
  const previousError = console.error
  console.error = (value: any) => stderr.push(String(value))
  try {
    for (const timeout of [false, true]) {
      const { runtime } = fixture()
      const original = runtime.probe
      runNativeAntigravityHook(payload, 'start', { ...runtime, diagnostic: undefined,
        env: { CODORQ_CAPTURE_LOG_DIR: logDir },
        probe: (command: string, args: string[], options: any) => {
          if (!args[0].endsWith('session-channel-presence.mjs')) return original(command, args, options)
          return spawnSync(process.execPath, ['-e', timeout ? 'setTimeout(() => {}, 15000)' : "process.stderr.write('PRIVATE_CHILD'); process.stdout.write('PRIVATE_PROOF'); process.exit(8)"],
            { ...options, cwd: process.cwd(), timeout: timeout ? 50 : 2000 })
        }
      })
    }
    const records = readdirSync(logDir).flatMap(file => readFileSync(join(logDir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    assert.equal(records.length, 2)
    assert.equal(records[0].stages.at(-1).exitCode, 8)
    assert.equal(records[1].stages.at(-1).timeout, true)
    assert.equal(records[1].stages.at(-1).error, 'timeout')
    assert.equal(records.every(record => record.outcome === 'presence_failed' && !record.proofEmitted), true)
    assert.doesNotMatch(JSON.stringify(records), /PRIVATE_CHILD|PRIVATE_PROOF|SECRET_conversation/)
    assert.doesNotMatch(stderr.join('\n'), /PRIVATE_CHILD|PRIVATE_PROOF|SECRET_conversation/)
    assert.equal(stderr.length, 2)
  } finally {
    console.error = previousError
    rmSync(logDir, { recursive: true, force: true })
  }
})

// Task 8dca9687: from 2026-11-16 every presence stage failed with exit 1 and the receipt kept only
// byte counts. The receipt now names the presence child's own refusal code, never its text.
test('a presence failure records a fixed reason, never the child output', () => {
  const refusal = [
    '[session-channel-presence] agent-register exited 1: Error: Agent SECRET-agent is already live on session SECRET-session. Refusing to resume it from a second transport',
    '[session-channel-presence] ERROR: Refusing to bind pane %SECRET (agent: SECRET-agent) to workspace SECRET-ws: Error: Agent SECRET-agent is already live on session SECRET-session.'
  ].join('\n')
  for (const [stderr, reason] of [
    [refusal, 'registration_refused_live_identity'],
    ['[session-channel-presence] ERROR: Refusing to bind pane %1 (agent: SECRET) to workspace SECRET: agent-register exited with status 1', 'registration_refused'],
    ['[session-channel-presence] provider_process_unverified: refusing registration from stale or unknown process evidence', 'provider_process_unverified'],
    ['[session-channel-presence] workspace_unresolved: SECRET; no presence claim written for pane %1', 'workspace_unresolved'],
    ['SECRET private payload conversation proof', 'unclassified']
  ] as const) {
    const { runtime, receipts } = fixture()
    const probe = runtime.probe
    runtime.probe = (command: string, args: string[], options: any) => args.some(arg => arg.includes('session-channel-presence'))
      ? { status: 1, stderr, stdout: '' }
      : probe(command, args, options)
    runNativeAntigravityHook(payload, 'turn', runtime)
    const presence = receipts[0].stages.find((stage: any) => stage.stage === 'presence')
    assert.equal(receipts[0].outcome, 'presence_failed')
    assert.equal(presence.reason, reason)
    assert.doesNotMatch(JSON.stringify(receipts), /SECRET/)
  }
})

// The hook never checks MCP connectivity, and the same refusal runs before presence for an
// unverified pane or a missing conversation id. It may only say MCP is not disabled.
test('every start refusal says presence does not disable MCP, without claiming the tools are connected', () => {
  const presence = fixture('session-channel-presence').runtime
  const unownedPane = { ...fixture().runtime, owner: { ok: false, reason: 'no_owned_pane' } }
  for (const [reason, runtime, input] of [
    ['presence_failed', presence, payload],
    ['no_owned_pane', unownedPane, payload],
    ['missing_conversation_id', fixture().runtime, { ...payload, conversationId: undefined }]
  ] as const) {
    const message = (runNativeAntigravityHook(input, 'start', runtime) as any).injectSteps[0].ephemeralMessage
    assert.match(message, new RegExp(reason))
    assert.match(message, /does not disable Codorq MCP: if your Codorq MCP tools are connected, keep using them/, reason)
    assert.match(message, /follow any identity or transport refusal/, reason)
    assert.doesNotMatch(message, /still connected|are connected and usable/, reason)
    assert.match(message, /do not register a duplicate/, reason)
  }
})
