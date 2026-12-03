import { isLoopbackHost } from './http-bind-safety.js'

/**
 * Browser-origin bounding for the unauthenticated HTTP control plane (task 303921c8, finding
 * 9e8cdfbf).
 *
 * Binding to loopback keeps remote network peers out, but it is not a boundary against the
 * operator's own browser: any page they visit while the cockpit runs can POST to it. A cross-origin
 * `fetch` with `Content-Type: text/plain`, or an HTML form post, is a CORS *simple* request — no
 * preflight is sent, so the absence of CORS response headers stops the attacker reading the reply
 * but not the write itself.
 *
 * Two cheap checks close that path without inventing an authentication design:
 *
 * 1. A mutating request must declare `application/json`. That is not a simple content type, so the
 *    browser must preflight it, and the preflight fails on the missing CORS headers.
 * 2. If the request carries an `Origin` at all, it must be a loopback origin. Same-origin cockpit
 *    calls satisfy this; a page served from anywhere else does not.
 *
 * Neither check is authentication, and neither is claimed to be. They remove the no-preflight
 * write path; anything reaching a handler is still fully trusted.
 */

export const MUTATING_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export const UNSUPPORTED_MEDIA_TYPE_MESSAGE =
  'Mutating Codorq API requests must use Content-Type: application/json. ' +
  'This blocks cross-origin form and text/plain posts that browsers send without a preflight; it is not authentication.'

export const FORBIDDEN_ORIGIN_MESSAGE =
  'Refusing a mutating Codorq API request from a non-loopback browser origin. ' +
  'The HTTP control plane is unauthenticated and supported only for loopback use; it is not authentication.'

export type HttpRequestRejection =
  | { status: 415; error: string }
  | { status: 403; error: string }

function isJsonContentType(rawContentType: string | undefined): boolean {
  if (!rawContentType) return false
  // Strip parameters such as `; charset=utf-8` before comparing.
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase()
  if (!mediaType) return false
  return mediaType === 'application/json' || mediaType.endsWith('+json')
}

/** Loopback origins are the cockpit talking to itself; everything else is another site. */
export function isLoopbackOrigin(origin: string): boolean {
  const value = origin.trim()
  if (!value || value === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return isLoopbackHost(parsed.hostname)
}

/**
 * Returns the rejection a mutating request should receive, or null when it may proceed.
 * Non-mutating methods are never rejected: they are already unable to write.
 */
export function classifyHttpRequestSafety(input: {
  method: string
  headers: { origin?: string | string[]; 'content-type'?: string | string[] }
}): HttpRequestRejection | null {
  const method = (input.method || 'GET').toUpperCase()
  if (!MUTATING_HTTP_METHODS.has(method)) return null

  const readHeader = (value: string | string[] | undefined): string | undefined =>
    Array.isArray(value) ? value[0] : value

  const origin = readHeader(input.headers.origin)
  if (origin && !isLoopbackOrigin(origin)) {
    return { status: 403, error: FORBIDDEN_ORIGIN_MESSAGE }
  }

  if (!isJsonContentType(readHeader(input.headers['content-type']))) {
    return { status: 415, error: UNSUPPORTED_MEDIA_TYPE_MESSAGE }
  }

  return null
}

export const MCP_FORBIDDEN_ORIGIN_MESSAGE =
  'Refusing an MCP HTTP request from a non-loopback browser origin. ' +
  'Codorq is a localhost-only runtime; this is origin validation, not authentication.'

/**
 * Origin validation for the MCP Streamable HTTP edge (task 303921c8, finding 1537ef76).
 *
 * The absence of CORS response headers is NOT a DNS-rebinding control: an attacker-controlled
 * hostname can resolve to loopback, and the pre-session `initialize`/probe path accepts request
 * shapes a browser sends without any preflight. The Streamable HTTP transport therefore requires
 * the server to validate Origin itself, which this does.
 *
 * Deliberately narrower than the cockpit guard: it checks ONLY Origin, so a header-only GET or a
 * protocol-valid session DELETE with no body stays compatible, and a non-browser client that sends
 * no Origin at all is unaffected.
 */
export function classifyMcpOriginSafety(input: {
  headers: { origin?: string | string[] }
}): HttpRequestRejection | null {
  const raw = input.headers.origin
  const origin = Array.isArray(raw) ? raw[0] : raw
  if (!origin) return null
  if (isLoopbackOrigin(origin)) return null
  return { status: 403, error: MCP_FORBIDDEN_ORIGIN_MESSAGE }
}
