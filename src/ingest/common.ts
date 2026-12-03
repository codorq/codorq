import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { basename, extname, join } from 'node:path'

export interface IngestMessage {
  role: string
  content: string
  timestamp: string
}

export interface IngestSession {
  id: string
  agent: string
  projectPath?: string
  title?: string
  messages: IngestMessage[]
}

export function walkJsonlFiles(rootPath: string, limit = 200): string[] {
  return walkNamedFiles(rootPath, '.jsonl', limit)
}

export function walkNamedFiles(rootPath: string, suffix: string, limit = 200): string[] {
  const out: string[] = []
  if (!existsSync(rootPath)) return out

  function visit(path: string): void {
    if (out.length >= limit) return
    const stat = statSync(path)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) {
        if (out.length >= limit) return
        visit(join(path, entry))
      }
      return
    }
    if (stat.isFile() && (suffix.startsWith('.') ? extname(path) === suffix : basename(path) === suffix)) {
      out.push(path)
    }
  }

  visit(rootPath)
  return out
}

export function parseJsonl(path: string): unknown[] {
  const content = readFileSync(path, 'utf-8')
  const lines = content.split('\n').map((line) => line.trim()).filter(Boolean)
  const parsed: unknown[] = []
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line))
    } catch {
      continue
    }
  }
  return parsed
}

export function inferSessionId(filePath: string): string {
  const name = basename(filePath, '.jsonl')
  if (name.length > 0) return name
  return `session-${Date.now()}`
}

export function toText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts = value.map((v) => toText(v)).filter(Boolean)
    return parts.join('\n')
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (typeof rec.text === 'string') return rec.text
    if (typeof rec.content === 'string') return rec.content
    if (Array.isArray(rec.content)) return toText(rec.content)
    if (rec.message) return toText(rec.message)
  }
  return ''
}

export function nowIso(): string {
  return new Date().toISOString()
}
