import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { acknowledgeDurableWorkspaceCursor, readInboxDbRows, readInboxFileRows, stripInboxCursorPosition } from '../src/core/workspace-briefs.js'
import type { WorkspaceBriefsDeps } from '../src/core/workspace-briefs.js'
import { randomUUID } from 'node:crypto'
import { CHANNEL_HISTORY_ARCHIVE_DIR, CHANNEL_LINE_CHUNK_BYTES, DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS, archiveExpiredChannelHistory, sendChannelPost, startChannelServer } from '../src/channel/socket.js'

// Task b5224c6a review findings 07460de2-...3945 (PostgreSQL never read the messages table),
// ...3944 (read-compare-write ACK), ...3946 (lead cursor cache), ...3943 (the daily file name is
// chosen from the message timestamp, so a clock set back appended behind the frontier) and
// ...3949 (archived days vanished from the inbox): the store readers and the acknowledgement are
// exercised against a captured PostgreSQL adapter, hand-written daily files and one real channel
// server with an injected clock.

function postgresDeps(rows: unknown[] = []) {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const deps = {
    getAdapter: () => ({
      engine: 'postgres' as const,
      requirePostgres: () => ({ query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return { rows } } }),
      requireSqlite: () => { throw new Error('sqlite must not be touched on the PostgreSQL path') }
    }),
    getSqliteDb: () => { throw new Error('sqlite must not be touched on the PostgreSQL path') },
    getOptions: () => ({ dataDir: undefined })
  } as unknown as WorkspaceBriefsDeps
  return { deps, calls }
}

test('PostgreSQL inbox rows come from the messages table in rowid order after the frontier, with ISO timestamps', async () => {
  const stored = new Date('2026-11-03T10:00:00.000Z')
  const { deps, calls } = postgresDeps([
    { id: 41, topic: 'workspace/ws/instructions', sender: 'lead-1', message: 'ASSIGNMENT: task', timestamp: stored, metadata_json: JSON.stringify({ kind: 'assignment', audience: [{ type: 'agent', agentId: 'dev-1' }] }) },
    { id: '42', topic: 'workspace/ws/agent/dev-1', sender: 'lead-1', message: 'direct', timestamp: '2026-11-03T10:00:01.000Z', metadata_json: null }
  ])
  const rows = await readInboxDbRows(deps, ['workspace/ws/instructions', 'workspace/ws/agent/dev-1'], 40, 500)
  assert.equal(calls.length, 1)
  assert.match(calls[0].sql, /FROM messages/)
  assert.match(calls[0].sql, /session_id = ANY\(\$1\)/)
  assert.match(calls[0].sql, /id > \$2/)
  assert.match(calls[0].sql, /ORDER BY id ASC LIMIT \$3/)
  assert.deepEqual(calls[0].values, [['workspace/ws/instructions', 'workspace/ws/agent/dev-1'], 40, 500])
  assert.deepEqual(rows.map((row) => [row.id, row.store, row.position, row.timestamp]), [
    ['db:41', 'db', 41, '2026-11-03T10:00:00.000Z'],
    ['db:42', 'db', 42, '2026-11-03T10:00:01.000Z']
  ])
  assert.equal(rows[0].metadata?.kind, 'assignment')
  assert.equal(rows[1].metadata, undefined)
  assert.deepEqual(await readInboxDbRows(deps, [], 0, 500), [], 'no topics, no query')
  assert.equal(calls.length, 1)
  // The bounded form counts what earlier pages delivered: rows after the acknowledgement up to
  // the page's start, in the same order and under the same window.
  await readInboxDbRows(deps, ['workspace/ws/agent/dev-1'], 40, 500, 60)
  assert.match(calls[1].sql, /id > \$2 AND id <= \$4 ORDER BY id ASC LIMIT \$3/)
  assert.deepEqual(calls[1].values, [['workspace/ws/agent/dev-1'], 40, 500, 60])
})

const fileLine = (topic: string, message: string, timestamp: string, messageId?: string) =>
  JSON.stringify({ type: 'message', topic, sender: 'lead-1', message, timestamp, ...(messageId ? { messageId } : {}) })
