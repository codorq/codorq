import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  PRIVATE_FILE_MODE
} from './file-permissions.js'

export type RuntimeLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface RuntimeLogRecord {
  timestamp: string
  level: RuntimeLogLevel
  namespace?: string
  component: string
  event: string
  message?: string
  data?: Record<string, unknown>
}

export interface RuntimeLogger {
  debug: (component: string, event: string, data?: Record<string, unknown>, message?: string) => void
  info: (component: string, event: string, data?: Record<string, unknown>, message?: string) => void
  warn: (component: string, event: string, data?: Record<string, unknown>, message?: string) => void
  error: (component: string, event: string, data?: Record<string, unknown>, message?: string) => void
}

export function createRuntimeLogger(input: {
  dir: string
  namespace?: string
  console?: boolean
  minLevel?: RuntimeLogLevel
  consoleMinLevel?: RuntimeLogLevel
}): RuntimeLogger {
  ensureDir(input.dir)
  const minLevel = input.minLevel || 'info'
  const consoleEnabled = input.console ?? true
  // Keep complete structured evidence on disk by default, while leaving the
  // operator's `up` terminal for actionable warnings and failures.
  const consoleMinLevel = input.consoleMinLevel || 'warn'

  const write = (
    level: RuntimeLogLevel,
    component: string,
    event: string,
    data?: Record<string, unknown>,
    message?: string
  ) => {
    if (levelWeight(level) < levelWeight(minLevel)) return
    const timestamp = new Date().toISOString()
    const row: RuntimeLogRecord = {
      timestamp,
      level,
      namespace: input.namespace,
      component,
      event,
      message,
      data
    }
    const logPath = join(input.dir, `${timestamp.slice(0, 10)}.jsonl`)
    appendFileSync(logPath, `${JSON.stringify(row)}\n`, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE })
    ensurePrivateFile(logPath)
    if (consoleEnabled && levelWeight(level) >= levelWeight(consoleMinLevel)) {
      const summary = summarizeConsoleData(data)
      const line = `[codorq][${level}][${component}:${event}]${message ? ` ${message}` : ''}${summary ? ` ${summary}` : ''}`
      // ALWAYS use stderr (via console.error/warn) for MCP console logging.
      // Writing to stdout during a Stdio MCP session will corrupt the JSON-RPC stream.
      if (level === 'warn') {
        console.warn(line)
      } else {
        console.error(line)
      }
    }
  }

  return {
    debug: (component, event, data, message) => write('debug', component, event, data, message),
    info: (component, event, data, message) => write('info', component, event, data, message),
    warn: (component, event, data, message) => write('warn', component, event, data, message),
    error: (component, event, data, message) => write('error', component, event, data, message)
  }
}

function ensureDir(path: string): void {
  ensurePrivateDirectory(path)
}

function levelWeight(level: RuntimeLogLevel): number {
  switch (level) {
    case 'debug':
      return 10
    case 'info':
      return 20
    case 'warn':
      return 30
    case 'error':
      return 40
  }
}

function summarizeConsoleData(data?: Record<string, unknown>): string {
  if (!data) return ''
  const parts: string[] = []
  const tool = readText(data.tool)
  const route = readText(data.route)
  const error = readText(data.error)
  const durationMs = readNumber(data.durationMs)
  const delayMs = readNumber(data.delayMs)
  const attempt = readNumber(data.attempt)
  const path = readText(data.path)
  const hotspot = readText(data.hotspot)
  const workspaceId = readText(data.workspaceId)
  const statusCode = readNumber(data.statusCode)
  if (tool) parts.push(`tool=${tool}`)
  if (route) parts.push(`route=${route}`)
  if (path) parts.push(`path=${path}`)
  if (workspaceId) parts.push(`workspaceId=${workspaceId}`)
  if (statusCode !== undefined) parts.push(`status=${statusCode}`)
  if (attempt !== undefined) parts.push(`attempt=${attempt}`)
  if (delayMs !== undefined) parts.push(`delayMs=${delayMs}`)
  if (durationMs !== undefined) parts.push(`durationMs=${durationMs}`)
  if (hotspot) parts.push(`hotspot=${hotspot}`)
  if (error) parts.push(`error=${truncate(error, 180)}`)
  return parts.length > 0 ? `(${parts.join(' ')})` : ''
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 3))}...`
}
