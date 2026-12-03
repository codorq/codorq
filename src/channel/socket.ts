import { validateChannelSocketAddress } from './socket-address.js'
import { createServer, connect, type Socket } from 'node:net'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  readFileSync,
  readSync,
  readdirSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import {
  PRIVATE_DIRECTORY_MODE,
  ensurePrivateDirectory,
  ensurePrivateFile,
  PRIVATE_FILE_MODE
} from '../runtime/file-permissions.js'

export const DEFAULT_CHANNEL_SOCKET_PATH = '/tmp/codorq.sock'
export const ACTIVE_CHANNEL_SOCKET_STATE_FILE = 'active-channel-socket.json'

export type ChannelSocketSelectionSource = 'explicit' | 'env' | 'runtime-state' | 'default' | 'derived'

export interface ChannelSocketSelection {
  socketPath: string
  source: ChannelSocketSelectionSource
  statePath?: string
  updatedAt?: string
  pid?: number
}

export class ChannelSocketUnavailableError extends Error {
  code = 'CODORQ_CHANNEL_SOCKET_UNAVAILABLE'
  socketPath: string
  source: ChannelSocketSelectionSource
  statePath?: string

  constructor(selection: ChannelSocketSelection, cause: unknown) {
    const original = cause instanceof Error ? cause.message : String(cause)
    super(`${formatChannelSocketRecovery(selection)} Original error: ${original}`)
    this.name = 'ChannelSocketUnavailableError'
    this.socketPath = selection.socketPath
    this.source = selection.source
    this.statePath = selection.statePath
    this.cause = cause
  }
}

export interface ChannelMessage {
  type: 'message'
  topic: string
  sender?: string
  message: string
  timestamp: string
  metadata?: Record<string, unknown>
  messageId?: string
}

export interface ChannelPostAck {
  type: 'post_ack'
  ok: boolean
  topic: string
  messageId: string
  timestamp: string
  error?: string
}

export interface ChannelPostInput {
  topic: string
  sender?: string
  message: string
  messageId?: string
  metadata?: Record<string, unknown>
}

export interface ChannelReadOptions {
  workspaceId: string
  topic?: string
  limit?: number
  before?: string
  cursor?: string
}

export interface ChannelReadPage {
  messages: ChannelMessage[]
  hasMore: boolean
  nextCursor?: string
  /** What the read had to touch; see ChannelReadDiagnostics. */
  diagnostics?: ChannelReadDiagnostics
}

interface ChannelReadCursor {
  timestamp: string
  skip: number
}

export interface ChannelServerOptions {
  socketPath: string
  historySize?: number
  /**
   * Days of daily history files kept in the live read path; older files are moved to `archive/`.
   * Omitted uses DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS; a non-positive value disables retention
   * and restores the previous unbounded behaviour.
   */
  historyRetentionDays?: number
  presenceTtlMs?: number
  persistenceDir?: string
  activeStatePath?: string
  onPost?: (message: ChannelMessage) => void | Promise<void>
  /** Clock behind presence leases; tests inject a controlled one so lease timing is exact. */
  now?: () => number
}

export function channelSocketStatePath(dataDir: string): string {
  return join(dataDir, ACTIVE_CHANNEL_SOCKET_STATE_FILE)
}

/** Subdirectory holding channel history that has aged out of the live read window. */
export const CHANNEL_HISTORY_ARCHIVE_DIR = 'archive'

/** Days of daily history files kept in the live read path when no value is configured. */
export const DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS = 14

const DAILY_HISTORY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

export interface ChannelHistoryArchiveResult {
  archived: string[]
  retained: string[]
  archiveDir: string
}

/**
 * Moves daily history files older than the retention window into an `archive/` subdirectory.
 *
 * Both readers in this module select history by `readdirSync` plus a `.jsonl` suffix test, which is
 * not recursive, so relocating a file into a subdirectory removes it from the live read path with no
 * reader change.
 *
 * This bounds the two costs `readPersistedChannelMessages` cannot bound on its own. That reader now
 * stops as soon as a page is satisfied, so an ordinary read is O(page); but a query that matches
 * little or nothing — a quiet topic, or a cursor deep in the past — still has to walk the window to
 * prove it, and `loadPersistedHistory` still reads every live file once at startup. Retention is
 * what keeps both proportional to a window instead of to all history ever recorded (task d1374f16).
 *
 * Deliberately reversible and non-destructive: nothing is deleted, an operator restores a window by
 * moving files back, and a file whose name is not exactly `YYYY-MM-DD.jsonl` is left untouched
 * rather than guessed at. Idempotent, so it is safe to run on every startup.
 */
export function archiveExpiredChannelHistory(
  persistenceDir: string,
  retentionDays: number = DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS,
  now: () => number = Date.now
): ChannelHistoryArchiveResult {
  const archiveDir = join(persistenceDir, CHANNEL_HISTORY_ARCHIVE_DIR)
  const result: ChannelHistoryArchiveResult = { archived: [], retained: [], archiveDir }
  // A non-positive window would archive everything including today, which is indistinguishable
  // from losing the live channel; treat it as "retention disabled" instead.
  if (!existsSync(persistenceDir) || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    return result
  }

  const cutoffMs = now() - retentionDays * 24 * 60 * 60 * 1000
  const cutoffDate = new Date(cutoffMs).toISOString().slice(0, 10)

  for (const file of readdirSync(persistenceDir).sort()) {
    const match = DAILY_HISTORY_FILE.exec(file)
    if (!match) continue
    if (match[1] >= cutoffDate) {
      result.retained.push(file)
      continue
    }
    try {
      ensurePrivateDirectory(archiveDir)
      renameSync(join(persistenceDir, file), join(archiveDir, file))
      result.archived.push(file)
    } catch {
      // A file that cannot be moved stays live and readable: a failed archive must degrade into
      // the previous behaviour, never into missing history.
      result.retained.push(file)
    }
  }

  return result
}

/**
 * What one read actually had to touch. Surfaced so a soak can assert that read cost tracks the page
 * rather than total retained history, and so the server can warn before an install walks itself into
 * the heap ceiling (task d1374f16).
 */
/** Bytes held while scanning one daily file, independent of how large that file is. */
export const CHANNEL_LINE_CHUNK_BYTES = 256 * 1024

