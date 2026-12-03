import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, openSync, closeSync, ftruncateSync, readFileSync, renameSync, writeFileSync, writeSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_CAPTURE_WINDOW_BYTES,
  checkpointPath,
  readAppendedLines,
  readCheckpoint,
  writeCheckpoint,
  type TranscriptCheckpoint
} from '../src/core/conversation-tail.js'
import { createCodexRolloutReader, type ConversationMessage } from '../src/core/conversation-log.js'

// These cover the failure that made the feature useless on the session it exists for: the workspace
// lead's own Codex rollout was 3 GB, and reading it whole threw before extraction ever ran
// (finding 0a47fab5).

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'codorq-tail-'))
}

const collect = (path: string, checkpoint?: TranscriptCheckpoint, windowBytes?: number) => {
  const lines: string[] = []
  const positions: number[] = []
  const result = readAppendedLines({
    path,
    checkpoint,
    windowBytes,
    onLine: (line, position) => {
      lines.push(line)
      positions.push(position)
    }
  })
  return { lines, positions, result }
}

test('a transcript larger than the maximum JavaScript string is read without allocating it', () => {
  const dir = scratch()
  const path = join(dir, 'huge.jsonl')
  try {
    // 0x1fffffe8 characters is where readFileSync(path, "utf8") threw. A sparse file reproduces a
    // file past that ceiling without writing (or holding) the bytes: the hole reads back as NUL,
    // and only the real records at the end need to survive extraction.
    const beyondStringLimit = 0x1fffffe8 + 4096
    const fd = openSync(path, 'w')
    try {
      ftruncateSync(fd, beyondStringLimit)
      // The newline matters: a window opening inside the hole lands mid-line, and a fragment is
      // never a record. A real rollout is newline-delimited, so the record must be preceded by one.
      const record = `\n${JSON.stringify({
        type: 'response_item',
        timestamp: '2026-09-04T09:00:00.000Z',
        payload: { type: 'message', id: 'item-tail', role: 'user', content: [{ type: 'input_text', text: 'past the ceiling' }] }
      })}\n`
      writeSync(fd, record, beyondStringLimit)
    } finally {
      closeSync(fd)
    }
    assert.ok(statSync(path).size > 0x1fffffe8, 'fixture must exceed the string ceiling')

    // Pins the reported defect rather than trusting the new path: this is exactly what the capture
    // command used to do, and on the lead's rollout it is where it died.
    assert.throws(() => readFileSync(path, 'utf8'), /string longer than/i)

    const reader = createCodexRolloutReader()
    const messages: ConversationMessage[] = []
    const result = readAppendedLines({
      path,
      windowBytes: 64 * 1024,
      onLine: (line, position) => {
        const message = reader.push(line, position)
        if (message) messages.push(message)
      }
    })

    assert.equal(messages.length, 1)
    assert.equal(messages[0].content, 'past the ceiling')
    assert.ok(result.bytesRead <= 64 * 1024, 'only the tail window is consumed, not the 512 MB file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a second pass reads only what was appended since the first', () => {
  const dir = scratch()
  const path = join(dir, 'growing.jsonl')
  try {
    writeFileSync(path, 'a\nb\n')
    const first = collect(path)
    assert.deepEqual(first.lines, ['a', 'b'])

    appendFileSync(path, 'c\n')
    const second = collect(path, first.result.checkpoint)
    assert.deepEqual(second.lines, ['c'], 'entries already seen are not replayed')

    const third = collect(path, second.result.checkpoint)
    assert.deepEqual(third.lines, [], 'an unchanged transcript yields nothing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a half-written final line is left for the next pass and then read whole', () => {
  const dir = scratch()
  const path = join(dir, 'partial.jsonl')
  try {
    writeFileSync(path, 'complete\nhalf-writ')
    const first = collect(path)
    assert.deepEqual(first.lines, ['complete'])
    assert.equal(first.result.checkpoint.byteOffset, 'complete\n'.length, 'the offset stops at the last complete line')

    appendFileSync(path, 'ten\n')
    const second = collect(path, first.result.checkpoint)
    assert.deepEqual(second.lines, ['half-written'], 'the finished line arrives exactly once')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a rotated transcript restarts instead of inheriting the old offset', () => {
  const dir = scratch()
  const path = join(dir, 'rotated.jsonl')
  try {
    writeFileSync(path, 'old-one\nold-two\n')
    const first = collect(path)
    assert.equal(first.lines.length, 2)

    // Keep the old inode allocated while creating the replacement. Linux may immediately reuse an
    // inode after unlink, which made this rotation fixture nondeterministic on fresh CI runners.
    renameSync(path, join(dir, 'old.jsonl'))
    writeFileSync(path, 'fresh-one\nfresh-two\nfresh-three\n')
    const second = collect(path, first.result.checkpoint)

    assert.equal(second.result.restarted, true)
    assert.deepEqual(second.lines, ['fresh-one', 'fresh-two', 'fresh-three'], 'no line of the new file is skipped')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a truncated transcript restarts rather than reading from a stale offset', () => {
  const dir = scratch()
  const path = join(dir, 'truncated.jsonl')
  try {
    writeFileSync(path, 'one\ntwo\nthree\n')
    const first = collect(path)
    assert.equal(first.lines.length, 3)

    // Truncated in place: same inode, so only the shrunk size gives it away.
    writeFileSync(path, 'restarted\n')
    const second = collect(path, first.result.checkpoint)

    assert.equal(second.result.restarted, true)
    assert.deepEqual(second.lines, ['restarted'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a backlog that arrived while capture was away is consumed across passes without loss', () => {
  const dir = scratch()
  const path = join(dir, 'backlog.jsonl')
  try {
    // A known transcript, so the backlog is resumed from a checkpoint rather than treated as a
    // first sight - the case of a pane that was quiet while its agent kept writing.
    writeFileSync(path, 'seed\n')
    const seed = collect(path)
    assert.deepEqual(seed.lines, ['seed'])

    const lines = Array.from({ length: 400 }, (_, i) => `line-${i}`)
    appendFileSync(path, `${lines.join('\n')}\n`)

    const window = Math.ceil(statSync(path).size / 3)
    const seen: string[] = []
    let checkpoint = seed.result.checkpoint
    let passes = 0
    for (;;) {
      const pass = collect(path, checkpoint, window)
      seen.push(...pass.lines)
      checkpoint = pass.result.checkpoint
      passes += 1
      assert.equal(pass.result.restarted, false, 'a resumed backlog must not restart')
      if (!pass.result.hasMore) break
      assert.ok(passes < 10, 'the read must make progress on every pass')
    }

    assert.ok(passes > 1, 'the backlog really did span more than one window')
    assert.deepEqual(seen, lines, 'every appended line arrives exactly once')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the first sight of an oversized transcript starts at a line boundary in the tail', () => {
  const dir = scratch()
  const path = join(dir, 'first-sight.jsonl')
  try {
    const lines = Array.from({ length: 200 }, (_, i) => `entry-${i}`)
    writeFileSync(path, `${lines.join('\n')}\n`)
    const window = 64

    const pass = collect(path, undefined, window)

    assert.ok(pass.lines.length > 0)
    assert.ok(pass.lines.length < lines.length, 'the backlog is not fully replayed')
    // Backfilling gigabytes retention would purge anyway is the thing being avoided; what must not
    // happen is a fragment being treated as a record.
    for (const line of pass.lines) assert.match(line, /^entry-\d+$/)
    assert.equal(pass.lines[pass.lines.length - 1], 'entry-199', 'the newest entry is captured')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('positions are byte offsets, so a resumed read gives an id-less entry the same fallback id', () => {
  const dir = scratch()
  const path = join(dir, 'positions.jsonl')
  try {
    writeFileSync(path, 'alpha\nbeta\ngamma\n')
    const whole = collect(path)
    assert.deepEqual(whole.positions, [0, 6, 11])

    const resumed = collect(path, { source: whole.result.checkpoint.source, byteOffset: 6, updatedAt: '' })
    assert.deepEqual(resumed.lines, ['beta', 'gamma'])
    assert.deepEqual(resumed.positions, [6, 11], 'the same line keeps the same position across passes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a checkpoint survives a round trip and a corrupt one reads as absent', () => {
  const dir = scratch()
  try {
    const path = checkpointPath(dir, { workspaceId: 'ws', agentId: 'agent-1', transcriptPath: '/tmp/a.jsonl' })
    assert.equal(readCheckpoint(path), undefined, 'a missing checkpoint is simply a first sight')

    writeCheckpoint(path, { source: '1:2', byteOffset: 42, updatedAt: '2026-09-04T09:00:00.000Z' })
    assert.deepEqual(readCheckpoint(path)?.byteOffset, 42)

    writeFileSync(path, '{ not json')
    assert.equal(readCheckpoint(path), undefined, 'a corrupt checkpoint restarts instead of throwing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('two transcripts of the same agent keep separate checkpoints', () => {
  const one = checkpointPath('/data', { workspaceId: 'ws', agentId: 'agent-1', transcriptPath: '/a.jsonl' })
  const two = checkpointPath('/data', { workspaceId: 'ws', agentId: 'agent-1', transcriptPath: '/b.jsonl' })
  const other = checkpointPath('/data', { workspaceId: 'ws', agentId: 'agent-2', transcriptPath: '/a.jsonl' })
  assert.notEqual(one, two)
  assert.notEqual(one, other)
  assert.ok(DEFAULT_CAPTURE_WINDOW_BYTES > 0)
})

test('a record larger than the window still makes progress instead of stalling forever', () => {
  const dir = scratch()
  const path = join(dir, 'oversized.jsonl')
  try {
    // Finding c3f087f8: the window ended mid-record, the checkpoint could only advance to a
    // complete newline, and the next pass re-read the same prefix from the same offset. One large
    // tool-result record therefore blocked itself and every later turn from ever being captured.
    writeFileSync(path, 'ok\n')
    const seed = collect(path, undefined, 8)
    assert.deepEqual(seed.lines, ['ok'])
    assert.equal(seed.result.checkpoint.byteOffset, 3)

    appendFileSync(path, `${'x'.repeat(64)}\nafter\n`)

    const seen: string[] = []
    let checkpoint = seed.result.checkpoint
    let passes = 0
    for (;;) {
      const pass = collect(path, checkpoint, 8)
      seen.push(...pass.lines)
      assert.ok(
        pass.result.checkpoint.byteOffset > checkpoint.byteOffset || !pass.result.hasMore,
        'every pass must advance the checkpoint or be finished'
      )
      checkpoint = pass.result.checkpoint
      passes += 1
      if (!pass.result.hasMore) break
      assert.ok(passes < 20, 'the read must not loop on the same offset')
    }

    assert.ok(seen.includes('after'), 'a turn after an oversized record must still be captured')
    assert.equal(seen.filter((line) => line === 'after').length, 1, 'and exactly once')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a record beyond the hard record ceiling is skipped, not buffered without bound', () => {
  const dir = scratch()
  const path = join(dir, 'huge-record.jsonl')
  try {
    writeFileSync(path, `${'y'.repeat(4096)}\nsmall\n`)

    const lines: string[] = []
    const skippedPositions: number[] = []
    const result = readAppendedLines({
      path,
      windowBytes: 8192,
      maxRecordBytes: 128,
      onLine: (line) => lines.push(line),
      onSkippedOversizedRecord: (position) => skippedPositions.push(position)
    })

    assert.ok(!lines.some((line) => line.startsWith('y')), 'the oversized record is not accumulated')
    assert.ok(result.checkpoint.byteOffset > 4096, 'the checkpoint moves past it so the stream continues')
    assert.deepEqual(skippedPositions, [0], 'the durable marker anchor is the record start, not a later chunk')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
