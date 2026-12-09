// Bounded, resumable reading of an append-only JSONL transcript.
//
// The capture command used to read the whole transcript into one string. That worked on a fresh
// pane and failed on the session the feature exists for: the workspace lead's own Codex rollout had
// grown to 3 GB, and `readFileSync(path, 'utf8')` threw
// `Cannot create a string longer than 0x1fffffe8 characters` before any extraction ran
// (finding 0a47fab5). It also made every post-response capture cost the whole file again, on a hook
// that runs after each turn and blocks the response path while it waits.
//
// So a capture reads only the bytes appended since the last successful one, in a bounded window,
// and remembers where it stopped.

import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

/** 8 MiB is roughly a day of a busy pane, and a bounded cost for a hook on the response path. */
export const DEFAULT_CAPTURE_WINDOW_BYTES = 8 * 1024 * 1024

/**
 * Hard ceiling on a single record. A JSONL line this large is not a conversation turn - it is a
 * tool payload or a corrupted stream - and holding it in memory to find its end would trade the
 * whole-file allocation this module exists to remove for a per-record one.
 */
export const DEFAULT_MAX_RECORD_BYTES = 16 * 1024 * 1024

export interface TranscriptCheckpoint {
  /**
   * Device and inode. A path is not an identity: rollouts and transcripts are rotated, and a new
   * file at a known path must restart at zero rather than inherit the old file's offset.
   */
  source: string
  /** End of the last *complete* line handed to the reader. */
  byteOffset: number
  updatedAt: string
  /** True when the last processed user prompt was an automatic generic lead wake awaiting a reply. */
  pendingGenericWake?: boolean
  /** Native session ID that emitted the pending generic lead wake; required to correlate across resume. */
  pendingGenericWakeSessionId?: string
}

export interface ReadAppendedLinesInput {
  path: string
  checkpoint?: TranscriptCheckpoint
  /** Maximum bytes to consume in one pass. The remainder is left for the next call. */
  windowBytes?: number
  /** Largest single record to hold in memory; a larger one is skipped rather than buffered. */
  maxRecordBytes?: number
  /**
   * Read only the last `windowBytes` and do not resume from `checkpoint`. Used by `--stats-only` to
   * sample a multi-gigabyte rollout, where the answer wanted is the shape of the entries, not all
   * of them.
   */
  tailOnly?: boolean
  onLine(line: string, position: number): void
  /** Called before streaming lines when a checkpoint cannot be resumed (new, rotated, truncated, or tailOnly). */
  onRestart?(): void
  /** Called once, at the record's starting byte, when a record crosses the size ceiling. */
  onSkippedOversizedRecord?(position: number): void
}

export interface ReadAppendedLinesResult {
  checkpoint: TranscriptCheckpoint
  bytesRead: number
  /** True when the window ended before the file did, so another pass has more to consume. */
  hasMore: boolean
  /** True when the previous checkpoint did not apply: a first sight, a rotation, or a truncation. */
  restarted: boolean
  /** Records discarded for exceeding maxRecordBytes. The stream still advanced past them. */
  skippedOversizedRecords: number
  /** A first-sight/tail window omitted an unknown prefix, so retained history is not a true start. */
  windowSkippedPrefix: boolean
}

const CHUNK_BYTES = 1024 * 1024
const NEWLINE = 0x0a

/**
 * Streams the lines appended since `checkpoint` and returns where to resume.
 *
 * The returned offset stops at the end of the last complete line, never at end of file. A live
 * transcript's final line is routinely half-written, and resuming past it would drop the entry once
 * it is finished. Because of that the partial tail never needs to be carried in the checkpoint: it
 * is simply read again next time.
 */
