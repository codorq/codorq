import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

function setupSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'codorq-poller-test-'))
  const historyDir = join(root, 'history')
  const inboxDir = join(root, 'inbox')
  mkdirSync(historyDir, { recursive: true })
  mkdirSync(inboxDir, { recursive: true })
  return { root, historyDir, inboxDir }
}

function writeHistory(historyDir: string, filename: string, lines: any[]) {
  writeFileSync(join(historyDir, filename), lines.map(l => JSON.stringify(l)).join('\n') + '\n')
}

test('channel-inbox-poller filters cross-workspace targetless messages', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    writeHistory(historyDir, '1.jsonl', [
      {
        type: 'message',
        topic: 'workspace/ws-A/tasks',
        timestamp: new Date().toISOString(),
        message: 'hello A',
        metadata: {}
      },
      {
        type: 'message',
        topic: 'workspace/ws-B/tasks',
        timestamp: new Date().toISOString(),
        message: 'hello B',
        metadata: {}
      }
    ])

    const outPath = join(inboxDir, 'claude.jsonl')
    
    // Poll for workspace ws-A
    const result = spawnSync(process.execPath, [
      'scripts/channel-inbox-poller.mjs',
      '--agent', 'claude',
      '--history-dir', historyDir,
      '--out-path', outPath,
      '--cursor-path', join(inboxDir, 'cursor.json'),
      '--workspace', 'ws-A',
      '--once'
    ], { encoding: 'utf-8' })
    
    if (result.status !== 0) {
      console.error(result.stderr, result.error)
    }
    assert.equal(result.status, 0)
    
    const outText = readFileSync(outPath, 'utf-8')
    const outLines = outText.split('\n').filter(Boolean).map(l => JSON.parse(l))
    
    // Should only have the ws-A message
    assert.equal(outLines.length, 1)
    assert.equal(outLines[0].topic, 'workspace/ws-A/tasks')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('channel-inbox-poller rejects explicitly targeted messages from other workspaces', () => {
  const { root, historyDir, inboxDir } = setupSandbox()
  try {
    writeHistory(historyDir, '1.jsonl', [
      {
        type: 'message',
        topic: 'workspace/ws-B/tasks',
        timestamp: new Date().toISOString(),
        message: 'hello B targeted',
        metadata: { to: 'claude' }
      }
    ])

    const outPath = join(inboxDir, 'claude.jsonl')
    
    // Poll for workspace ws-A
    const result = spawnSync(process.execPath, [
      'scripts/channel-inbox-poller.mjs',
      '--agent', 'claude',
      '--history-dir', historyDir,
      '--out-path', outPath,
      '--cursor-path', join(inboxDir, 'cursor.json'),
      '--workspace', 'ws-A',
      '--once'
    ], { encoding: 'utf-8' })
    
    assert.equal(result.status, 0)
    
    let outLines: any[] = []
    try {
      const outText = readFileSync(outPath, 'utf-8')
      outLines = outText.split('\n').filter(Boolean).map(l => JSON.parse(l))
    } catch {
      // file might not exist if 0 messages
    }
    
    // Should NOT have the ws-B message since we are bound to ws-A
    assert.equal(outLines.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
