import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// One installation-wide switch for conversation capture, covering every agent in every workspace that
// shares this data directory. The capture hook and CLI read it before any transcript, identity or
// database work. scripts/lib/capture-hook.mjs carries a dependency-free copy of the reader, because
// the hook decides before it spawns anything; tests pin both readers to the same answers.
export const CONVERSATION_CAPTURE_SETTING_FILE = 'conversation-capture.json'
const MAX_SETTING_BYTES = 4 * 1024

export interface ConversationCaptureSetting {
  enabled: boolean
  /** Informational only: no capture logic reads it. */
  updatedAt?: string
  source: 'default' | 'file' | 'invalid-file'
  path: string
  error?: string
}

/** The data directory rule of loadConfig, without its side effects, so callers can check first. */
export function conversationCaptureDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODORQ_DIR || join(homedir(), '.codorq')
}

/**
 * A missing file means the default, which is on. Any other failure means off: a file that cannot be
 * read says nothing about what the operator chose, and it is reported as its own state so a
 * corrupted file never looks like a deliberate choice.
 */
export function readConversationCaptureSetting(dataDir: string): ConversationCaptureSetting {
  const path = join(dataDir, CONVERSATION_CAPTURE_SETTING_FILE)
  try {
    if (statSync(path).size > MAX_SETTING_BYTES) throw new Error('The file exceeds 4 KiB.')
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { enabled?: unknown; updatedAt?: unknown } | null
    if (typeof stored?.enabled !== 'boolean') throw new Error('"enabled" must be true or false.')
    return { enabled: stored.enabled, ...(typeof stored.updatedAt === 'string' ? { updatedAt: stored.updatedAt } : {}), source: 'file', path }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { enabled: true, source: 'default', path }
    const detail = error instanceof SyntaxError ? 'The file must be valid JSON.' : error instanceof Error ? error.message : 'Check the file.'
    return { enabled: false, source: 'invalid-file', path, error: `The conversation capture setting could not be read, so capture is paused. Save the setting again to repair it. ${detail}` }
  }
}

// Atomic replacement: a hook reading at the same moment sees the complete old or new file.
export function saveConversationCaptureSetting(dataDir: string, enabled: boolean, now: Date = new Date()): ConversationCaptureSetting {
  const path = join(dataDir, CONVERSATION_CAPTURE_SETTING_FILE)
  const updatedAt = now.toISOString()
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify({ enabled, updatedAt }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
  return { enabled, updatedAt, source: 'file', path }
}
