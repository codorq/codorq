import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveAgentId, reconcileAgentIdWithPaneEvidence } from '../scripts/lib/resolve-agent-id.mjs'

function makeStateDir() {
  return mkdtempSync(join(tmpdir(), 'codorq-state-'))
}

test('resolveAgentId prefers env var when set', () => {
  const dir = makeStateDir()
  try {
    const got = resolveAgentId('claude-x-99', 'claude', 'workspace-a', 'session-1', { stateDir: dir })
    assert.equal(got, 'claude-x-99')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveAgentId reads identity file when env unset (production hook path: stdin consumed)', () => {
  const dir = makeStateDir()
  try {
    writeFileSync(
      join(dir, 'claude-identity-codorq-runtime.json'),
      JSON.stringify({ agentId: 'claude-codorq-runtime-42', workspaceId: 'codorq-runtime', family: 'claude' })
    )
    const got = resolveAgentId(null, 'claude', 'codorq-runtime', null, { stateDir: dir })
    assert.equal(got, 'claude-codorq-runtime-42')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveAgentId falls back to session state file when identity missing', () => {
  const dir = makeStateDir()
  try {
    writeFileSync(
      join(dir, 'claude-abc-123.json'),
      JSON.stringify({ agentId: 'claude-fallback-7' })
    )
    const got = resolveAgentId(null, 'claude', 'workspace-a', 'abc-123', { stateDir: dir })
    assert.equal(got, 'claude-fallback-7')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveAgentId returns null when no source available', () => {
  const dir = makeStateDir()
  try {
    const got = resolveAgentId(null, 'claude', 'workspace-a', 'no-such-session', { stateDir: dir })
    assert.equal(got, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveAgentId handles workspace ids with special chars (sanitize)', () => {
  const dir = makeStateDir()
  try {
    writeFileSync(
      join(dir, 'claude-identity-my_ws_with_slashes.json'),
      JSON.stringify({ agentId: 'claude-sanitized-1' })
    )
    const got = resolveAgentId(null, 'claude', 'my/ws/with/slashes', null, { stateDir: dir })
    assert.equal(got, 'claude-sanitized-1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveAgentId ignores empty agentId in identity file', () => {
  const dir = makeStateDir()
  try {
    writeFileSync(
      join(dir, 'claude-identity-ws.json'),
      JSON.stringify({ agentId: '   ' })
    )
    const got = resolveAgentId(null, 'claude', 'ws', null, { stateDir: dir })
    assert.equal(got, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reconcileAgentIdWithPaneEvidence prefers the live pane occupant over a stale env-derived id', () => {
  const candidates = [
    { agentId: 'claude-codorq-runtime-521', workspaceId: 'codorq-runtime', family: 'claude', tmuxPane: '%901263', watchPid: null, mtime: 100 }
  ]
  const result = reconcileAgentIdWithPaneEvidence('claude-codorq-runtime-99', candidates, { tmuxPane: '%901263' })
  assert.deepEqual(result, { agentId: 'claude-codorq-runtime-521', ambiguous: false })
})

test('reconcileAgentIdWithPaneEvidence reports ambiguous when two distinct live identities claim the same pane', () => {
  const candidates = [
    { agentId: 'claude-codorq-runtime-521', workspaceId: 'codorq-runtime', family: 'claude', tmuxPane: '%901263', watchPid: null, mtime: 100 },
    { agentId: 'claude-codorq-runtime-99', workspaceId: 'codorq-runtime', family: 'claude', tmuxPane: '%901263', watchPid: null, mtime: 90 }
  ]
  const result = reconcileAgentIdWithPaneEvidence('claude-codorq-runtime-99', candidates, { tmuxPane: '%901263' })
  assert.deepEqual(result, { agentId: null, ambiguous: true })
})

test('reconcileAgentIdWithPaneEvidence leaves envAgentId unchanged when no candidate targets this pane', () => {
  const candidates = [
    { agentId: 'claude-codorq-runtime-7', workspaceId: 'codorq-runtime', family: 'claude', tmuxPane: '%909999', watchPid: null, mtime: 100 }
  ]
  const result = reconcileAgentIdWithPaneEvidence('claude-codorq-runtime-99', candidates, { tmuxPane: '%901263' })
  assert.deepEqual(result, { agentId: 'claude-codorq-runtime-99', ambiguous: false })
})

test('reconcileAgentIdWithPaneEvidence leaves envAgentId unchanged when no tmuxPane is given', () => {
  const candidates = [
    { agentId: 'claude-codorq-runtime-521', workspaceId: 'codorq-runtime', family: 'claude', tmuxPane: '%901263', watchPid: null, mtime: 100 }
  ]
  const result = reconcileAgentIdWithPaneEvidence('claude-codorq-runtime-99', candidates, {})
  assert.deepEqual(result, { agentId: 'claude-codorq-runtime-99', ambiguous: false })
})

test('resolveAgentId with workspaceCache:false never returns the stale family-wide predecessor', () => {
  const dir = makeStateDir()
  try {
    writeFileSync(
      join(dir, 'claude-identity-codorq-runtime.json'),
      JSON.stringify({ agentId: 'claude-codorq-runtime-99', workspaceId: 'codorq-runtime', updatedAt: '2026-05-15T19:31:25.952Z' })
    )
    const noOpt = { stateDir: dir, workspaceCache: false }
    assert.equal(resolveAgentId(null, 'claude', 'codorq-runtime', 'sess-new', noOpt), null)

    writeFileSync(
      join(dir, 'claude-sess-new.json'),
      JSON.stringify({ agentId: 'claude-codorq-runtime-721', sessionId: 'sess-new', tmuxPane: '%901042', workspaceId: 'codorq-runtime' })
    )
    assert.equal(resolveAgentId(null, 'claude', 'codorq-runtime', 'sess-new', noOpt), 'claude-codorq-runtime-721')
    assert.equal(resolveAgentId(null, 'claude', 'codorq-runtime', 'sess-new', { stateDir: dir }), 'claude-codorq-runtime-99')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