const NEWLINE_BYTE = 0x0a

/**
 * Hands every line of a JSONL file to `onLine` without ever holding the file.
 *
 * Both channel-history readers used to `readFileSync` a whole daily file into one string (and the
 * MCP one additionally `split('\n')` it into an array of every line). Capping how many message
 * OBJECTS a read retains left that untouched: a single busy day still had to be materialised whole
 * before the first row could be dropped, so the honest memory boundary was the largest daily file,
 * not the page size (review finding 2ebfe54d). Resident cost here is one chunk plus the longest
 * single line.
 *
 * `onLine` also receives the byte offset just past the line, where the following line starts; a
 * reader that recorded it resumes there by passing it as `startOffset` instead of re-reading the
 * prefix. Only a literal `false` return stops the read early (any other return value is ignored,
 * so existing callers that return whatever their last expression yields are unaffected).
 *
 * Returns the bytes the read actually consumed: the file size from `startOffset`, or less when it
 * stopped early.
 */
export function forEachChannelHistoryLine(filePath: string, onLine: (line: string, next: number) => unknown, startOffset: number = 0): number {
  const fd = openSync(filePath, 'r')
  try {
    const size = fstatSync(fd).size
    const chunk = Buffer.allocUnsafe(CHANNEL_LINE_CHUNK_BYTES)
    let pending = Buffer.alloc(0)
    let pendingStart = startOffset
    let cursor = startOffset
    while (cursor < size) {
      const bytes = readSync(fd, chunk, 0, Math.min(CHANNEL_LINE_CHUNK_BYTES, size - cursor), cursor)
      if (bytes <= 0) break
      cursor += bytes
      // A multi-byte character can straddle a chunk boundary, so lines are split on the bytes and
      // decoded only once complete.
      pending = pending.length === 0
        ? Buffer.from(chunk.subarray(0, bytes))
        : Buffer.concat([pending, chunk.subarray(0, bytes)])
      let consumed = 0
      for (;;) {
        const newline = pending.indexOf(NEWLINE_BYTE, consumed)
        if (newline === -1) break
        const line = pending.subarray(consumed, newline).toString('utf8')
        consumed = newline + 1
        if (onLine(line, pendingStart + consumed) === false) return cursor - startOffset
      }
      if (consumed > 0) {
        pending = Buffer.from(pending.subarray(consumed))
        pendingStart += consumed
      }
    }
    if (pending.length > 0) onLine(pending.toString('utf8'), pendingStart + pending.length)
    return Math.max(0, size - startOffset)
  } finally {
    closeSync(fd)
  }
}

export interface ChannelReadDiagnostics {
  filesScanned: number
  filesSkipped: number
  linesParsed: number
  bytesRead: number
}

/** Bytes one read may touch before the live window is considered a standing risk. */
export const CHANNEL_READ_PRESSURE_WARN_BYTES = 16 * 1024 * 1024

export interface ChannelReadPressure {
  level: 'ok' | 'warn'
  bytesRead: number
  filesScanned: number
  linesParsed: number
  reason?: string
}

/**
 * Turns a read's diagnostics into a signal an operator can act on BEFORE the process dies.
 *
 * The OOM this exists for gave no usable warning: the web process simply grew for about 44 minutes
 * and exited 134, after which the surviving symptom was empty proxy responses rather than anything
 * naming memory. A read that has to touch a large window is the leading indicator, and it is visible
 * on every request rather than only in a post-mortem (task d1374f16).
 */
export function evaluateChannelReadPressure(
  diagnostics: ChannelReadDiagnostics | undefined,
  warnBytes: number = CHANNEL_READ_PRESSURE_WARN_BYTES
): ChannelReadPressure {
  const bytesRead = diagnostics?.bytesRead ?? 0
  const filesScanned = diagnostics?.filesScanned ?? 0
  const linesParsed = diagnostics?.linesParsed ?? 0
  if (bytesRead < warnBytes) {
    return { level: 'ok', bytesRead, filesScanned, linesParsed }
  }
  return {
    level: 'warn',
    bytesRead,
    filesScanned,
    linesParsed,
    reason: `one channel read scanned ${filesScanned} files and ${bytesRead} bytes; reduce --channel-history-retention-days or archive channel-events`
  }
}

/**
 * Reads one page of persisted history without materialising all of it.
 *
 * Ordering is timestamp descending, tie-broken by append order descending, and this walks files
 * newest-first to produce exactly that without a global sort. The equivalence rests on one property
 * of the writer: `persistChannelMessage` files a message under its own timestamp's date, so a daily
 * file contains only that date and every message in an older file sorts strictly after every message
 * in a newer one. Ties can therefore only occur inside a single file, which is sorted on its own.
 * The server also never publishes a timestamp older than the last one it published, nor inside a
 * day that has been archived, so a file is never appended to once a newer day's file exists,
 * never recreated under an archived name, and append order is arrival order.
 *
 * That property is also what makes stopping early sound: once `limit + 1` rows survive filtering,
 * every unread file is strictly older and could only contribute rows further down the page. Files
 * that cannot contain a qualifying row under `before`/`cursor` are skipped without being read at
 * all, so paging does not re-parse the newest days on every request.
 */
