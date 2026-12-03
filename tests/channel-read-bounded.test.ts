import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CHANNEL_LINE_CHUNK_BYTES,
  evaluateChannelReadPressure,
  forEachChannelHistoryLine,
  readPersistedChannelMessages,
  type ChannelMessage,
  type ChannelReadOptions
} from '../src/channel/socket.js'

// Task d1374f16, review finding 2ebfe54d. The reader used to parse every line of every live file,
// collect all matches, sort the whole array, and only then slice to a page of at most 200. Request
// cost therefore tracked total retained history rather than the page returned. It now walks files
// newest-first and stops once the page is satisfied.
//
// Two things have to hold for that to be a fix rather than a rewrite: the output must be unchanged,
// and the cost must actually stop growing. The first suite pins the output against a reference
// implementation of the original algorithm; the second measures the work the reader reports doing.

const WS = 'ws-bounded'

function fixtureDir(): string {
  return mkdtempSync(join(tmpdir(), 'codorq-channel-bounded-'))
}

/**
 * The original algorithm, verbatim in behaviour: read everything, sort globally, then page. Kept
 * here as the oracle so the rewrite is judged against what it replaced rather than against my
 * understanding of what it replaced.
 */
function referenceRead(
  files: Map<string, ChannelMessage[]>,
  options: ChannelReadOptions
): { messages: ChannelMessage[]; hasMore: boolean } {
  const limit = Math.max(1, Math.min(200, options.limit ?? 50))
  const workspacePrefix = `workspace/${options.workspaceId}/`
  const before = options.before ? new Date(options.before).toISOString() : undefined
  const rows: Array<{ message: ChannelMessage; sequence: number }> = []
  let sequence = 0
  for (const name of [...files.keys()].sort()) {
    for (const message of files.get(name) || []) {
      if (options.topic ? message.topic !== options.topic : !message.topic.startsWith(workspacePrefix)) {
        continue
      }
      rows.push({ message, sequence })
      sequence += 1
    }
  }
  rows.sort((left, right) =>
    right.message.timestamp.localeCompare(left.message.timestamp) || right.sequence - left.sequence)
  const filtered = rows.filter(({ message }) => !(before && message.timestamp >= before))
  const messages = filtered.slice(0, limit).map((row) => row.message)
  return { messages, hasMore: filtered.length > messages.length }
}

function writeFixture(dir: string, files: Map<string, ChannelMessage[]>): void {
  for (const [name, messages] of files) {
    writeFileSync(
      join(dir, `${name}.jsonl`),
      `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`,
      'utf-8'
    )
  }
}