const fileRows = (...args: Parameters<typeof readInboxFileRows>) => readInboxFileRows(...args).rows.map((row) => {
  assert.ok(typeof row.position === 'string', 'file rows carry string positions')
  return { ...row, position: row.position }
})
const fresh = () => ({ filesScanned: 0, filesSkipped: 0, linesParsed: 0, bytesRead: 0 })
// The positions the reader assigns to the non-blank lines of a file written as raw.join('\n') + '\n':
// file, index among non-blank lines, byte offset just past the line.
const positionsFor = (file: string, raw: string[]) => {
  const out: string[] = []
  let offset = 0
  let index = -1
  for (const line of raw) {
    offset += Buffer.byteLength(line) + 1
    if (!line.trim()) continue
    index += 1
    out.push(`${file}:${String(index).padStart(10, '0')}:${String(offset).padStart(12, '0')}`)
  }
  return out
}

test('channel-file rows are positioned by daily file and line index, resume after a position, and keep their messageId', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-files-'))
  try {
    const dir = join(dataDir, 'channel-events')
    mkdirSync(dir)
    const dayOne = [
      fileLine('workspace/ws/agent/dev-1', 'day one, first', '2026-11-02T09:00:00.000Z', 'm-1'),
      '',
      fileLine('workspace/ws/other', 'not my topic', '2026-11-02T09:00:01.000Z', 'm-x'),
      fileLine('workspace/ws/agent/dev-1', 'day one, second', '2026-11-02T09:00:02.000Z', 'm-2')
    ]
    const dayTwo = [fileLine('workspace/ws/agent/dev-1', 'day two', '2026-11-03T09:00:00.000Z')]
    writeFileSync(join(dir, '2026-11-02.jsonl'), dayOne.join('\n') + '\n')
    writeFileSync(join(dir, '2026-11-03.jsonl'), dayTwo.join('\n') + '\n')
    const [p1, , p2] = positionsFor('2026-11-02.jsonl', dayOne)
    const [p3] = positionsFor('2026-11-03.jsonl', dayTwo)
    const topics = new Set(['workspace/ws/agent/dev-1'])

    const all = fileRows(dataDir, topics, '', 500)
    assert.deepEqual(all.map((row) => [row.id, row.position, row.message]), [
      ['m-1', p1, 'day one, first'],
      ['m-2', p2, 'day one, second'],
      [`h:${p3}`, p3, 'day two']
    ], 'the line index counts non-blank lines and the offset is the byte past the line; a line without messageId gets a deterministic id')
    assert.deepEqual(fileRows(dataDir, topics, p1, 500).map((row) => row.id), ['m-2', `h:${p3}`])
    assert.deepEqual(fileRows(dataDir, topics, '2026-11-02.jsonl:0000000000', 500).map((row) => row.id), ['m-2', `h:${p3}`], 'a position recorded without an offset resumes by counting lines')
    assert.deepEqual(fileRows(dataDir, topics, p2, 1).map((row) => row.id), [`h:${p3}`])
    assert.deepEqual(fileRows(dataDir, topics, '', 500, p2).map((row) => row.id), ['m-1', 'm-2'], 'the bounded form stops at the page start, inclusive')
    const scan = readInboxFileRows(dataDir, topics, '', 500)
    assert.equal(scan.scannedTo, p3, 'the scan reports the last examined position')
    assert.equal(scan.truncated, false)
    assert.deepEqual(readInboxFileRows(undefined, topics, '', 500), { rows: [], scannedTo: '', truncated: false })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a day ordinary retention archives stays in the inbox until acknowledged, ahead of the live days, each day read once', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-archive-'))
  try {
    const dir = join(dataDir, 'channel-events')
    mkdirSync(dir)
    const topic = 'workspace/ws/agent/dev-1'
    // Fifteen days old and never acknowledged.
    const oldDay = [
      fileLine(topic, 'instruction nobody acted on', '2026-10-19T08:00:00.000Z', 'm-old'),
      fileLine('workspace/ws/other', 'not my topic', '2026-10-19T08:00:01.000Z', 'm-x')
    ]
    const movingDay = [fileLine(topic, 'moving day', '2026-10-20T08:00:00.000Z', 'm-moving')]
    const today = [fileLine(topic, 'today', '2026-11-03T09:00:00.000Z', 'm-today')]
    const [pOld] = positionsFor('2026-10-19.jsonl', oldDay)
    const [pMoving] = positionsFor('2026-10-20.jsonl', movingDay)
    const [pToday] = positionsFor('2026-11-03.jsonl', today)
    const expected = [['m-old', pOld], ['m-moving', pMoving], ['m-today', pToday]]
    writeFileSync(join(dir, '2026-10-19.jsonl'), oldDay.join('\n') + '\n')
    const moving = movingDay.join('\n') + '\n'
    writeFileSync(join(dir, '2026-10-20.jsonl'), moving)
    writeFileSync(join(dir, '2026-11-03.jsonl'), today.join('\n') + '\n')
    const topics = new Set([topic])
    assert.deepEqual(fileRows(dataDir, topics, '', 500).map((row) => [row.id, row.position]), expected, 'before archival')

    // The channel server's startup retention sweep, fourteen days, moves the old day away.
    const archived = archiveExpiredChannelHistory(dir, DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS, () => Date.parse('2026-11-03T12:00:00.000Z'))
    assert.deepEqual(archived.archived, ['2026-10-19.jsonl'])
    assert.deepEqual(readdirSync(dir).filter((file) => file.endsWith('.jsonl')).sort(), ['2026-10-20.jsonl', '2026-11-03.jsonl'])
    // A day retention is moving while a read lists the directories: present in both places. The
    // archived day is now absent from the live directory, so it is read through the fallback.
    writeFileSync(join(dir, CHANNEL_HISTORY_ARCHIVE_DIR, '2026-10-20.jsonl'), moving)

    assert.deepEqual(fileRows(dataDir, topics, '', 500).map((row) => [row.id, row.position]), expected,
      'after archival: the archived day comes first by name, the moving day once, and no position changed')
    assert.deepEqual(fileRows(dataDir, topics, pOld, 500).map((row) => row.id), ['m-moving', 'm-today'], 'an acknowledged archived row is passed; the rest stay')
    assert.deepEqual(fileRows(dataDir, topics, pMoving, 500).map((row) => row.id), ['m-today'])
    assert.deepEqual(fileRows(dataDir, topics, '', 1).map((row) => row.id), ['m-old'], 'the allowance is honoured across directories')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the channel server never files a later publication under an earlier day, so the file position stays an arrival order after a clock set back and across a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-clock-'))
  const persistenceDir = join(dataDir, 'channel-events')
  // Short socket paths: a Unix socket path is limited to about a hundred bytes.
  const socketPath = join('/tmp', `inbox-clock-${randomUUID()}.sock`)
  const restartedSocketPath = join('/tmp', `inbox-clock-${randomUUID()}.sock`)
  const topic = 'workspace/ws/agent/dev-1'
  const topics = new Set([topic])
  let clock = Date.parse('2026-11-03T10:00:00.000Z')
  const liveFiles = () => readdirSync(persistenceDir).filter((file) => file.endsWith('.jsonl')).sort()
  // Retention disabled: the server's startup sweep uses the real clock, and this case is about
  // the publish clock, not retention.
  let channel = await startChannelServer({ socketPath, historySize: 10, historyRetentionDays: 0, persistenceDir, now: () => clock })
  try {
    await sendChannelPost(socketPath, { topic, sender: 'lead-1', message: 'before the clock went back', messageId: 'm-day3' })
    const acknowledgedUpTo = fileRows(dataDir, topics, '', 500)[0]
    assert.match(acknowledgedUpTo.position, /^2026-11-03\.jsonl:0000000000:\d{12}$/)

    // The clock is set back across midnight. The real filename rule would have filed the next
    // publication under 2026-11-02, behind every position in 2026-11-03.
    clock = Date.parse('2026-11-02T23:30:00.000Z')
    await sendChannelPost(socketPath, { topic, sender: 'lead-1', message: 'after the clock went back', messageId: 'm-rollback' })
    assert.deepEqual(liveFiles(), ['2026-11-03.jsonl'], 'no earlier day file is created')
    const afterRollback = fileRows(dataDir, topics, acknowledgedUpTo.position, 500)
    assert.deepEqual(afterRollback.map((row) => row.id), ['m-rollback'], 'the later publication is ahead of the acknowledged position')
    assert.match(afterRollback[0].position, /^2026-11-03\.jsonl:0000000001:\d{12}$/)
    assert.equal(afterRollback[0].timestamp, acknowledgedUpTo.timestamp, 'a set-back clock publishes at the floor, never behind it')

    // A restart with the clock still behind rebuilds the floor from the persisted history.
    channel.close()
    channel = await startChannelServer({ socketPath: restartedSocketPath, historySize: 10, historyRetentionDays: 0, persistenceDir, now: () => clock })
    await sendChannelPost(restartedSocketPath, { topic, sender: 'lead-1', message: 'after a restart', messageId: 'm-restart' })
    assert.deepEqual(liveFiles(), ['2026-11-03.jsonl'])
    assert.deepEqual(fileRows(dataDir, topics, afterRollback[0].position, 500).map((row) => row.id), ['m-restart'])

    // Once the clock catches up, publications carry their own time again.
    clock = Date.parse('2026-11-04T00:00:00.000Z')
    await sendChannelPost(restartedSocketPath, { topic, sender: 'lead-1', message: 'next day', messageId: 'm-day4' })
    assert.deepEqual(liveFiles(), ['2026-11-03.jsonl', '2026-11-04.jsonl'])
    assert.equal(fileRows(dataDir, topics, '2026-11-03.jsonl:0000000002', 500)[0].timestamp, '2026-11-04T00:00:00.000Z')
  } finally {
    channel.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a restarted server never reopens an archived day: with the clock behind it, the next publication opens the following day above every archived position', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-archived-restart-'))
  const persistenceDir = join(dataDir, 'channel-events')
  mkdirSync(persistenceDir)
  const socketPath = join('/tmp', `inbox-archived-${randomUUID()}.sock`)
  const topic = 'workspace/ws/agent/dev-1'
  const topics = new Set([topic])
  // The last acknowledged row sits in a day far older than the retention window, so the server's
  // ordinary startup sweep (real clock, default retention) archives it before anything is read.
  writeFileSync(join(persistenceDir, '2026-10-01.jsonl'), fileLine(topic, 'acknowledged long ago', '2026-10-01T18:00:00.000Z', 'm-archived') + '\n')
  const acknowledgedPosition = '2026-10-01.jsonl:0000000000'
  const clock = Date.parse('2026-09-30T12:00:00.000Z')
  const channel = await startChannelServer({ socketPath, historySize: 10, persistenceDir, now: () => clock })
  try {
    assert.deepEqual(readdirSync(join(persistenceDir, CHANNEL_HISTORY_ARCHIVE_DIR)), ['2026-10-01.jsonl'], 'startup retention archived the day')
    await sendChannelPost(socketPath, { topic, sender: 'lead-1', message: 'after a restart with the clock behind the archived day', messageId: 'm-after' })
    assert.deepEqual(readdirSync(persistenceDir).filter((file) => file.endsWith('.jsonl')), ['2026-10-02.jsonl'], 'a new day after the archived one, never its name')
    const rows = fileRows(dataDir, topics, '', 500)
    assert.deepEqual(rows.map((row) => [row.id, row.timestamp]), [
      ['m-archived', '2026-10-01T18:00:00.000Z'],
      ['m-after', '2026-10-02T00:00:00.000Z']
    ], 'the archived row keeps its timestamp and the new publication sits above it at the floor')
    assert.match(rows[0].position, /^2026-10-01\.jsonl:0000000000:\d{12}$/)
    assert.match(rows[1].position, /^2026-10-02\.jsonl:0000000000:\d{12}$/)
    assert.deepEqual(fileRows(dataDir, topics, acknowledgedPosition, 500).map((row) => row.id), ['m-after'], 'the publication is ahead of the archived acknowledgement')
  } finally {
    channel.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a small page or a bounded prefix in a large daily file parses only the lines it needs and stops reading early', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-large-day-'))
  try {
    const dir = join(dataDir, 'channel-events')
    mkdirSync(dir)
    const topic = 'workspace/ws/agent/dev-1'
    const topics = new Set([topic])
    const lines: string[] = []
    for (let index = 0; index < 4000; index++) {
      lines.push(fileLine(index % 2 === 0 ? topic : 'workspace/ws/other', `row ${index} `.padEnd(200, '.'), '2026-11-03T09:00:00.000Z', `m-${index}`))
    }
    const path = join(dir, '2026-11-03.jsonl')
    writeFileSync(path, lines.join('\n') + '\n')
    const size = statSync(path).size

    const page = fresh()
    const first = readInboxFileRows(dataDir, topics, '2026-11-03.jsonl:0000001999', 4, undefined, page)
    assert.deepEqual(first.rows.map((row) => row.id), ['m-2000', 'm-2002'])
    assert.equal(page.linesParsed, 4, 'lines at or before the frontier are counted, never parsed; the allowance counts examined lines, whatever their topic')
    assert.equal(first.truncated, true, 'lines remain beyond the allowance')
    assert.ok(page.bytesRead < size, `the file is not read to the end (${page.bytesRead} of ${size} bytes)`)
    assert.equal(page.filesScanned, 1)

    // Resuming at a recorded position reads from that byte, not from the start of the day.
    const resumed = fresh()
    assert.ok(typeof first.rows[1].position === 'string', 'file resume position is a string')
    assert.deepEqual(fileRows(dataDir, topics, first.rows[1].position, 4, undefined, resumed).map((row) => row.id), ['m-2004', 'm-2006'])
    assert.ok(resumed.bytesRead <= CHANNEL_LINE_CHUNK_BYTES, `one chunk suffices when resuming at an offset (${resumed.bytesRead} bytes)`)

    const prefix = fresh()
    assert.equal(fileRows(dataDir, topics, '', 500, '2026-11-03.jsonl:0000000005', prefix).length, 3, 'rows 0, 2 and 4 are mine')
    assert.equal(prefix.linesParsed, 6, 'the prefix count parses up to its bound and stops at the first line beyond it')
    assert.ok(prefix.bytesRead < size)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a day of other agents\' traffic is examined within the allowance, the scan position moves past it, and the one relevant row behind it is still found', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'inbox-noise-'))
  try {
    const dir = join(dataDir, 'channel-events')
    mkdirSync(dir)
    const topic = 'workspace/ws/agent/dev-1'
    const topics = new Set([topic])
    const raw: string[] = []
    for (let index = 0; index < 1200; index++) raw.push(fileLine('workspace/ws/other', `noise ${index}`, '2026-11-03T09:00:00.000Z', `n-${index}`))
    raw.push(fileLine(topic, 'the one for me', '2026-11-03T09:00:01.000Z', 'm-last'))
    writeFileSync(join(dir, '2026-11-03.jsonl'), raw.join('\n') + '\n')
    const positions = positionsFor('2026-11-03.jsonl', raw)

    const one = fresh()
    const first = readInboxFileRows(dataDir, topics, '', 500, undefined, one)
    assert.deepEqual(first.rows, [])
    assert.equal(first.scannedTo, positions[499], 'the scan reports how far it got, so the caller can move its frontier past the noise')
    assert.equal(first.truncated, true)
    assert.equal(one.linesParsed, 500, 'exactly the allowance was examined')

    const two = fresh()
    const second = readInboxFileRows(dataDir, topics, first.scannedTo, 500, undefined, two)
    assert.deepEqual(second.rows, [])
    assert.equal(second.scannedTo, positions[999])
    assert.equal(second.truncated, true)
    assert.equal(two.linesParsed, 500)
    assert.ok(two.bytesRead <= CHANNEL_LINE_CHUNK_BYTES, 'resuming at the recorded offset reads one chunk, not the prefix')

    const three = fresh()
    const third = readInboxFileRows(dataDir, topics, second.scannedTo, 500, undefined, three)
    assert.deepEqual(third.rows.map((row) => row.id), ['m-last'])
    assert.equal(third.scannedTo, positions[1200])
    assert.equal(third.truncated, false, 'the day is exhausted')
    assert.equal(three.linesParsed, 201)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the PostgreSQL acknowledgement is one upsert whose every component only grows, with NULL treated as nothing', async () => {
  const { deps, calls } = postgresDeps()
  await acknowledgeDurableWorkspaceCursor(deps, { v: 2, w: 'ws', l: 'dev-1', s: 7, m: { d: 42, f: '2026-11-03.jsonl:0000000005' } })
  await acknowledgeDurableWorkspaceCursor(deps, { v: 2, w: 'ws', l: 'dev-1', s: 3 })
  assert.equal(calls.length, 2, 'no read before the write: the comparison lives in the statement')
  for (const call of calls) {
    assert.match(call.sql, /^INSERT INTO workspace_event_acknowledgements/)
    assert.match(call.sql, /acknowledged_event_id = GREATEST\(workspace_event_acknowledgements\.acknowledged_event_id, excluded\.acknowledged_event_id\)/)
    assert.match(call.sql, /acknowledged_message_db_id = GREATEST\(COALESCE\(workspace_event_acknowledgements\.acknowledged_message_db_id, 0\), COALESCE\(excluded\.acknowledged_message_db_id, 0\)\)/)
    assert.match(call.sql, /acknowledged_message_file_pos = GREATEST\(COALESCE\(workspace_event_acknowledgements\.acknowledged_message_file_pos, ''\), COALESCE\(excluded\.acknowledged_message_file_pos, ''\)\)/)
  }
  assert.deepEqual(calls[0].values.slice(0, 5), ['ws', 'dev-1', 7, 42, '2026-11-03.jsonl:0000000005'])
  assert.deepEqual(calls[1].values.slice(0, 5), ['ws', 'dev-1', 3, null, null], 'a legacy cursor sends NULL, which the statement ignores')
})