export function readPersistedChannelMessages(
  persistenceDir: string,
  options: ChannelReadOptions
): ChannelReadPage {
  const limit = Math.max(1, Math.min(200, options.limit ?? 50))
  const workspacePrefix = `workspace/${options.workspaceId}/`
  const cursor = options.cursor ? decodeChannelReadCursor(options.cursor) : undefined
  const before = options.before ? new Date(options.before).toISOString() : undefined
  const diagnostics: ChannelReadDiagnostics = {
    filesScanned: 0,
    filesSkipped: 0,
    linesParsed: 0,
    bytesRead: 0
  }

  // The newest date that can still hold a qualifying row. `before` is exclusive and `cursor` is
  // inclusive, but both only ever exclude NEWER rows, so comparing date prefixes is enough to drop
  // whole files unread.
  let newestUsefulDate: string | undefined
  if (before) newestUsefulDate = before.slice(0, 10)
  if (cursor) {
    const cursorDate = cursor.timestamp.slice(0, 10)
    newestUsefulDate = newestUsefulDate && newestUsefulDate < cursorDate ? newestUsefulDate : cursorDate
  }

  let skippedAtCursor = 0
  const filtered: Array<{ message: ChannelMessage }> = []

  const qualifies = (message: ChannelMessage): boolean => {
    if (before && message.timestamp >= before) return false
    if (!cursor) return true
    if (message.timestamp > cursor.timestamp) return false
    if (message.timestamp < cursor.timestamp) return true
    if (skippedAtCursor < cursor.skip) {
      skippedAtCursor += 1
      return false
    }
    return true
  }

  if (existsSync(persistenceDir)) {
    const files = readdirSync(persistenceDir)
      .filter((file) => file.endsWith('.jsonl'))
      .sort()
      .reverse()

    for (const file of files) {
      if (filtered.length > limit) {
        diagnostics.filesSkipped += 1
        continue
      }
      const match = DAILY_HISTORY_FILE.exec(file)
      if (match && newestUsefulDate && match[1] > newestUsefulDate) {
        diagnostics.filesSkipped += 1
        continue
      }

      diagnostics.filesScanned += 1

      // Ties are resolved by append order, so the index within this file is the sequence.
      //
      // Only the newest rows this file can contribute are kept. A single busy day can hold far more
      // matches than a page, and materialising plus sorting all of them was the remaining unbounded
      // case after the whole-window scan was fixed (review finding 2ebfe54d). The cap allows for the
      // cursor's skip, which is consumed in final order and so cannot be applied during insertion.
      const groupCap = limit + 1 + (cursor?.skip ?? 0)
      const group: Array<{ message: ChannelMessage; index: number }> = []
      let index = 0
      diagnostics.bytesRead += forEachChannelHistoryLine(join(persistenceDir, file), (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        const message = parseMessage(trimmed)
        diagnostics.linesParsed += 1
        if (!message) return
        if (options.topic ? message.topic !== options.topic : !message.topic.startsWith(workspacePrefix)) {
          index += 1
          return
        }
        const entry = { message, index }
        index += 1
        // Apply timestamp bounds before the per-file cap. Otherwise newer rows that cannot
        // qualify for this page can fill the bounded group and evict older rows that do qualify.
        // Keep the append index advancement above this filter so equal-timestamp tie order remains
        // identical to the persisted file's order.
        if (before && message.timestamp >= before) return
        if (cursor && message.timestamp > cursor.timestamp) return
        // Insert into a buffer held in timestamp-descending, then index-descending order. Lines are
        // read in ascending index order, so an equal timestamp always sorts ahead of what is there.
        let position = group.length
        while (position > 0) {
          const previous = group[position - 1]
          const beatsPrevious = entry.message.timestamp > previous.message.timestamp
            || (entry.message.timestamp === previous.message.timestamp && entry.index > previous.index)
          if (!beatsPrevious) break
          position -= 1
        }
        if (position >= groupCap) return
        group.splice(position, 0, entry)
        if (group.length > groupCap) group.length = groupCap
      })

      for (const row of group) {
        if (!qualifies(row.message)) continue
        filtered.push({ message: row.message })
        // One row beyond the page is all the evidence `hasMore` needs.
        if (filtered.length > limit) break
      }
    }
  }

  const messages = filtered.slice(0, limit).map((row) => row.message)
  const hasMore = filtered.length > messages.length
  const lastTimestamp = messages.at(-1)?.timestamp
  let nextCursor: string | undefined
  if (hasMore && lastTimestamp) {
    const priorSkip = cursor?.timestamp === lastTimestamp ? cursor.skip : 0
    const pageCountAtTimestamp = messages.filter((message) => message.timestamp === lastTimestamp).length
    nextCursor = encodeChannelReadCursor({
      timestamp: lastTimestamp,
      skip: priorSkip + pageCountAtTimestamp
    })
  }

  return { messages, hasMore, nextCursor, diagnostics }
}

function encodeChannelReadCursor(cursor: ChannelReadCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf-8').toString('base64url')
}

function decodeChannelReadCursor(value: string): ChannelReadCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf-8')) as Partial<ChannelReadCursor>
    if (
      typeof parsed.timestamp !== 'string'
      || !Number.isFinite(Date.parse(parsed.timestamp))
      || !Number.isInteger(parsed.skip)
      || Number(parsed.skip) < 0
    ) {
      throw new Error('invalid cursor fields')
    }
    return { timestamp: parsed.timestamp, skip: Number(parsed.skip) }
  } catch {
    throw new Error('Invalid channel_read cursor.')
  }
}

export function derivedRuntimeChannelSocketPath(dataDir: string): string {
  return join(dataDir, 'codorq-channel.sock')
}

export function isTemporaryChannelSocketPath(socketPath: string): boolean {
  const candidate = resolve(socketPath)
  return [resolve('/tmp'), resolve('/private/tmp'), resolve(tmpdir())]
    .some((root) => candidate === root || candidate.startsWith(`${root}${sep}`))
}

export function recordActiveChannelSocket(
  dataDir: string,
  socketPath: string,
  source: 'up' | 'channel-server'
): ChannelSocketSelection {
  const statePath = channelSocketStatePath(dataDir)
  const selection: ChannelSocketSelection = {
    socketPath,
    source: 'runtime-state',
    statePath,
    updatedAt: new Date().toISOString(),
    pid: process.pid
  }
  ensurePrivateDirectory(dirname(statePath))
  writeFileSync(
    statePath,
    `${JSON.stringify({
      socketPath,
      source,
      pid: process.pid,
      updatedAt: selection.updatedAt
    }, null, 2)}\n`,
    { encoding: 'utf-8', mode: PRIVATE_FILE_MODE }
  )
  ensurePrivateFile(statePath)
  return selection
}

