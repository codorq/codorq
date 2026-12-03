import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { OPERATOR_OUTPUT_REMINDER } from '../scripts/lib/format-checkpoint.mjs'
import { boundIdentityAfterMint, extractRegistrationRefusal, formatBoundIdentityLine, formatBoundIdentityGuidance, formatIdentityProofLine, formatIdentityRecoveryLine } from '../scripts/lib/format-bound-identity.mjs'

test('formatBoundIdentityLine prints the bound agent identity block when a live agent occupies the pane/session', () => {
  const me = { id: 'claude-codorq-runtime-522', displayName: 'cl-codorq-gamma', roles: ['dev', 'qa'], sessionId: 'sess-abc' }
  const line = formatBoundIdentityLine(me)
  assert.match(line, /^Bound Identity: cl-codorq-gamma \(claude-codorq-runtime-522\) roles=dev,qa session=sess-abc$/)
})

test('formatBoundIdentityGuidance instructs adopting the identity instead of re-registering when bound', () => {
  const me = { id: 'claude-codorq-runtime-522', displayName: 'cl-codorq-gamma', roles: ['dev'], sessionId: 'sess-abc' }
  const guidance = formatBoundIdentityGuidance(me)
  assert.match(guidance, /already has a live Codorq identity/)
  assert.match(guidance, /Do NOT call agent_register/)
})

test('formatBoundIdentityLine emits an explicit absent marker when no agent is bound', () => {
  const line = formatBoundIdentityLine(null)
  assert.equal(line, 'Bound Identity: none')
})

test('formatBoundIdentityGuidance points to agent_register when no agent is bound', () => {
  const guidance = formatBoundIdentityGuidance(undefined)
  assert.match(guidance, /No bound identity found/)
  assert.match(guidance, /Call agent_register/)
})

test('formatBoundIdentityLine degrades to the ambiguous marker instead of asserting an identity', () => {
  const me = { id: 'claude-codorq-runtime-99', displayName: 'cl-codorq-99', roles: ['dev'], sessionId: 'sess-stale' }
  const line = formatBoundIdentityLine(me, { ambiguous: true })
  assert.equal(line, 'Bound Identity: ambiguous')
})

test('SessionStart emits the compact naming reminder from live identity/task bootstrap context', () => {
  const script = readFileSync(new URL('../scripts/session-start-summary.mjs', import.meta.url), 'utf8')
  assert.match(script, /console\.log\(OPERATOR_OUTPUT_REMINDER\)/)
  assert.match(script, /emitAgentCheckpoint\(workspaceId, effectiveAgentId, sessionSource, me\?\.displayName, taskTitles\)/)
  assert.match(OPERATOR_OUTPUT_REMINDER, /displayName\/callsign and task title/)
})

test('formatBoundIdentityGuidance gives verify-first guidance instead of an adopt instruction when ambiguous', () => {
  const me = { id: 'claude-codorq-runtime-99', displayName: 'cl-codorq-99', roles: ['dev'], sessionId: 'sess-stale' }
  const guidance = formatBoundIdentityGuidance(me, { ambiguous: true })
  assert.match(guidance, /verify with workspace_my_work/)
  assert.doesNotMatch(guidance, /already has a live Codorq identity — adopt it/)
})

test('formatIdentityProofLine prints the proof with a one-line atomic workspace_my_work instruction', () => {
  const me = { id: 'claude-codorq-runtime-522', displayName: 'cl-codorq-gamma', roles: ['dev'], sessionId: 'sess-abc' }
  const line = formatIdentityProofLine(me, 'codorq-runtime', 'tok_123-abc') ?? ''
  assert.match(line, /^Identity Proof: pass identityProof=tok_123-abc to your first workspace_my_work call with workspaceId=codorq-runtime agentId=claude-codorq-runtime-522;/)
  assert.equal(line.includes('\n'), false)
})

test('formatIdentityProofLine prints nothing without a bound identity or a minted proof', () => {
  const me = { id: 'claude-codorq-runtime-522', displayName: 'cl-codorq-gamma', roles: ['dev'], sessionId: 'sess-abc' }
  assert.equal(formatIdentityProofLine(null, 'codorq-runtime', 'tok'), null)
  assert.equal(formatIdentityProofLine(me, 'codorq-runtime', null), null)
})

