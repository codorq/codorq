import test from 'node:test'
import assert from 'node:assert/strict'
import { TmuxBackend } from '../src/execution/session-controller.js'
import { spawnSync } from 'node:child_process'

test('TmuxBackend.listCodorqSessions finds sessions with CODORQ_SESSION_ID', (t) => {
  // This test requires tmux to be installed and working on the host.
  const tmuxCheck = spawnSync('tmux', ['-V'])
  if (tmuxCheck.status !== 0) {
    t.skip('tmux not found, skipping liveness test')
    return
  }

  // The only test that starts a real tmux session, and the one place the `codorq` prefix cannot be
  // namespaced away: listCodorqSessions discovers sessions by CODORQ_SESSION_NAME_PREFIX
  // (src/execution/session-controller.ts:678), so a `tns-` name is invisible to the function under
  // test. Safe regardless — the name is unique per run and the session is killed in `finally`.
  const testSessionName = `codorq-test-linkage-${Date.now()}`
  const testSessionId = `test-sess-${Date.now()}`

  try {
    // 1. Start a tmux session manually and set the environment variable.
    spawnSync('tmux', ['new-session', '-d', '-s', testSessionName, 'sleep 10'])
    spawnSync('tmux', ['set-environment', '-t', testSessionName, 'CODORQ_SESSION_ID', testSessionId])

    // 2. Use TmuxBackend to list sessions.
    const backend = new TmuxBackend()
    const sessions = backend.listCodorqSessions()

    // 3. Verify the session is found and linked to the correct sessionId.
    const match = sessions.find(s => s.tmuxSessionName === testSessionName)
    assert.ok(match, `Session ${testSessionName} should be found`)
    assert.equal(match.sessionId, testSessionId, 'sessionId should match')

  } finally {
    spawnSync('tmux', ['kill-session', '-t', testSessionName])
  }
})