export function resolveChannelSocketPath(options?: {
  explicitSocketPath?: string
  env?: NodeJS.ProcessEnv
  dataDir?: string
  defaultSocketPath?: string
}): ChannelSocketSelection {
  const explicitSocketPath = cleanSocketPath(options?.explicitSocketPath)
  if (explicitSocketPath) {
    return { socketPath: explicitSocketPath, source: 'explicit' }
  }

  const envSocketPath = cleanSocketPath(options?.env?.CODORQ_CHANNEL_SOCKET)
  if (envSocketPath) {
    return { socketPath: envSocketPath, source: 'env' }
  }

  if (options?.dataDir) {
    const statePath = channelSocketStatePath(options.dataDir)
    const state = readActiveChannelSocketState(statePath)
    if (state?.socketPath) {
      return {
        socketPath: state.socketPath,
        source: 'runtime-state',
        statePath,
        updatedAt: state.updatedAt,
        pid: state.pid
      }
    }
  }

  if (options?.defaultSocketPath) {
    return { socketPath: options.defaultSocketPath, source: 'default' }
  }
  return options?.dataDir
    ? { socketPath: derivedRuntimeChannelSocketPath(options.dataDir), source: 'derived' }
    : { socketPath: DEFAULT_CHANNEL_SOCKET_PATH, source: 'default' }
}

export function resolveRuntimeChannelSocketPath(options: {
  explicitSocketPath?: string
  env?: NodeJS.ProcessEnv
  dataDir: string
  mcpPort?: number
  webPort?: number
  defaultMcpPort?: number
  defaultWebPort?: number
  defaultSocketPath?: string
}): ChannelSocketSelection {
  const explicitSocketPath = cleanSocketPath(options.explicitSocketPath)
  if (explicitSocketPath) {
    return { socketPath: explicitSocketPath, source: 'explicit' }
  }

  const envSocketPath = cleanSocketPath(options.env?.CODORQ_CHANNEL_SOCKET)
  if (envSocketPath) {
    return { socketPath: envSocketPath, source: 'env' }
  }

  const defaultMcpPort = options.defaultMcpPort ?? 8787
  const defaultWebPort = options.defaultWebPort ?? 4173
  const mcpPort = Number.isFinite(options.mcpPort ?? Number.NaN)
    ? Number(options.mcpPort)
    : defaultMcpPort
  const webPort = Number.isFinite(options.webPort ?? Number.NaN)
    ? Number(options.webPort)
    : defaultWebPort

  if (mcpPort !== defaultMcpPort || webPort !== defaultWebPort) {
    return {
      socketPath: derivedRuntimeChannelSocketPath(options.dataDir),
      source: 'derived'
    }
  }

  return {
    socketPath: options.defaultSocketPath || derivedRuntimeChannelSocketPath(options.dataDir),
    source: 'default'
  }
}

export interface ChannelRegistration {
  type: 'registered'
  registrationId: string
  topic: string
  agent: string
  displayName: string
  instance: number
  name: string
  sessionId?: string
  heartbeatIntervalMs: number
  expiresAt: string
  timestamp: string
}

export interface ChannelUnregisterResult {
  type: 'unregistered'
  ok: boolean
  reason: 'explicit' | 'expired' | 'missing'
  registrationId: string
  topic?: string
  agent?: string
  displayName?: string
  instance?: number
  name?: string
  timestamp: string
}

export interface ChannelHeartbeatResult {
  type: 'heartbeat'
  ok: boolean
  registrationId: string
  expiresAt?: string
  timestamp: string
}

export interface ChannelTopicStatusResult {
  type: 'topic_status'
  topic: string
  hasSubscriber: boolean
  subscriberCount: number
  timestamp: string
}

type ChannelRequest =
  | { type: 'subscribe'; topic: string; replay?: number }
  | { type: 'post'; topic: string; sender?: string; message: string; metadata?: Record<string, unknown>; messageId?: string }
  | { type: 'register'; topic: string; agent: string; sessionId?: string }
  | { type: 'unregister'; registrationId: string }
  | { type: 'heartbeat'; registrationId: string }
  | { type: 'topic_status'; topic: string }
  | { type: 'ping' }

type TopicSubscribers = Map<string, Set<Socket>>

