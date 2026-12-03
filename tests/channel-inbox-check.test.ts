import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const script = join(process.cwd(), 'scripts', 'channel-inbox-check.mjs')

test('channel inbox check prints only recent tail while marking large backlog read', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-inbox-'))
  try {
    const file = join(root, 'antigravity-test.jsonl')
    const lines = Array.from({ length: 12 }, (_, index) => JSON.stringify({
      timestamp: new Date(Date.UTC(2026, 4, 23, 4, index)).toISOString(),
      topic: 'workspace/codorq-runtime/tasks',
      sender: `agent-${index}`,
      message: `message ${index}`
    }))
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf-8')

    const result = spawnSync(process.execPath, [script, '--agent', 'antigravity', '--max', '3'], {
      env: { ...process.env, CODORQ_CHANNEL_INBOX_DIR: root },
      encoding: 'utf-8'
    })

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /3 recent of 12 unread message\(s\) for antigravity/)
    assert.match(result.stdout, /message 9/)
    assert.match(result.stdout, /message 11/)
    assert.match(result.stdout, /9 older unread message\(s\) marked read/)
    assert.doesNotMatch(result.stdout, /message 0/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('channel inbox check can silently catch up old backlog when backlog limit is zero', () => {
  const root = mkdtempSync(join(tmpdir(), 'codorq-inbox-'))
  try {
    const file = join(root, 'antigravity-test.jsonl')
    writeFileSync(file, `${JSON.stringify({
      timestamp: '2026-05-23T04:00:00.000Z',
      topic: 'workspace/codorq-runtime/tasks',
      sender: 'agent',
      message: 'noisy backlog'
    })}\n`, 'utf-8')

    const result = spawnSync(process.execPath, [script, '--agent', 'antigravity', '--max', '3', '--backlog-limit', '0'], {
      env: { ...process.env, CODORQ_CHANNEL_INBOX_DIR: root },
      encoding: 'utf-8'
    })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stdout, /noisy backlog/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