test('formatIdentityRecoveryLine prints the exact-one replacement path only when continuity is unrecoverable', () => {
  const line = formatIdentityRecoveryLine({
    ok: false,
    reason: 'identity_continuity_unrecoverable',
    recovery: {
      registerExactlyOnce: true,
      message: 'Register exactly one fresh identity, then recover durable task and lead state.'
    }
  }) ?? ''
  assert.match(line, /^Identity Recovery: Register exactly one fresh identity/)
  assert.match(formatIdentityRecoveryLine({ ok: false, reason: 'previous_pane_still_live' }) ?? '', /return to it and adopt there/)
  assert.match(formatIdentityRecoveryLine({ ok: false, reason: 'current_pane_occupied' }) ?? '', /Do not displace it/)
  const unknown = formatIdentityRecoveryLine({ ok: false, reason: 'caller_ancestry_unverifiable' }) ?? ''
  assert.match(unknown, /retry the exact mint in your own pane/)
  assert.match(unknown, /Do not register a replacement or borrow another pane/)
  const stranded = formatIdentityRecoveryLine({ ok: false, reason: 'agent_session_not_live' }) ?? ''
  assert.match(stranded, /No process-backed live runtime session could be proven/)
  assert.match(stranded, /do not register a replacement/)
  assert.match(formatIdentityRecoveryLine({ ok: false, reason: 'new_refusal_code' }) ?? '', /proof mint was refused/)
  assert.equal(formatIdentityRecoveryLine({ ok: true, proof: 'proof' }), null)
})

const incidentPresenceStderr = [
  '[session-channel-presence] no model resolved for claude; continuing without --model',
  '[session-channel-presence] agent-register exited 1: Error: Incumbent provider process lifetime is changed or unverified; use own-pane identity proof before rebinding.',
  '    at _MemoryService.preparePaneBoundRegistration (file:///x/dist/chunk.js:1:1)',
  '[session-channel-presence] ERROR: Refusing to bind pane %42 (agent: <new-identity>) to workspace codorq-runtime: Error: Incumbent provider process lifetime is changed or unverified; use own-pane identity proof before rebinding.'
].join('\n')

test('a refused SessionStart registration reports the identity as unavailable with its original reason', () => {
  const opts = {
    registrationError: incidentPresenceStderr,
    mintCommand: 'node /serving/dist/index.js identity-proof-mint --workspace codorq-runtime --agent-id <agentId> --tmux-pane "$TMUX_PANE" --session sess-new'
  }
  assert.match(extractRegistrationRefusal(incidentPresenceStderr) ?? '', /^\[session-channel-presence\] ERROR: Refusing to bind pane %42/)
  assert.equal(formatBoundIdentityLine(null, opts), 'Bound Identity: unavailable (SessionStart registration was refused)')
  const guidance = formatBoundIdentityGuidance(null, opts)
  assert.match(guidance, /Incumbent provider process lifetime is changed or unverified/)
  assert.match(guidance, /Do NOT call agent_register/)
  assert.doesNotMatch(guidance, /Call agent_register to establish one/)
  assert.ok(guidance.includes(opts.mintCommand))
  assert.match(guidance, /identity_adopt/)
  assert.equal(guidance.includes('\n'), false)
})

test('registration diagnostics never relabel a bound identity or a quiet start', () => {
  const me = { id: 'claude-codorq-runtime-721', displayName: 'cl-codorq-eta', roles: ['dev'], sessionId: 'sess-new' }
  const opts = { registrationError: incidentPresenceStderr, mintCommand: 'mint' }
  assert.match(formatBoundIdentityLine(me, opts), /^Bound Identity: cl-codorq-eta \(claude-codorq-runtime-721\)/)
  assert.match(formatBoundIdentityGuidance(me, opts), /already has a live Codorq identity/)
  const warningOnly = { registrationError: '[session-channel-presence] no model resolved for claude; continuing without --model' }
  assert.equal(extractRegistrationRefusal(warningOnly.registrationError), null)
  assert.equal(formatBoundIdentityLine(null, warningOnly), 'Bound Identity: none')
  assert.equal(formatBoundIdentityLine(null, { ambiguous: true, ...opts }), 'Bound Identity: ambiguous')
})