export async function startChannelServer(options: ChannelServerOptions): Promise<{
  close: () => Promise<void>
}> {
  const socketPath = options.socketPath
  validateChannelSocketAddress(socketPath)
  const historySize = Number.isFinite(options.historySize ?? Number.NaN)
    ? Math.max(0, Number(options.historySize))
    : 100
  const historyRetentionDays = Number.isFinite(options.historyRetentionDays ?? Number.NaN)
    ? Number(options.historyRetentionDays)
    : DEFAULT_CHANNEL_HISTORY_RETENTION_DAYS
  const presenceTtlMs = Number.isFinite(options.presenceTtlMs ?? Number.NaN)
    ? Math.max(100, Number(options.presenceTtlMs))
    : 120_000
  const heartbeatIntervalMs = Math.max(100, Math.floor(presenceTtlMs / 3))
  const now = options.now ?? Date.now
  const persistenceDir = options.persistenceDir

  const dir = dirname(socketPath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const socketInUse = await canConnectSocket(socketPath)
  if (socketInUse) {
    const error: NodeJS.ErrnoException = new Error(`channel socket in use: ${socketPath}`)
    error.code = 'EADDRINUSE'
    throw error
  }
  const activeOwner = readLiveActiveSocketOwner(socketPath, options.activeStatePath)
  if (activeOwner) {
    const error: NodeJS.ErrnoException = new Error(`channel socket in use by active runtime pid ${activeOwner.pid}: ${socketPath}`)
    error.code = 'EADDRINUSE'
    throw error
  }
  if (existsSync(socketPath)) {
    unlinkStaleSocketPath(socketPath)
  }
  if (persistenceDir) ensurePrivateDirectory(persistenceDir)

  // Bound the live read window before anything reads it, so both the startup load below and every
  // later readPersistedChannelMessages call see only retained history. Isolated: retention is a
  // housekeeping step and must never be the reason the channel fails to start.
  if (persistenceDir) {
    try {
      archiveExpiredChannelHistory(persistenceDir, historyRetentionDays)
    } catch {
      // Falls through to the previous unbounded-but-working behaviour.
    }
  }

  const subscribers: TopicSubscribers = new Map()
  const history = loadPersistedHistory(persistenceDir, historySize)
  const activeRegistrations = new Map<string, ChannelRegistration>()
  // A published timestamp never goes backwards, across restarts included. A message is filed
  // under its timestamp's date, so this is what makes daily file name plus line index an arrival
  // order: a clock that was set back cannot append to an older day's file behind a position a
  // reader already passed, nor reopen a day retention has archived (task b5224c6a). A set-back
  // clock publishes at the floor instead, and equal timestamps are tie-broken by append order
  // wherever they are read.
  let publishedTimestampFloor = persistenceDir ? newestPersistedTimestamp(persistenceDir) : ''

  const publishMessage = (message: ChannelMessage) => {
    if (message.timestamp < publishedTimestampFloor) message.timestamp = publishedTimestampFloor
    else publishedTimestampFloor = message.timestamp
    const list = history.get(message.topic) || []
    list.push(message)
    if (historySize > 0 && list.length > historySize) {
      list.splice(0, list.length - historySize)
    }
    history.set(message.topic, list)
    const set = subscribers.get(message.topic)
    if (set) {
      for (const client of set) {
        client.write(`${JSON.stringify(message)}\n`)
      }
    }
    if (persistenceDir) {
      persistChannelMessage(persistenceDir, message)
    }
  }

  const emitRegistrationEvent = (
    registration: ChannelRegistration,
    kind: 'join' | 'leave',
    reason: 'explicit' | 'expired' | null,
    timestamp: string
  ) => {
    publishMessage({
      type: 'message',
      topic: registration.topic,
      sender: 'codorq',
      message: kind === 'join' ? `${registration.name} joined` : `${registration.name} left`,
      timestamp,
      metadata: {
        event: kind === 'join' ? 'agent_registered' : 'agent_unregistered',
        reason: reason || undefined,
        registrationId: registration.registrationId,
        agent: registration.agent,
        displayName: registration.displayName,
        instance: registration.instance,
        name: registration.name,
        sessionId: registration.sessionId
      }
    })
  }

  const unregisterRegistration = (
    registrationId: string,
    reason: 'explicit' | 'expired'
  ): { result: ChannelUnregisterResult; registration?: ChannelRegistration } => {
    const registration = activeRegistrations.get(registrationId)
    if (registration) {
      activeRegistrations.delete(registrationId)
    }
    const timestamp = new Date().toISOString()
    const result: ChannelUnregisterResult = {
      type: 'unregistered',
      ok: Boolean(registration),
      reason: registration ? reason : 'missing',
      registrationId,
      topic: registration?.topic,
      agent: registration?.agent,
      displayName: registration?.displayName,
      instance: registration?.instance,
      name: registration?.name,
      timestamp
    }
    if (registration) {
      emitRegistrationEvent(registration, 'leave', reason, timestamp)
    }
    return { result, registration }
  }

  const sweepExpiredRegistrations = () => {
    const current = now()
    const expiredIds: string[] = []
    for (const registration of activeRegistrations.values()) {
      const expiresAt = Date.parse(registration.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= current) {
        expiredIds.push(registration.registrationId)
      }
    }
    for (const registrationId of expiredIds) {
      unregisterRegistration(registrationId, 'expired')
    }
  }

  const sweepTimer = setInterval(
    sweepExpiredRegistrations,
    Math.max(100, Math.floor(presenceTtlMs / 2))
  )
  // Let process exit naturally when nothing else is alive.
  sweepTimer.unref()

  const connections = new Set<Socket>()
  let closing: Promise<void> | undefined
  const server = createServer((socket) => {
    connections.add(socket)
    socket.setEncoding('utf-8')
    let buffer = ''
    const topics = new Set<string>()

    const cleanup = () => {
      connections.delete(socket)
      for (const topic of topics) {
        const set = subscribers.get(topic)
        if (!set) continue
        set.delete(socket)
        if (set.size === 0) subscribers.delete(topic)
      }
    }

    socket.on('data', (chunk) => {
      if (closing) return
      buffer += chunk
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) handleLine(line)
        idx = buffer.indexOf('\n')
      }
    })

    socket.on('close', cleanup)
    socket.on('error', cleanup)

    const handleLine = (line: string) => {
      const request = parseRequest(line)
      if (!request) return
      if (request.type === 'ping') return

      if (request.type === 'subscribe') {
        const topic = request.topic || 'default'
        topics.add(topic)
        let set = subscribers.get(topic)
        if (!set) {
          set = new Set()
          subscribers.set(topic, set)
        }
        set.add(socket)
        const replay = Math.max(0, Math.min(historySize, request.replay ?? 0))
        if (replay > 0) {
          const items = history.get(topic) || []
          const slice = items.slice(-replay)
          for (const msg of slice) {
            socket.write(`${JSON.stringify(msg)}\n`)
          }
        }
        return
      }

      if (request.type === 'post') {
        const messageId = request.messageId || randomUUID()
        const message: ChannelMessage = {
          type: 'message',
          topic: request.topic || 'default',
          sender: request.sender,
          message: request.message,
          timestamp: new Date(now()).toISOString(),
          metadata: request.metadata,
          messageId
        }
        try {
          publishMessage(message)
          if (options.onPost) {
            void Promise.resolve(options.onPost(message)).catch(() => {})
          }
          const ack: ChannelPostAck = { type: 'post_ack', ok: true, topic: message.topic, messageId, timestamp: message.timestamp }
          socket.write(`${JSON.stringify(ack)}\n`)
        } catch (error) {
          const ack: ChannelPostAck = {
            type: 'post_ack',
            ok: false,
            topic: message.topic,
            messageId,
            timestamp: message.timestamp,
            error: error instanceof Error ? error.message : String(error)
          }
          socket.write(`${JSON.stringify(ack)}\n`)
        }
        return
      }

      if (request.type === 'register') {
        sweepExpiredRegistrations()

        const topic = request.topic || 'default'
        const agentInfo = normalizeAgentLabel(request.agent)
        const usedInstances = new Set<number>()
        for (const reg of activeRegistrations.values()) {
          if (reg.topic === topic && reg.agent === agentInfo.key) {
            usedInstances.add(reg.instance)
          }
        }
        const next = nextAvailableInstance(usedInstances)
        const registeredAt = now()
        const registration: ChannelRegistration = {
          type: 'registered',
          registrationId: randomUUID(),
          topic,
          agent: agentInfo.key,
          displayName: agentInfo.displayName,
          instance: next,
          name: `${agentInfo.displayName} #${next}`,
          sessionId: request.sessionId,
          heartbeatIntervalMs,
          expiresAt: new Date(registeredAt + presenceTtlMs).toISOString(),
          timestamp: new Date(registeredAt).toISOString()
        }
        activeRegistrations.set(registration.registrationId, registration)
        socket.write(`${JSON.stringify(registration)}\n`)
        emitRegistrationEvent(registration, 'join', null, registration.timestamp)
        return
      }

      if (request.type === 'unregister') {
        const { result } = unregisterRegistration(request.registrationId, 'explicit')
        socket.write(`${JSON.stringify(result)}\n`)
        return
      }

      if (request.type === 'heartbeat') {
        const registration = activeRegistrations.get(request.registrationId)
        if (!registration) {
          const missing: ChannelHeartbeatResult = {
            type: 'heartbeat',
            ok: false,
            registrationId: request.registrationId,
            timestamp: new Date().toISOString()
          }
          socket.write(`${JSON.stringify(missing)}\n`)
          return
        }
        registration.expiresAt = new Date(now() + presenceTtlMs).toISOString()
        const alive: ChannelHeartbeatResult = {
          type: 'heartbeat',
          ok: true,
          registrationId: registration.registrationId,
          expiresAt: registration.expiresAt,
          timestamp: new Date().toISOString()
        }
        socket.write(`${JSON.stringify(alive)}\n`)
        return
      }

      if (request.type === 'topic_status') {
        const set = subscribers.get(request.topic)
        const result: ChannelTopicStatusResult = {
          type: 'topic_status',
          topic: request.topic,
          hasSubscriber: Boolean(set && set.size > 0),
          subscriberCount: set?.size || 0,
          timestamp: new Date().toISOString()
        }
        socket.write(`${JSON.stringify(result)}\n`)
      }
    }
  })

  try {
    await listenChannelServer(server, socketPath)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err?.code === 'EADDRINUSE' && !(await canConnectSocket(socketPath))) {
      const activeOwner = readLiveActiveSocketOwner(socketPath, options.activeStatePath)
      if (activeOwner) {
        const ownerError: NodeJS.ErrnoException = new Error(`channel socket in use by active runtime pid ${activeOwner.pid}: ${socketPath}`)
        ownerError.code = 'EADDRINUSE'
        throw ownerError
      }
      unlinkStaleSocketPath(socketPath)
      await listenChannelServer(server, socketPath)
      return { close: createCloseHandler() }
    }
    throw error
  }

  return { close: createCloseHandler() }

  function createCloseHandler(): () => Promise<void> {
    return () => closing ??= Promise.resolve().then(async () => {
      clearInterval(sweepTimer)
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
        // Flush accepted writes before releasing persistent subscribers; an
        // idle subscriber must not keep server.close pending indefinitely.
        for (const socket of connections) socket.destroySoon()
      })
      await finalizeSocketPath(socketPath)
    })
  }
}