test('the PostgreSQL ACK boundary rejects malformed seek positions before any query', async () => {
  const { deps, calls } = postgresDeps()
  for (const position of [
    '2026-11-03.jsonl:0000000000:NaN',
    '2026-11-03.jsonl:0000000000:Infinity',
    '2026-11-03.jsonl:0000000000:-1',
    '2026-11-03.jsonl:0000000000:0000000001.5',
    '2026-11-03.jsonl:0000000000:9007199254740992',
    '2026-11-03.jsonl:9007199254740992',
    '2026-11-03.jsonl:0000000000:000000000100:extra'
  ]) {
    await acknowledgeDurableWorkspaceCursor(deps, { v: 2, w: 'ws', l: 'dev-1', s: 7, m: { d: 42, f: position } })
    assert.equal(calls.length, 0, position)
  }
  await acknowledgeDurableWorkspaceCursor(deps, { v: 2, w: 'ws', l: 'dev-1', s: 7, m: { d: 42, f: '2026-11-03.jsonl:0000000000:000000000100' } })
  assert.equal(calls.length, 1, 'valid current position still reaches the existing atomic upsert')
})

test('cursor decoding accepts canonical safe positions including zero and the safe integer limit', () => {
  for (const f of ['', '2026-11-03.jsonl:0000000000', '2026-11-03.jsonl:0000000000:000000000000', '2026-11-03.jsonl:9007199254740991:9007199254740991']) {
    const original = { v: 2, w: 'ws', l: 'dev-1', s: 0, m: { d: 0, f } }
    const encoded = Buffer.from(JSON.stringify(original)).toString('base64url')
    const decoded = JSON.parse(Buffer.from(stripInboxCursorPosition(encoded), 'base64url').toString('utf8'))
    assert.deepEqual(decoded, { v: 2, w: 'ws', l: 'dev-1', s: 0 }, f)
  }
})

test('stripping the inbox position keeps the task-snapshot cursor and leaves cursors without one untouched', () => {
  const encode = (cursor: Record<string, unknown>) => Buffer.from(JSON.stringify(cursor)).toString('base64url')
  const decode = (cursor: string) => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  const withInbox = encode({ v: 2, w: 'ws', l: 'lead-1', s: 9, t: '2026-11-03T10:00:00.000Z', m: { d: 5, f: '' } })
  assert.deepEqual(decode(stripInboxCursorPosition(withInbox)), { v: 2, w: 'ws', l: 'lead-1', s: 9, t: '2026-11-03T10:00:00.000Z' })
  const withoutInbox = encode({ v: 2, w: 'ws', l: 'lead-1', s: 9 })
  assert.equal(stripInboxCursorPosition(withoutInbox), withoutInbox)
  assert.equal(stripInboxCursorPosition('not-a-cursor'), 'not-a-cursor')
})