test('SessionStart summary ignores the family-wide identity cache and forwards the registration refusal', () => {
  const script = readFileSync(new URL('../scripts/session-start-summary.mjs', import.meta.url), 'utf8')
  assert.match(script, /resolveAgentId\(codorqAgentId, agent, workspaceId, currentSessionId, \{ workspaceCache: false \}\)/)
  assert.match(script, /const registrationError = process\.env\.CODORQ_SESSION_START_REGISTRATION_ERROR/)
  assert.match(script, /mintCommand: `node \$\{distEntry\} identity-proof-mint/)
})

test('claude SessionStart hook hands presence stderr to the summary while keeping stdout and stderr', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-session-start-hook-'))
  try {
    const hook = join(root, 'scripts/hooks/claude-session-start.sh')
    mkdirSync(dirname(hook), { recursive: true })
    copyFileSync(new URL('../scripts/hooks/claude-session-start.sh', import.meta.url), hook)
    chmodSync(hook, 0o755)
    const stub = (name: string, body: string) => writeFileSync(join(root, 'scripts', name), body)
    stub('claude-turn-activity.mjs', '')
    stub('channel-inbox-check.mjs', '')
    stub('session-channel-presence.mjs', `
      let input = ''
      process.stdin.on('data', c => { input += c }).on('end', () => {
        process.stdout.write('presence-stdout\\n')
        process.stderr.write(${JSON.stringify(incidentPresenceStderr)} + '\\n')
        process.exit(input.includes('sess-new') ? 1 : 3)
      })
    `)
    stub('session-start-summary.mjs', `
      let input = ''
      process.stdin.on('data', c => { input += c }).on('end', () => {
        process.stdout.write(JSON.stringify({ input, refusal: process.env.CODORQ_SESSION_START_REGISTRATION_ERROR }))
      })
    `)
    const result = spawnSync('bash', [hook], {
      input: JSON.stringify({ session_id: 'sess-new' }),
      encoding: 'utf8',
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root }
    })
    assert.equal(result.status, 0, result.stderr)
    const [presenceOut, summaryOut] = result.stdout.split('presence-stdout\n')
    assert.equal(presenceOut, '')
    const summary = JSON.parse(summaryOut)
    assert.equal(summary.input, JSON.stringify({ session_id: 'sess-new' }) + '\n')
    assert.equal(summary.refusal, incidentPresenceStderr)
    assert.ok(result.stderr.includes('ERROR: Refusing to bind pane %42'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('after a refused registration a bootstrap record is bound only when its guarded proof mint succeeds', () => {
  const candidate = { id: 'claude-codorq-runtime-99', displayName: 'cl-codorq-beta', roles: ['dev'], sessionId: 'sess-new', status: 'expired' }
  const refused = { registrationError: incidentPresenceStderr }
  assert.equal(boundIdentityAfterMint(candidate, { ...refused, proofResult: { ok: false, reason: 'agent_session_not_live' } }), null,
    'same-session equality alone is not a verified binding')
  assert.equal(boundIdentityAfterMint(candidate, { ...refused, proofResult: null }), null)
  assert.equal(boundIdentityAfterMint(candidate, { ...refused, proofResult: { ok: true, proof: 'p' } }), candidate)
  assert.equal(boundIdentityAfterMint(candidate, { proofResult: { ok: false, reason: 'x' } }), candidate, 'without a refusal the existing behaviour is kept')
  assert.equal(boundIdentityAfterMint(null, refused), null)
})

function runSummaryWithStubCli(input: { env: Record<string, string>, me: unknown, mint: unknown, args?: string[] }) {
  // The fixture sits under an explicit ESM parent, as when TMPDIR lies inside the repository,
  // and declares its own CommonJS boundary for the require()-based stub CLI.
  const outer = mkdtempSync(join(tmpdir(), 'codorq-session-start-summary-'))
  writeFileSync(join(outer, 'package.json'), JSON.stringify({ type: 'module' }))
  const root = join(outer, 'fixture')
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }))
    mkdirSync(join(root, 'dist'), { recursive: true })
    mkdirSync(join(root, 'bin'), { recursive: true })
    mkdirSync(join(root, 'state'), { recursive: true })
    copyFileSync(new URL('../scripts/session-start-summary.mjs', import.meta.url), join(root, 'scripts/session-start-summary.mjs'))
    cpSync(new URL('../scripts/lib', import.meta.url), join(root, 'scripts/lib'), { recursive: true })
    const calls = join(root, 'calls.log')
    writeFileSync(join(root, 'dist/index.js'), `
      const fs = require('node:fs')
      const [cmd, ...rest] = process.argv.slice(2)
      fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([cmd, ...rest]) + '\\n')
      const out = (o) => process.stdout.write(JSON.stringify(o))
      if (cmd === 'workspace-resolve') out({ ok: true, workspace: { id: 'ws-test' } })
      else if (cmd === 'workspace-bootstrap') out({ ok: true, bootstrap: {
        workspace: { id: 'ws-test', title: 'Test Workspace' },
        me: ${JSON.stringify(input.me)},
        tasks: { assignedToMe: [{ id: 'task-old', title: 'Predecessor task', status: 'in_progress' }] }
      } })
      else if (cmd === 'identity-proof-mint') out(${JSON.stringify(input.mint)})
      else if (cmd === 'workspace-my-work') out({ ok: true,
        readyForMyRoles: { reviewer: [{ id: 'queue-review-1', title: 'Queued review for ' + rest[rest.indexOf('--agent-id') + 1], status: 'ready_for_review' }], qa: [] },
        openFindings: [{ severity: 'high', title: 'Finding for ' + rest[rest.indexOf('--agent-id') + 1] }],
        channelAttention: [{ sender: 'lead', message: 'Attention for ' + rest[rest.indexOf('--agent-id') + 1] }] })
      else out({ ok: false })
    `)
    const tmuxStub = join(root, 'bin/tmux')
    writeFileSync(tmuxStub, '#!/bin/sh\nexit 1\n')
    chmodSync(tmuxStub, 0o755)
    const result = spawnSync(process.execPath, [join(root, 'scripts/session-start-summary.mjs'), '--agent', 'claude', ...(input.args || [])], {
      input: JSON.stringify({ session_id: 'sess-new', source: 'startup', cwd: root }),
      encoding: 'utf8',
      env: {
        PATH: `${join(root, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: root,
        TMUX_PANE: '%901042',
        CODORQ_CHANNEL_STATE_DIR: join(root, 'state'),
        CODORQ_AUTO_SYNC_CLAUDE_MEMORY: '0',
        ...input.env
      }
    })
    const invoked = readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    return { stdout: result.stdout, status: result.status, invoked }
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
}