async function canConnectSocket(socketPath: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath)
    const timeout = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, timeoutMs)

    socket.once('error', () => {
      clearTimeout(timeout)
      resolve(false)
    })

    socket.once('connect', () => {
      clearTimeout(timeout)
      socket.end()
      resolve(true)
    })
  })
}

function unlinkStaleSocketPath(socketPath: string): void {
  try {
    if (!existsSync(socketPath)) return
    const stat = statSync(socketPath)
    if (!stat.isSocket()) {
      unlinkSync(socketPath)
      return
    }
    unlinkSync(socketPath)
  } catch {
    // Best effort cleanup for stale filesystem leftovers.
  }
}

function listenChannelServer(server: ReturnType<typeof createServer>, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: any) => {
      cleanup()
      reject(error)
    }
    const onListening = () => {
      try {
        ensurePrivateFile(socketPath)
        cleanup()
        resolve()
      } catch (error) {
        cleanup()
        server.close()
        reject(error)
      }
    }
    const cleanup = () => {
      server.off('error', onError)
      server.off('listening', onListening)
    }

    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })
}

async function finalizeSocketPath(socketPath: string): Promise<void> {
  if (!existsSync(socketPath)) return
  if (await canConnectSocket(socketPath)) return
  try {
    unlinkSync(socketPath)
  } catch {
    // Ignore cleanup errors.
  }
}

function readLiveActiveSocketOwner(socketPath: string, statePath?: string): { pid: number } | null {
  if (!statePath) return null
  const state = readActiveChannelSocketState(statePath)
  if (!state?.pid || state.pid === process.pid || state.socketPath !== socketPath) return null
  return isProcessAlive(state.pid) ? { pid: state.pid } : null
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function sendChannelPost(
  socketPath: string | ChannelSocketSelection,
  input: ChannelPostInput
): Promise<ChannelPostAck> {
  const selection = normalizeChannelSocketSelection(socketPath)
  const messageId = input.messageId || randomUUID()
  return new Promise((resolve, reject) => {
    const socket = connect(selection.socketPath)
    socket.setEncoding('utf-8')
    let buffer = ''
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    socket.on('error', (error) => {
      settle(() => reject(toChannelSocketError(selection, error)))
    })
    socket.on('connect', () => {
      const payload: ChannelRequest = {
        type: 'post',
        topic: input.topic,
        sender: input.sender,
        message: input.message,
        metadata: input.metadata,
        messageId
      }
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) {
          const ack = parseChannelPostAck(line)
          if (ack) {
            socket.end()
            settle(() => {
              if (ack.ok) resolve(ack)
              else reject(new Error(ack.error || `channel post to '${input.topic}' was rejected by the server`))
            })
            return
          }
        }
        idx = buffer.indexOf('\n')
      }
    })
    socket.on('close', () => {
      settle(() => reject(new Error(`channel post to '${input.topic}' was not acknowledged before the connection closed`)))
    })
  })
}

export function subscribeChannel(
  socketPath: string | ChannelSocketSelection,
  input: { topic: string; replay?: number },
  onMessage: (message: ChannelMessage) => void,
  onError?: (error: Error) => void
): Socket {
  const selection = normalizeChannelSocketSelection(socketPath)
  const socket = connect(selection.socketPath)
  socket.setEncoding('utf-8')
  let buffer = ''
  if (onError) {
    socket.on('error', (error) => {
      onError(toChannelSocketError(selection, error))
    })
  }
  socket.on('connect', () => {
    const payload: ChannelRequest = {
      type: 'subscribe',
      topic: input.topic,
      replay: input.replay
    }
    socket.write(`${JSON.stringify(payload)}\n`)
  })
  socket.on('data', (chunk) => {
    buffer += chunk
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) {
        const message = parseMessage(line)
        if (message) onMessage(message)
      }
      idx = buffer.indexOf('\n')
    }
  })
  return socket
}

