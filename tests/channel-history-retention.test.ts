import test from 'node:test'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  archiveExpiredChannelHistory,
  readPersistedChannelMessages,
  startChannelServer,
  CHANNEL_HISTORY_ARCHIVE_DIR,
  DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS
} from '../src/channel/socket.js'

// Task d1374f16. readPersistedChannelMessages parses every line of every live daily file into one
// array and sorts it before applying a page limit of at most 200, so the cost of one read scales
// with total retained history rather than with the page. Retention is what bounds that, and these
// tests pin the bound, its reversibility, and the fact that a read genuinely stops seeing archived
// history.

const WS = 'ws-retention'
const NOW = Date.parse('2026-09-16T12:00:00.000Z')

function fixtureDir(): string {
  return mkdtempSync(join(tmpdir(), 'codorq-channel-retention-'))
}

function dayFile(dir: string, date: string, messages: number): void {
  const lines: string[] = []
  for (let index = 0; index < messages; index += 1) {
    lines.push(JSON.stringify({
      type: 'message',
      topic: `workspace/${WS}/lead`,
      sender: 'agent-1',
      message: `entry ${date} #${index}`,
      timestamp: `${date}T09:0${index % 10}:00.000Z`
    }))
  }
  writeFileSync(join(dir, `${date}.jsonl`), `${lines.join('\n')}\n`, 'utf-8')
}

test('history older than the retention window is archived and newer history is retained', () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-09-15', 2)
  dayFile(dir, '2026-09-10', 2)
  dayFile(dir, '2026-08-01', 2)
  dayFile(dir, '2026-04-06', 2)

  const result = archiveExpiredChannelHistory(dir, 7, () => NOW)

  assert.deepEqual(result.archived.sort(), ['2026-04-06.jsonl', '2026-08-01.jsonl'])
  assert.deepEqual(result.retained.sort(), ['2026-09-10.jsonl', '2026-09-15.jsonl'])

  const live = readdirSync(dir).filter((file) => file.endsWith('.jsonl')).sort()
  assert.deepEqual(live, ['2026-09-10.jsonl', '2026-09-15.jsonl'], 'only retained files stay in the live path')
})

test('archiving moves history rather than deleting it, and an operator can put it back', () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-04-06', 3)
  const originalBytes = readFileSync(join(dir, '2026-04-06.jsonl'), 'utf-8')

  archiveExpiredChannelHistory(dir, 7, () => NOW)

  const archived = join(dir, CHANNEL_HISTORY_ARCHIVE_DIR, '2026-04-06.jsonl')
  assert.equal(readFileSync(archived, 'utf-8'), originalBytes, 'archived history must be byte-identical')

  // Reversible by hand: moving the file back restores it to the live read path.
  renameSync(archived, join(dir, '2026-04-06.jsonl'))
  const restored = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 50 } as never)
  assert.equal(restored.messages.length, 3, 'restored history is readable again')
})

test('a read stops paying for archived history', () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-09-15', 2)
  dayFile(dir, '2026-04-06', 40)

  const before = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 200 } as never)
  assert.equal(before.messages.length, 42, 'setup: an unbounded read sees the whole history')

  archiveExpiredChannelHistory(dir, 7, () => NOW)

  const after = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 200 } as never)
  assert.equal(after.messages.length, 2, 'after archiving, only retained history is parsed and returned')
})

test('archiving is idempotent, so running it on every startup is safe', () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-04-06', 2)

  const first = archiveExpiredChannelHistory(dir, 7, () => NOW)
  const second = archiveExpiredChannelHistory(dir, 7, () => NOW)

  assert.deepEqual(first.archived, ['2026-04-06.jsonl'])
  assert.deepEqual(second.archived, [], 'a second pass finds nothing left to move')
  assert.equal(
    readdirSync(join(dir, CHANNEL_HISTORY_ARCHIVE_DIR)).length,
    1,
    'the archive is not duplicated or re-nested'
  )
})

test('files that are not daily history are left untouched', () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-04-06', 1)
  writeFileSync(join(dir, 'notes.txt'), 'operator notes', 'utf-8')
  writeFileSync(join(dir, 'topics-2026-04-06.jsonl'), '{}\n', 'utf-8')
  mkdirSync(join(dir, 'someone-elses-dir'))

  const result = archiveExpiredChannelHistory(dir, 7, () => NOW)

  assert.deepEqual(result.archived, ['2026-04-06.jsonl'], 'only exact YYYY-MM-DD.jsonl files are moved')
  const remaining = readdirSync(dir).sort()
  assert.ok(remaining.includes('notes.txt'), 'unrelated files stay put')
  assert.ok(remaining.includes('topics-2026-04-06.jsonl'), 'a name this policy does not understand is not guessed at')
  assert.ok(remaining.includes('someone-elses-dir'), 'directories are not touched')
})

test('a non-positive window disables retention instead of archiving everything', () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-04-06', 2)
  dayFile(dir, '2026-09-16', 2)

  for (const window of [0, -1, Number.NaN]) {
    const result = archiveExpiredChannelHistory(dir, window, () => NOW)
    assert.deepEqual(result.archived, [], `window ${window} must not archive anything`)
  }

  const live = readdirSync(dir).filter((file) => file.endsWith('.jsonl')).sort()
  assert.deepEqual(live, ['2026-04-06.jsonl', '2026-09-16.jsonl'], 'all history stays live when retention is off')
})

test('today is never archived, whatever the window', () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-09-16', 2)

  const result = archiveExpiredChannelHistory(dir, 1, () => NOW)

  assert.deepEqual(result.archived, [], "the current day's live channel must never be moved out from under readers")
  assert.deepEqual(result.retained, ['2026-09-16.jsonl'])
})

test('the default retention window is a positive number of days', () => {
  assert.ok(
    Number.isFinite(DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS) && DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS > 0,
    'a non-positive default would silently disable retention for every deployment'
  )
})

// The function above is only useful if the channel server actually calls it. Without this, the
// retention policy could be entirely unwired and every test in this file would still pass.
test('starting the channel server applies the retention window', async () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-04-06', 2)
  const today = new Date().toISOString().slice(0, 10)
  dayFile(dir, today, 1)

  const socketPath = join('/tmp', `cdq-retention-${randomUUID()}.sock`)
  const server = await startChannelServer({
    socketPath,
    historySize: 20,
    persistenceDir: dir,
    historyRetentionDays: 7
  })
  try {
    const live = readdirSync(dir).filter((file) => file.endsWith('.jsonl')).sort()
    assert.deepEqual(live, [`${today}.jsonl`], 'startup must move aged history out of the live read path')
    assert.deepEqual(
      readdirSync(join(dir, CHANNEL_HISTORY_ARCHIVE_DIR)).sort(),
      ['2026-04-06.jsonl'],
      'the aged file must be in the archive, not gone'
    )
  } finally {
    server.close()
  }
})

test('starting the channel server with retention disabled leaves history in place', async () => {
  const dir = fixtureDir()
  dayFile(dir, '2026-04-06', 2)

  const socketPath = join('/tmp', `cdq-retention-${randomUUID()}.sock`)
  const server = await startChannelServer({
    socketPath,
    historySize: 20,
    persistenceDir: dir,
    historyRetentionDays: 0
  })
  try {
    assert.deepEqual(
      readdirSync(dir).filter((file) => file.endsWith('.jsonl')),
      ['2026-04-06.jsonl'],
      'an operator who turns retention off keeps the previous behaviour'
    )
  } finally {
    server.close()
  }
})
