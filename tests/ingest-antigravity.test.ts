import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { collectAntigravitySessions, parseAntigravityLogsFile } from '../src/ingest/antigravity.js'

test('parseAntigravityLogsFile parses logs.json into a session', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-antigravity-ingest-'))
  const file = join(root, 'logs.json')
  writeFileSync(file, JSON.stringify([
    {
      sessionId: 'gem-session-1',
      messageId: 0,
      type: 'user',
      message: 'Review the current repo design.',
      timestamp: '2026-04-08T08:00:00.000Z'
    },
    {
      sessionId: 'gem-session-1',
      messageId: 1,
      type: 'model',
      message: 'Here is the review.',
      timestamp: '2026-04-08T08:01:00.000Z'
    }
  ], null, 2))

  const session = parseAntigravityLogsFile(file)
  assert.ok(session)
  assert.equal(session.id, 'gem-session-1')
  assert.equal(session.agent, 'antigravity')
  assert.equal(session.messages.length, 2)
  assert.equal(session.messages[0]?.role, 'user')
  assert.equal(session.messages[1]?.role, 'assistant')
})

test('collectAntigravitySessions finds nested logs.json files', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-antigravity-collect-'))
  const sessionDir = join(root, 'project-a')
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'logs.json'), JSON.stringify([
    {
      sessionId: 'gem-session-2',
      type: 'user',
      message: 'Hello',
      timestamp: '2026-04-08T08:00:00.000Z'
    }
  ]))

  const sessions = collectAntigravitySessions(root, 10)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0]?.id, 'gem-session-2')
})
