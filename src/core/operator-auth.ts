import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

export const OPERATOR_SESSION_COOKIE = 'codorq_operator_session'
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000
const OPERATOR_ENV_KEYS = ['CODORQ_OPERATOR_TOKEN', 'CODORQ_OPERATOR_TOKEN_HASH'] as const

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function parseSha256Hex(hex: string): Buffer | null {
  const normalized = hex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(normalized)) return null
  return Buffer.from(normalized, 'hex')
}

export function stripOperatorControlEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env }
  for (const key of OPERATOR_ENV_KEYS) {
    delete cleaned[key]
  }
  return cleaned
}

function parseCookies(cookieHeader: string | undefined): Map<string, string> {
  const map = new Map<string, string>()
  if (!cookieHeader) return map
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name && value) map.set(name, value)
  }
  return map
}

export class OperatorSessionStore {
  private readonly sessions = new Map<string, number>()

  issueSession(ttlMs = DEFAULT_SESSION_TTL_MS): string {
    this.prune()
    const sessionId = randomBytes(32).toString('hex')
    this.sessions.set(sessionId, Date.now() + ttlMs)
    return sessionId
  }

  verifyCookieHeader(cookieHeader: string | undefined): boolean {
    const sessionId = parseCookies(cookieHeader).get(OPERATOR_SESSION_COOKIE)
    if (!sessionId) return false
    const expiresAt = this.sessions.get(sessionId)
    if (!expiresAt) return false
    if (expiresAt <= Date.now()) {
      this.sessions.delete(sessionId)
      return false
    }
    return true
  }

  revokeCookieHeader(cookieHeader: string | undefined): void {
    const sessionId = parseCookies(cookieHeader).get(OPERATOR_SESSION_COOKIE)
    if (sessionId) this.sessions.delete(sessionId)
  }

  private prune(): void {
    const now = Date.now()
    for (const [id, exp] of this.sessions.entries()) {
      if (exp <= now) this.sessions.delete(id)
    }
  }
}

export function extractOperatorTokenFromRequest(req: IncomingMessage): string | undefined {
  const headerToken = req.headers['x-operator-token']
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim()
  const authHeader = req.headers.authorization
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i)
    if (match?.[1]?.trim()) return match[1].trim()
  }
  return undefined
}

export interface OperatorControlAuth {
  readonly configured: boolean
  readonly sessions: OperatorSessionStore
  verifyToken: (candidate: string | undefined) => boolean
  verifyRequest: (req: IncomingMessage) => boolean
}

export function createOperatorControlAuth(options: { secret?: string } = {}): OperatorControlAuth {
  const sessions = new OperatorSessionStore()
  const explicit = options.secret?.trim()
  const envHash = process.env.CODORQ_OPERATOR_TOKEN_HASH?.trim()
  const digest = explicit ? sha256Digest(explicit) : (envHash ? parseSha256Hex(envHash) : null)

  const verifyToken = (candidate: string | undefined): boolean => {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
    if (!digest || !trimmed) return false
    return timingSafeEqual(digest, sha256Digest(trimmed))
  }

  const verifyRequest = (req: IncomingMessage): boolean => {
    if (sessions.verifyCookieHeader(req.headers.cookie)) return true
    return verifyToken(extractOperatorTokenFromRequest(req))
  }

  return { configured: digest !== null, sessions, verifyToken, verifyRequest }
}