const assertUnavailable = (stdout: string, candidateId: string, reason: string) => {
  assert.match(stdout, /^Bound Identity: unavailable \(SessionStart registration was refused\)$/m)
  assert.match(stdout, /Incumbent provider process lifetime is changed or unverified/)
  assert.ok(stdout.includes(`proof mint for candidate ${candidateId} was refused (reason=${reason})`))
  assert.doesNotMatch(stdout, /Bound Identity: cl-/)
  assert.doesNotMatch(stdout, /already has a live Codorq identity/)
  assert.doesNotMatch(stdout, /Identity Proof:|Identity Recovery:/)
  assert.doesNotMatch(stdout, /Predecessor task/)
  assert.match(stdout, /Assigned to you: none/)
}

test('summary wiring: a refused registration never presents an inherited predecessor as bound', () => {
  const { stdout, status, invoked } = runSummaryWithStubCli({
    env: { CODORQ_AGENT_ID: 'claude-codorq-runtime-99', CODORQ_SESSION_START_REGISTRATION_ERROR: incidentPresenceStderr },
    me: { id: 'claude-codorq-runtime-99', displayName: 'cl-codorq-beta', roles: ['dev', 'reviewer'], sessionId: 'sess-old', status: 'expired' },
    mint: { ok: false, reason: 'identity_continuity_unrecoverable', recovery: { registerExactlyOnce: true, message: 'start a fresh conversation' } }
  })
  assert.equal(status, 0)
  assertUnavailable(stdout, 'claude-codorq-runtime-99', 'identity_continuity_unrecoverable')
  assert.doesNotMatch(stdout, /start a fresh conversation/)
  assert.equal(invoked.filter(([cmd]) => cmd === 'identity-proof-mint').length, 1)
})