/** Deterministic pseudo-random so a failure is reproducible from the seed alone. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function buildHistory(random: () => number, dayCount: number, perDay: number): Map<string, ChannelMessage[]> {
  const files = new Map<string, ChannelMessage[]>()
  for (let day = 0; day < dayCount; day += 1) {
    const date = new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10)
    const messages: ChannelMessage[] = []
    for (let index = 0; index < perDay; index += 1) {
      // Deliberately coarse timestamps so same-timestamp ties are common: ties are where an
      // ordering rewrite is most likely to diverge.
      const hour = String(Math.floor(random() * 4)).padStart(2, '0')
      messages.push({
        type: 'message',
        topic: random() < 0.5 ? `workspace/${WS}/lead` : `workspace/${WS}/tasks`,
        sender: 'agent',
        message: `${date} #${index}`,
        timestamp: `${date}T${hour}:00:00.000Z`
      })
    }
    files.set(date, messages)
  }
  return files
}

test('the bounded reader returns exactly what the original global-sort reader returned', () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const random = makeRandom(seed)
    const dir = fixtureDir()
    const files = buildHistory(random, 6, 7)
    writeFixture(dir, files)

    for (const options of [
      { workspaceId: WS, limit: 5 },
      { workspaceId: WS, limit: 50 },
      { workspaceId: WS, limit: 1 },
      { workspaceId: WS, limit: 10, topic: `workspace/${WS}/lead` },
      { workspaceId: WS, limit: 10, before: '2026-01-04T00:00:00.000Z' }
    ] satisfies ChannelReadOptions[]) {
      const actual = readPersistedChannelMessages(dir, options)
      const expected = referenceRead(files, options)
      assert.deepEqual(
        actual.messages,
        expected.messages,
        `seed ${seed} options ${JSON.stringify(options)}: page must match the original ordering`
      )
      assert.equal(actual.hasMore, expected.hasMore, `seed ${seed}: hasMore must match`)
    }
  }
})

test('paging through with the cursor still visits every message exactly once, in order', () => {
  const dir = fixtureDir()
  const files = buildHistory(makeRandom(99), 5, 6)
  writeFixture(dir, files)

  const expected = referenceRead(files, { workspaceId: WS, limit: 200 }).messages
  const seen: ChannelMessage[] = []
  let cursor: string | undefined
  for (let page = 0; page < 50; page += 1) {
    const result = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 4, cursor })
    seen.push(...result.messages)
    if (!result.hasMore || !result.nextCursor) break
    cursor = result.nextCursor
  }

  assert.deepEqual(seen, expected, 'cursor paging must reconstruct the full ordering without gaps or repeats')
})

test('same-day cursor pages do not let newer ineligible rows evict older rows', () => {
  const dir = fixtureDir()
  const date = '2026-09-23'
  const messages: ChannelMessage[] = Array.from({ length: 6 }, (_, index) => ({
    type: 'message',
    topic: `workspace/${WS}/lead`,
    sender: 'agent',
    message: `row${index}`,
    timestamp: `${date}T00:00:0${index}.000Z`
  }))
  const files = new Map([[date, messages]])
  writeFixture(dir, files)

  const seen: ChannelMessage[] = []
  let cursor: string | undefined
  for (let page = 0; page < messages.length; page += 1) {
    const result = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 1, cursor })
    seen.push(...result.messages)
    if (!result.hasMore || !result.nextCursor) break
    cursor = result.nextCursor
  }

  assert.deepEqual(seen.map((message) => message.message), ['row5', 'row4', 'row3', 'row2', 'row1', 'row0'])
})

test('same-day before filtering happens before the bounded group is filled', () => {
  const dir = fixtureDir()
  const date = '2026-09-23'
  const messages: ChannelMessage[] = Array.from({ length: 6 }, (_, index) => ({
    type: 'message',
    topic: `workspace/${WS}/lead`,
    sender: 'agent',
    message: `row${index}`,
    timestamp: `${date}T00:00:0${index}.000Z`
  }))
  writeFixture(dir, new Map([[date, messages]]))

  const result = readPersistedChannelMessages(dir, {
    workspaceId: WS,
    limit: 1,
    before: `${date}T00:00:02.000Z`
  })

  assert.deepEqual(result.messages.map((message) => message.message), ['row1'])
  assert.equal(result.hasMore, true)
})

test('cursor tie skips retain append-order paging after timestamp-bound selection', () => {
  const dir = fixtureDir()
  const date = '2026-09-23'
  const timestamps = [0, 1, 1, 1, 2, 3]
  const messages: ChannelMessage[] = timestamps.map((seconds, index) => ({
    type: 'message',
    topic: `workspace/${WS}/lead`,
    sender: 'agent',
    message: `row${index}`,
    timestamp: `${date}T00:00:0${seconds}.000Z`
  }))
  writeFixture(dir, new Map([[date, messages]]))

  const seen: ChannelMessage[] = []
  let cursor: string | undefined
  for (let page = 0; page < messages.length; page += 1) {
    const result = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 1, cursor })
    seen.push(...result.messages)
    if (!result.hasMore || !result.nextCursor) break
    cursor = result.nextCursor
  }

  assert.deepEqual(seen.map((message) => message.message), ['row5', 'row4', 'row3', 'row2', 'row1', 'row0'])
})

test('read cost tracks the page, not the amount of history retained', () => {
  const small = fixtureDir()
  writeFixture(small, buildHistory(makeRandom(7), 2, 20))

  const large = fixtureDir()
  writeFixture(large, buildHistory(makeRandom(7), 40, 20))

  const smallRead = readPersistedChannelMessages(small, { workspaceId: WS, limit: 10 })
  const largeRead = readPersistedChannelMessages(large, { workspaceId: WS, limit: 10 })

  assert.equal(smallRead.messages.length, 10)
  assert.equal(largeRead.messages.length, 10)

  // Twenty times the history must not mean twenty times the work for the same page. Before this
  // change both numbers scaled with the directory: 40 files and every line in them.
  assert.ok(
    largeRead.diagnostics!.filesScanned <= smallRead.diagnostics!.filesScanned + 1,
    `a larger archive must not widen the scan: ${largeRead.diagnostics!.filesScanned} vs ${smallRead.diagnostics!.filesScanned}`
  )
  assert.ok(
    largeRead.diagnostics!.linesParsed < 200,
    `a page of 10 must not parse the whole window, parsed ${largeRead.diagnostics!.linesParsed}`
  )
  assert.ok(
    largeRead.diagnostics!.filesSkipped > 30,
    'the bulk of the window must be skipped unread'
  )
})

test('repeated reads stay flat: a soak does not make each refresh more expensive than the last', () => {
  const dir = fixtureDir()
  writeFixture(dir, buildHistory(makeRandom(11), 30, 40))

  const samples: number[] = []
  for (let refresh = 0; refresh < 200; refresh += 1) {
    const page = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 50 })
    samples.push(page.diagnostics!.linesParsed)
  }

  const first = samples[0]
  const last = samples.at(-1)!
  assert.equal(first, last, 'the cost of the same read must not drift across a soak')
  assert.ok(
    Math.max(...samples) === Math.min(...samples),
    'every refresh must do identical work; drift here is the leak signature'
  )
  // The reported OOM was a walk to the heap ceiling over ~44 minutes of exactly this loop.
  assert.ok(last < 400, `a 50-row page must stay bounded regardless of history, parsed ${last}`)
})

test('a deep cursor skips the newer window instead of re-parsing it every page', () => {
  const dir = fixtureDir()
  writeFixture(dir, buildHistory(makeRandom(5), 30, 10))

  const deep = readPersistedChannelMessages(dir, {
    workspaceId: WS,
    limit: 5,
    before: '2026-01-04T00:00:00.000Z'
  })

  assert.ok(deep.messages.length > 0, 'setup: the deep page must return rows')
  assert.ok(
    deep.diagnostics!.filesSkipped >= 27,
    `files newer than the bound must not be read at all, skipped ${deep.diagnostics!.filesSkipped}`
  )
})

test('an empty directory and a quiet topic are handled without scanning cost claims', () => {
  const empty = fixtureDir()
  const emptyRead = readPersistedChannelMessages(empty, { workspaceId: WS, limit: 10 })
  assert.deepEqual(emptyRead.messages, [])
  assert.equal(emptyRead.hasMore, false)
  assert.equal(emptyRead.diagnostics!.filesScanned, 0)

  const dir = fixtureDir()
  writeFixture(dir, buildHistory(makeRandom(3), 4, 5))
  const quiet = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 10, topic: 'workspace/other/lead' })
  assert.deepEqual(quiet.messages, [], 'a topic with no matches returns nothing')
  assert.equal(quiet.hasMore, false)
  // Proving a negative costs the window; retention is what bounds this case, not the early exit.
  assert.equal(quiet.diagnostics!.filesScanned, 4)
})

// AC4: the OOM gave no usable warning before it happened. The process grew for ~44 minutes and
// exited 134, and the surviving symptom was empty proxy responses, which names nothing about memory.
test('a read that has to touch a large window raises a pre-OOM signal naming the remedy', () => {
  const quiet = evaluateChannelReadPressure({
    filesScanned: 2,
    filesSkipped: 40,
    linesParsed: 51,
    bytesRead: 4096
  })
  assert.equal(quiet.level, 'ok', 'an ordinary bounded read must not cry wolf')
  assert.equal(quiet.reason, undefined)

  const pressured = evaluateChannelReadPressure({
    filesScanned: 156,
    filesSkipped: 0,
    linesParsed: 900_000,
    bytesRead: 82 * 1024 * 1024
  })
  assert.equal(pressured.level, 'warn', 'the shape that caused the OOM must be reported while the process is alive')
  assert.match(
    pressured.reason ?? '',
    /channel-history-retention-days|archive/,
    'the signal must name what an operator can actually change'
  )
  assert.equal(pressured.bytesRead, 82 * 1024 * 1024, 'the signal carries the evidence for a post-mortem')
  assert.equal(pressured.filesScanned, 156)
})

test('the pressure threshold is honoured, so an operator can tune when the warning fires', () => {
  const diagnostics = { filesScanned: 3, filesSkipped: 0, linesParsed: 10, bytesRead: 1_000 }
  assert.equal(evaluateChannelReadPressure(diagnostics, 500).level, 'warn')
  assert.equal(evaluateChannelReadPressure(diagnostics, 5_000).level, 'ok')
  assert.equal(evaluateChannelReadPressure(undefined).level, 'ok', 'a missing diagnostic is not a warning')
})

// Review finding 2ebfe54d, second part: one busy day can hold far more matches than a page, and the
// reader used to materialise and sort all of them. Selection is now bounded to the page, so the
// correct rows still come back without the day being held in memory.
test('a page from a very large single day returns the newest rows without materialising the day', () => {
  const dir = fixtureDir()
  const date = '2026-03-01'
  const messages: ChannelMessage[] = []
  for (let index = 0; index < 10_000; index += 1) {
    messages.push({
      type: 'message',
      topic: `workspace/${WS}/lead`,
      sender: 'agent',
      message: `row ${index}`,
      // Ascending through the day so the newest rows are the last ones appended.
      timestamp: `${date}T${String(Math.floor(index / 500)).padStart(2, '0')}:00:00.000Z`
    })
  }
  writeFixture(dir, new Map([[date, messages]]))

  const page = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 10 })
  const expected = referenceRead(new Map([[date, messages]]), { workspaceId: WS, limit: 10 })

  assert.deepEqual(page.messages, expected.messages, 'the bounded selection must still return the true newest page')
  assert.equal(page.messages.length, 10)
  assert.equal(page.hasMore, true)
  // Parsing every line of the one file it must search is inherent without an index; what must not
  // happen is holding those 10,000 rows. That bound is structural: the selection buffer is capped at
  // the page size, which is why this returns in bounded memory rather than sorting the day.
  assert.equal(page.diagnostics!.filesScanned, 1)
  assert.equal(page.diagnostics!.linesParsed, 10_000)
})

// Capping how many message OBJECTS a read retains left a second, independent boundary in place:
// both readers still `readFileSync`'d a whole daily file into one string before the first row could
// be dropped, so the real memory floor was the largest file rather than the page size (review
// finding 2ebfe54d, reopened). These pin the line reader that replaced that.

test('a daily file is read line by line, across chunk boundaries and without a trailing newline', () => {
  const dir = fixtureDir()
  const path = join(dir, 'lines.jsonl')
  // Multi-byte characters placed so a character straddles the chunk boundary: splitting on bytes and
  // decoding per chunk instead of per line would corrupt exactly this case.
  const filler = 'š'.repeat(CHANNEL_LINE_CHUNK_BYTES)
  writeFileSync(path, `first\n${filler}\nlast-without-newline`, 'utf-8')

  const lines: string[] = []
  const bytesRead = forEachChannelHistoryLine(path, (line) => lines.push(line))

  assert.deepEqual(lines, ['first', filler, 'last-without-newline'])
  assert.equal(bytesRead, Buffer.byteLength(`first\n${filler}\nlast-without-newline`), 'bytes, not characters')
})

test('an empty file yields nothing rather than one empty line', () => {
  const dir = fixtureDir()
  const path = join(dir, 'empty.jsonl')
  writeFileSync(path, '', 'utf-8')
  const lines: string[] = []
  assert.equal(forEachChannelHistoryLine(path, (line) => lines.push(line)), 0)
  assert.deepEqual(lines, [])
})

test('a daily file far larger than the heap budget is read without being materialised', () => {
  const dir = fixtureDir()
  const date = '2026-04-01'
  const path = join(dir, `${date}.jsonl`)
  // ~64 MiB in one day. Held as a single string (and, on the old MCP path, additionally split into
  // an array of every line) this is the allocation that set the true floor.
  const payload = 'y'.repeat(600)
  const rows = 110_000
  const batch: string[] = []
  for (let index = 0; index < rows; index += 1) {
    batch.push(JSON.stringify({
      type: 'message',
      topic: `workspace/${WS}/lead`,
      sender: 'agent',
      message: `${payload} #${index}`,
      timestamp: `${date}T${String(Math.floor(index / 5_000)).padStart(2, '0')}:00:00.000Z`
    }))
    if (batch.length === 5_000) {
      appendFileSync(path, `${batch.join('\n')}\n`, 'utf-8')
      batch.length = 0
    }
  }
  if (batch.length > 0) appendFileSync(path, `${batch.join('\n')}\n`, 'utf-8')

  const before = process.memoryUsage().heapUsed
  const page = readPersistedChannelMessages(dir, { workspaceId: WS, limit: 10 })
  const growth = process.memoryUsage().heapUsed - before

  assert.equal(page.messages.length, 10)
  assert.equal(page.messages[0].message, `${payload} #${rows - 1}`, 'still the true newest row')
  assert.ok(page.diagnostics!.bytesRead > 64 * 1024 * 1024, 'the read really did cover a file this size')
  // Without an explicit gc this is a ceiling, not a measurement: the point is that it is nowhere
  // near the file, which materialising it whole could not achieve.
  assert.ok(
    growth < 16 * 1024 * 1024,
    `reading a ${page.diagnostics!.bytesRead} byte day grew the heap by ${growth} bytes`
  )
})
