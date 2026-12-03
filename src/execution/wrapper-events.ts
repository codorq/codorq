/**
 * Wrapper event contract (v0).
 *
 * A `WrapperEvent` is the structured signal emitted by the codorq agent wrapper
 * process running inside a tmux pane. The session-controller and runtime layer
 * consume these events to drive lifecycle (active/detached transitions, exit,
 * heartbeats) without scraping free-form stdout or injecting into the wrapper's
 * PTY/stdin.
 *
 * Encoding:
 *   - One JSON object per line.
 *   - Each line is wrapped in framing markers so the controller can ignore
 *     unrelated stdout reliably:
 *         <<CODORQ_EVENT>>{...json...}<<END>>
 *   - The wrapper writes events to a side channel (file or pipe owned by the
 *     runtime), never to the user-visible PTY.
 *
 * Parsing rules:
 *   - Free-form lines that do not match the framing are ignored.
 *   - Frames whose JSON does not parse, lacks a known `kind`, or fails schema
 *     validation are dropped (the parser returns `null`); the controller does
 *     not act on malformed input.
 */

export type WrapperEventKind = 'started' | 'heartbeat' | 'detached' | 'exit' | 'error'

interface WrapperEventBase {
  kind: WrapperEventKind
  sessionId: string
  agentId?: string
  ts: string
}

export interface WrapperStartedEvent extends WrapperEventBase {
  kind: 'started'
  pid?: number
  command?: string
}

export interface WrapperHeartbeatEvent extends WrapperEventBase {
  kind: 'heartbeat'
}

export interface WrapperDetachedEvent extends WrapperEventBase {
  kind: 'detached'
  reason?: string
}

export interface WrapperExitEvent extends WrapperEventBase {
  kind: 'exit'
  exitCode: number
  signal?: string
}

export interface WrapperErrorEvent extends WrapperEventBase {
  kind: 'error'
  message: string
  code?: string
}

export type WrapperEvent =
  | WrapperStartedEvent
  | WrapperHeartbeatEvent
  | WrapperDetachedEvent
  | WrapperExitEvent
  | WrapperErrorEvent

export const WRAPPER_EVENT_FRAME_OPEN = '<<CODORQ_EVENT>>'
export const WRAPPER_EVENT_FRAME_CLOSE = '<<END>>'

const KNOWN_KINDS: ReadonlySet<WrapperEventKind> = new Set([
  'started',
  'heartbeat',
  'detached',
  'exit',
  'error'
])

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function asWrapperEvent(raw: unknown): WrapperEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (!isString(obj.kind) || !KNOWN_KINDS.has(obj.kind as WrapperEventKind)) return null
  if (!isString(obj.sessionId)) return null
  if (!isString(obj.ts)) return null

  const base: WrapperEventBase = {
    kind: obj.kind as WrapperEventKind,
    sessionId: obj.sessionId,
    agentId: isString(obj.agentId) ? obj.agentId : undefined,
    ts: obj.ts
  }
  switch (base.kind) {
    case 'started':
      return {
        ...base,
        kind: 'started',
        pid: typeof obj.pid === 'number' ? obj.pid : undefined,
        command: isString(obj.command) ? obj.command : undefined
      }
    case 'heartbeat':
      return { ...base, kind: 'heartbeat' }
    case 'detached':
      return {
        ...base,
        kind: 'detached',
        reason: isString(obj.reason) ? obj.reason : undefined
      }
    case 'exit': {
      const exitCode = typeof obj.exitCode === 'number' ? obj.exitCode : null
      if (exitCode === null) return null
      return {
        ...base,
        kind: 'exit',
        exitCode,
        signal: isString(obj.signal) ? obj.signal : undefined
      }
    }
    case 'error': {
      if (!isString(obj.message)) return null
      return {
        ...base,
        kind: 'error',
        message: obj.message,
        code: isString(obj.code) ? obj.code : undefined
      }
    }
  }
}

/**
 * Parse a single line. Returns the event when the line is a well-formed
 * frame whose payload validates, otherwise null. Free-form, malformed, or
 * unknown-kind lines are silently rejected; callers must not act on them.
 */
export function parseWrapperEventLine(line: string): WrapperEvent | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith(WRAPPER_EVENT_FRAME_OPEN)) return null
  if (!trimmed.endsWith(WRAPPER_EVENT_FRAME_CLOSE)) return null
  const inner = trimmed
    .slice(WRAPPER_EVENT_FRAME_OPEN.length, trimmed.length - WRAPPER_EVENT_FRAME_CLOSE.length)
    .trim()
  if (!inner) return null
  let payload: unknown
  try {
    payload = JSON.parse(inner)
  } catch {
    return null
  }
  return asWrapperEvent(payload)
}

/**
 * Parse a buffer that may contain multiple lines. Splits on \n and ignores any
 * line that fails parsing. Useful for chunk-at-a-time reads from the wrapper's
 * side channel.
 */
export function parseWrapperEvents(buffer: string): WrapperEvent[] {
  const out: WrapperEvent[] = []
  for (const line of buffer.split('\n')) {
    const event = parseWrapperEventLine(line)
    if (event) out.push(event)
  }
  return out
}

/**
 * Serialize an event for the wrapper to emit. Kept as a plain helper so unit
 * tests and any future Node-side wrapper can share the framing.
 */
export function formatWrapperEventLine(event: WrapperEvent): string {
  return `${WRAPPER_EVENT_FRAME_OPEN}${JSON.stringify(event)}${WRAPPER_EVENT_FRAME_CLOSE}`
}