test('summary wiring: a same-session record is not bound when its guarded mint refuses', () => {
  const { stdout, status } = runSummaryWithStubCli({
    env: { CODORQ_SESSION_START_REGISTRATION_ERROR: incidentPresenceStderr },
    me: { id: 'claude-codorq-runtime-77', displayName: 'cl-codorq-old', roles: ['dev'], sessionId: 'sess-new', status: 'expired' },
    mint: { ok: false, reason: 'agent_session_not_live' }
  })
  assert.equal(status, 0)
  assertUnavailable(stdout, 'claude-codorq-runtime-77', 'agent_session_not_live')
})

test('summary wiring: a record whose guarded mint succeeds stays bound despite a refusal line', () => {
  for (const sessionId of ['sess-new', 'canonical-runtime-session']) {
    const { stdout, status, invoked } = runSummaryWithStubCli({
      env: { CODORQ_SESSION_START_REGISTRATION_ERROR: incidentPresenceStderr },
      me: { id: 'claude-codorq-runtime-721', displayName: 'cl-codorq-eta', roles: ['dev'], sessionId, status: 'active' },
      mint: { ok: true, proof: 'stub-proof' }
    })
    assert.equal(status, 0)
    assert.match(stdout, new RegExp(`^Bound Identity: cl-codorq-eta \\(claude-codorq-runtime-721\\) roles=dev session=${sessionId}$`, 'm'))
    assert.match(stdout, /Identity Proof: pass identityProof=stub-proof .*agentId=claude-codorq-runtime-721;/)
    assert.doesNotMatch(stdout, /Bound Identity: unavailable/)
    const mint = invoked.find(([cmd]) => cmd === 'identity-proof-mint')
    assert.deepEqual(mint, ['identity-proof-mint', '--workspace', 'ws-test', '--agent-id', 'claude-codorq-runtime-721',
      '--tmux-pane', '%901042', '--session', 'sess-new'])
  }
})

test('summary wiring: enriched sections never query or show a refused predecessor (lead roles or full detail)', () => {
  const variants: Array<{ env: Record<string, string>, args: string[] }> = [
    { env: { CODORQ_AGENT_ROLES: 'lead,dev' }, args: [] },
    { env: {}, args: ['--detail', 'full'] }
  ]
  for (const variant of variants) {
    const { stdout, status, invoked } = runSummaryWithStubCli({
      env: { CODORQ_AGENT_ID: 'claude-codorq-runtime-99', CODORQ_SESSION_START_REGISTRATION_ERROR: incidentPresenceStderr, ...variant.env },
      args: variant.args,
      me: { id: 'claude-codorq-runtime-99', displayName: 'cl-codorq-beta', roles: ['lead'], sessionId: 'sess-old', status: 'expired' },
      mint: { ok: false, reason: 'identity_continuity_unrecoverable' }
    })
    assert.equal(status, 0)
    assertUnavailable(stdout, 'claude-codorq-runtime-99', 'identity_continuity_unrecoverable')
    assert.equal(invoked.some(([cmd]) => cmd === 'workspace-my-work'), false, 'no agent queue query for the predecessor')
    assert.doesNotMatch(stdout, /claude-codorq-runtime-99\b(?!.*was refused)/m)
    assert.doesNotMatch(stdout, /Queued review for|Finding for|Attention for/)
  }
})

test('summary wiring: a mint-verified identity keeps its enriched queues after a refusal line', () => {
  const { stdout, status, invoked } = runSummaryWithStubCli({
    env: { CODORQ_AGENT_ROLES: 'lead', CODORQ_SESSION_START_REGISTRATION_ERROR: incidentPresenceStderr },
    me: { id: 'claude-codorq-runtime-721', displayName: 'cl-codorq-eta', roles: ['lead'], sessionId: 'sess-new', status: 'active' },
    mint: { ok: true, proof: 'stub-proof' }
  })
  assert.equal(status, 0)
  const query = invoked.find(([cmd]) => cmd === 'workspace-my-work')
  assert.ok(query && query.includes('claude-codorq-runtime-721'))
  assert.match(stdout, /Queued review for claude-codorq-runtime-721/)
})