export async function registerChannelAgent(
  socketPath: string | ChannelSocketSelection,
  input: { topic: string; agent: string; sessionId?: string }
): Promise<ChannelRegistration> {
  const selection = normalizeChannelSocketSelection(socketPath)
  return new Promise((resolve, reject) => {
    const socket = connect(selection.socketPath)
    socket.setEncoding('utf-8')
    let buffer = ''

    socket.on('error', (error) => {
      reject(toChannelSocketError(selection, error))
    })
    socket.on('connect', () => {
      const payload: ChannelRequest = {
        type: 'register',
        topic: input.topic,
        agent: input.agent,
        sessionId: input.sessionId
      }
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) {
          const parsed = parseRegistration(line)
          if (parsed) {
            socket.end()
            resolve(parsed)
            return
          }
        }
        idx = buffer.indexOf('\n')
      }
    })
  })
}

export async function unregisterChannelAgent(
  socketPath: string | ChannelSocketSelection,
  input: { registrationId: string }
): Promise<ChannelUnregisterResult> {
  const selection = normalizeChannelSocketSelection(socketPath)
  return new Promise((resolve, reject) => {
    const socket = connect(selection.socketPath)
    socket.setEncoding('utf-8')
    let buffer = ''

    socket.on('error', (error) => {
      reject(toChannelSocketError(selection, error))
    })
    socket.on('connect', () => {
      const payload: ChannelRequest = {
        type: 'unregister',
        registrationId: input.registrationId
      }
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) {
          const parsed = parseUnregister(line)
          if (parsed) {
            socket.end()
            resolve(parsed)
            return
          }
        }
        idx = buffer.indexOf('\n')
      }
    })
  })
}

export async function heartbeatChannelAgent(
  socketPath: string | ChannelSocketSelection,
  input: { registrationId: string }
): Promise<ChannelHeartbeatResult> {
  const selection = normalizeChannelSocketSelection(socketPath)
  return new Promise((resolve, reject) => {
    const socket = connect(selection.socketPath)
    socket.setEncoding('utf-8')
    let buffer = ''

    socket.on('error', (error) => {
      reject(toChannelSocketError(selection, error))
    })
    socket.on('connect', () => {
      const payload: ChannelRequest = {
        type: 'heartbeat',
        registrationId: input.registrationId
      }
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) {
          const parsed = parseHeartbeat(line)
          if (parsed) {
            socket.end()
            resolve(parsed)
            return
          }
        }
        idx = buffer.indexOf('\n')
      }
    })
  })
}

export async function topicHasSubscriber(
  socketPath: string | ChannelSocketSelection,
  input: { topic: string }
): Promise<boolean> {
  const selection = normalizeChannelSocketSelection(socketPath)
  return new Promise((resolve, reject) => {
    const socket = connect(selection.socketPath)
    socket.setEncoding('utf-8')
    let buffer = ''

    socket.on('error', (error) => {
      reject(toChannelSocketError(selection, error))
    })
    socket.on('connect', () => {
      const payload: ChannelRequest = {
        type: 'topic_status',
        topic: input.topic
      }
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let idx = buffer.indexOf('\n')
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) {
          const parsed = parseTopicStatus(line)
          if (parsed) {
            socket.end()
            resolve(parsed.hasSubscriber)
            return
          }
        }
        idx = buffer.indexOf('\n')
      }
    })
  })
}

function cleanSocketPath(value: string | undefined): string | undefined {
  const cleaned = typeof value === 'string' ? value.trim() : ''
  return cleaned || undefined
}

function readActiveChannelSocketState(statePath: string): {
  socketPath: string
  updatedAt?: string
  pid?: number
} | null {
  try {
    if (!existsSync(statePath)) return null
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8'))
    const socketPath = cleanSocketPath(parsed?.socketPath)
    if (!socketPath) return null
    return {
      socketPath,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
      pid: typeof parsed.pid === 'number' && Number.isFinite(parsed.pid) ? parsed.pid : undefined
    }
  } catch {
    return null
  }
}

function normalizeChannelSocketSelection(
  socketPath: string | ChannelSocketSelection
): ChannelSocketSelection {
  const selection: ChannelSocketSelection = typeof socketPath === 'string'
    ? { socketPath, source: 'explicit' }
    : socketPath
  validateChannelSocketAddress(selection.socketPath)
  return selection
}

function toChannelSocketError(
  selection: ChannelSocketSelection,
  error: NodeJS.ErrnoException
): Error {
  if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
    return new ChannelSocketUnavailableError(selection, error)
  }
  return error
}

function formatChannelSocketRecovery(selection: ChannelSocketSelection): string {
  const details = [
    `channel_post could not reach the Codorq channel socket.`,
    `Resolved socket: ${selection.socketPath}.`,
    `Selection source: ${selection.source}.`
  ]
  if (selection.statePath) {
    details.push(`Runtime socket state: ${selection.statePath}.`)
  }
  details.push(
    `Recovery: start the active runtime with "npm run up -- --socket ${selection.socketPath}", or set CODORQ_CHANNEL_SOCKET=${selection.socketPath}, or pass "--socket ${selection.socketPath}" to channel CLI commands.`
  )
  return details.join(' ')
}

function parseRequest(raw: string): ChannelRequest | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.type === 'subscribe' && typeof parsed.topic === 'string') return parsed
    if (
      parsed.type === 'post'
      && typeof parsed.topic === 'string'
      && typeof parsed.message === 'string'
    ) {
      return parsed
    }
    if (
      parsed.type === 'register'
      && typeof parsed.topic === 'string'
      && typeof parsed.agent === 'string'
    ) {
      return parsed
    }
    if (
      parsed.type === 'unregister'
      && typeof parsed.registrationId === 'string'
    ) {
      return parsed
    }
    if (
      parsed.type === 'heartbeat'
      && typeof parsed.registrationId === 'string'
    ) {
      return parsed
    }
    if (parsed.type === 'topic_status' && typeof parsed.topic === 'string') {
      return parsed
    }
    if (parsed.type === 'ping') return { type: 'ping' }
  } catch {
    return null
  }
  return null
}