export function readAppendedLines(input: ReadAppendedLinesInput): ReadAppendedLinesResult {
  const windowBytes = input.windowBytes && input.windowBytes > 0 ? input.windowBytes : DEFAULT_CAPTURE_WINDOW_BYTES
  const maxRecordBytes = input.maxRecordBytes && input.maxRecordBytes > 0 ? input.maxRecordBytes : DEFAULT_MAX_RECORD_BYTES
  const fd = openSync(input.path, 'r')
  try {
    const stat = fstatSync(fd)
    const source = `${stat.dev}:${stat.ino}`
    const resumable = !input.tailOnly
      && input.checkpoint?.source === source
      // A file shorter than the checkpoint was truncated or replaced in place; its old offset now
      // points into unrelated bytes, so the only safe reading is to start over.
      && input.checkpoint.byteOffset <= stat.size
    if (!resumable) input.onRestart?.()
    let start = resumable ? input.checkpoint!.byteOffset : 0

    // A first sight of an already-huge transcript, or an explicit sample. Backfilling gigabytes of
    // history would be discarded by retention anyway - it keeps 14 days and 500 messages per agent -
    // so the window is spent on what is recent instead.
    let skipPartialFirstLine = false
    if (stat.size - start > windowBytes && (!resumable || input.tailOnly)) {
      start = stat.size - windowBytes
      skipPartialFirstLine = start > 0
    }

    const limit = Math.min(stat.size, start + windowBytes)
    let cursor = start
    let pendingStart = start
    let lastCompleteOffset = start
    let pending = Buffer.alloc(0)
    let overflowing = false
    let skippedOversizedRecords = 0
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES)

    // The window bounds where a record may START, not where one may end. A pass that stopped at the
    // window mid-record could only checkpoint back to the previous newline, so the next pass re-read
    // the same prefix and stopped in the same place - one oversized record blocked itself and every
    // later turn, permanently (finding c3f087f8). Reading on until the record in progress terminates
    // is what guarantees forward progress.
    while (cursor < stat.size && lastCompleteOffset < limit) {
      const bytes = readSync(fd, buffer, 0, Math.min(CHUNK_BYTES, stat.size - cursor), cursor)
      if (bytes <= 0) break
      if (pending.length === 0) pendingStart = cursor
      cursor += bytes
      pending = pending.length === 0
        ? Buffer.from(buffer.subarray(0, bytes))
        : Buffer.concat([pending, buffer.subarray(0, bytes)])

      let consumed = 0
      for (;;) {
        // The window is spent once a record has ENDED at or past it. Checking here rather than at
        // the read means a chunk that overshoots the window does not emit the turns beyond it -
        // they are simply left for the next pass, which resumes from this same offset.
        if (lastCompleteOffset >= limit) break
        const newline = pending.indexOf(NEWLINE, consumed)
        if (newline === -1) break
        const lineStart = pendingStart + consumed
        const lineBytes = pending.subarray(consumed, newline)
        consumed = newline + 1
        lastCompleteOffset = pendingStart + consumed
        if (overflowing) {
          // The tail of a record already discarded for its size; its newline is what we were after.
          overflowing = false
          skipPartialFirstLine = false
          continue
        }
        // A complete but oversized record can fit within one read chunk. Check it here as well as
        // the incomplete-tail path below, otherwise it is briefly accumulated and accidentally
        // handed to the parser just because its newline happened to arrive in the same chunk.
        if (lineBytes.length > maxRecordBytes) {
          if (skipPartialFirstLine) {
            skipPartialFirstLine = false
            continue
          }
          skippedOversizedRecords += 1
          input.onSkippedOversizedRecord?.(lineStart)
          continue
        }
        if (skipPartialFirstLine) {
          // The window opened mid-line; that fragment is not a record.
          skipPartialFirstLine = false
          continue
        }
        input.onLine(lineBytes.toString('utf8'), lineStart)
      }
      if (consumed > 0) {
        pending = Buffer.from(pending.subarray(consumed))
        pendingStart += consumed
      }

      if (!overflowing && pending.length > maxRecordBytes) {
        overflowing = true
        skippedOversizedRecords += 1
        if (skipPartialFirstLine) skipPartialFirstLine = false
        else input.onSkippedOversizedRecord?.(pendingStart)
      }
      if (overflowing && pending.length > 0) {
        // Scan on for the terminating newline without accumulating the record itself.
        pendingStart += pending.length
        pending = Buffer.alloc(0)
      }
    }

    return {
      checkpoint: { source, byteOffset: lastCompleteOffset, updatedAt: new Date().toISOString() },
      bytesRead: lastCompleteOffset - start,
      hasMore: lastCompleteOffset < stat.size,
      restarted: !resumable,
      skippedOversizedRecords,
      windowSkippedPrefix: !resumable && start > 0
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Where one (workspace, agent, transcript) capture keeps its offset. Hashed because a transcript
 * path is long, absolute and not a safe file name.
 */
export function checkpointPath(dataDir: string, key: { workspaceId: string; agentId: string; transcriptPath: string }): string {
  const digest = createHash('sha256')
    .update(`${key.workspaceId}\n${key.agentId}\n${key.transcriptPath}`)
    .digest('hex')
    .slice(0, 32)
  return join(dataDir, 'conversation-capture', `${digest}.json`)
}

export function readCheckpoint(path: string): TranscriptCheckpoint | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed?.source !== 'string' || typeof parsed?.byteOffset !== 'number') return undefined
    if (!Number.isFinite(parsed.byteOffset) || parsed.byteOffset < 0) return undefined
    const wakeSessionId = typeof parsed.pendingGenericWakeSessionId === 'string' && parsed.pendingGenericWakeSessionId.trim()
      ? parsed.pendingGenericWakeSessionId
      : undefined
    return {
      source: parsed.source,
      byteOffset: parsed.byteOffset,
      updatedAt: String(parsed.updatedAt ?? ''),
      ...(parsed.pendingGenericWake === true && wakeSessionId
        ? { pendingGenericWake: true, pendingGenericWakeSessionId: wakeSessionId }
        : {})
    }
  } catch {
    // A missing or corrupt checkpoint means "start over", which is safe: the store deduplicates on
    // source id, so re-reading entries already stored inserts nothing.
    return undefined
  }
}

/**
 * Persists the checkpoint atomically. Only ever called after the messages it covers are stored, so
 * a crash between the two costs a re-read, not a lost turn.
 */
export function writeCheckpoint(path: string, checkpoint: TranscriptCheckpoint): void {
  try {
    mkdirSync(join(path, '..'), { recursive: true })
    const temporary = `${path}.tmp`
    writeFileSync(temporary, JSON.stringify(checkpoint), { mode: 0o600 })
    renameSync(temporary, path)
  } catch {
    // Best effort: losing a checkpoint replays bytes, and dedupe absorbs it.
  }
}