function parseMessage(raw: string): ChannelMessage | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.type !== 'message') return null
    if (typeof parsed.topic !== 'string' || typeof parsed.message !== 'string') return null
    if (typeof parsed.timestamp !== 'string') return null
    return parsed as ChannelMessage
  } catch {
    return null
  }
}

function parseRegistration(raw: string): ChannelRegistration | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.type !== 'registered') return null
    if (typeof parsed.registrationId !== 'string') return null
    if (typeof parsed.topic !== 'string') return null
    if (typeof parsed.agent !== 'string') return null
    if (typeof parsed.displayName !== 'string') return null
    if (typeof parsed.instance !== 'number') return null
    if (typeof parsed.name !== 'string') return null
    if (typeof parsed.heartbeatIntervalMs !== 'number') return null
    if (typeof parsed.expiresAt !== 'string') return null
    if (typeof parsed.timestamp !== 'string') return null
    return parsed as ChannelRegistration
  } catch {
    return null
  }
}

function parseUnregister(raw: string): ChannelUnregisterResult | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.type !== 'unregistered') return null
    if (typeof parsed.ok !== 'boolean') return null
    if (parsed.reason !== 'explicit' && parsed.reason !== 'expired' && parsed.reason !== 'missing') return null
    if (typeof parsed.registrationId !== 'string') return null
    if (typeof parsed.timestamp !== 'string') return null
    return parsed as ChannelUnregisterResult
  } catch {
    return null
  }
}

function parseHeartbeat(raw: string): ChannelHeartbeatResult | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.type !== 'heartbeat') return null
    if (typeof parsed.ok !== 'boolean') return null
    if (typeof parsed.registrationId !== 'string') return null
    if (parsed.expiresAt !== undefined && typeof parsed.expiresAt !== 'string') return null
    if (typeof parsed.timestamp !== 'string') return null
    return parsed as ChannelHeartbeatResult
  } catch {
    return null
  }
}

function parseTopicStatus(raw: string): ChannelTopicStatusResult | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.type !== 'topic_status') return null
    if (typeof parsed.topic !== 'string') return null
    if (typeof parsed.hasSubscriber !== 'boolean') return null
    if (typeof parsed.subscriberCount !== 'number') return null
    if (typeof parsed.timestamp !== 'string') return null
    return parsed as ChannelTopicStatusResult
  } catch {
    return null
  }
}

function parseChannelPostAck(raw: string): ChannelPostAck | null {
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.type !== 'post_ack') return null
    if (typeof parsed.ok !== 'boolean') return null
    if (typeof parsed.topic !== 'string') return null
    if (typeof parsed.messageId !== 'string') return null
    if (typeof parsed.timestamp !== 'string') return null
    return parsed as ChannelPostAck
  } catch {
    return null
  }
}

function normalizeAgentLabel(agent: string): {
  key: string
  displayName: string
} {
  const raw = agent.trim()
  const normalized = raw.toLowerCase()
  if (normalized === 'claude' || normalized === 'claude code') {
    return { key: 'claude', displayName: 'Claude Code' }
  }
  if (normalized === 'codex') {
    return { key: 'codex', displayName: 'Codex' }
  }
  if (normalized === 'antigravity' || normalized === 'agy') {
    return { key: 'antigravity', displayName: 'Antigravity' }
  }
  if (normalized === 'opencode' || normalized === 'open code') {
    return { key: 'opencode', displayName: 'OpenCode' }
  }
  const safe = raw || 'Agent'
  return { key: normalized || 'agent', displayName: safe }
}

function nextAvailableInstance(used: Set<number>): number {
  let value = 1
  while (used.has(value)) value += 1
  return value
}

function loadPersistedHistory(
  persistenceDir: string | undefined,
  historySize: number
): Map<string, ChannelMessage[]> {
  const out = new Map<string, ChannelMessage[]>()
  if (!persistenceDir || !existsSync(persistenceDir) || historySize <= 0) {
    return out
  }
  const files = readdirSync(persistenceDir)
    .filter((file) => file.endsWith('.jsonl'))
    .sort()
  for (const file of files) {
    const path = `${persistenceDir}/${file}`
    const text = readFileSync(path, 'utf-8')
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    for (const line of lines) {
      const parsed = parseMessage(line)
      if (!parsed) continue
      const list = out.get(parsed.topic) || []
      list.push(parsed)
      if (list.length > historySize) {
        list.splice(0, list.length - historySize)
      }
      out.set(parsed.topic, list)
    }
  }
  return out
}

// The floor a restarted server publishes above: the newest live daily file's last timestamp (at
// least that file's date), and the day after the newest archived one, whichever is later. A
// publication therefore never lands in a file whose name an archived day already owns, so an
// archived position is never reused or fallen below, and the newest live file is read in chunks.
function newestPersistedTimestamp(persistenceDir: string): string {
  const newestDailyFile = (dir: string) => existsSync(dir)
    ? readdirSync(dir).filter((file) => DAILY_HISTORY_FILE.test(file)).sort().at(-1)
    : undefined
  let floor = ''
  const live = newestDailyFile(persistenceDir)
  if (live) {
    floor = `${live.slice(0, 10)}T00:00:00.000Z`
    forEachChannelHistoryLine(join(persistenceDir, live), (line) => {
      const parsed = line.trim() ? parseMessage(line.trim()) : null
      if (parsed && parsed.timestamp > floor) floor = parsed.timestamp
    })
  }
  const archived = newestDailyFile(join(persistenceDir, CHANNEL_HISTORY_ARCHIVE_DIR))
  if (archived) {
    const dayAfter = new Date(Date.parse(`${archived.slice(0, 10)}T00:00:00.000Z`) + 24 * 60 * 60 * 1000).toISOString()
    if (dayAfter > floor) floor = dayAfter
  }
  return floor
}

function persistChannelMessage(persistenceDir: string, message: ChannelMessage): void {
  const date = message.timestamp.slice(0, 10)
  const historyPath = `${persistenceDir}/${date}.jsonl`
  appendFileSync(
    historyPath,
    `${JSON.stringify(message)}\n`,
    { encoding: 'utf-8', mode: PRIVATE_FILE_MODE }
  )
  ensurePrivateFile(historyPath)
}
