import { CoreAuthError } from './types.js'

export function coreAdapterUrl(raw: string): URL {
  let url: URL
  try { url = new URL(raw) } catch { throw new CoreAuthError('authentication_required') }
  if (url.protocol !== 'http:' || !(url.hostname === '127.0.0.1' || url.hostname === '[::1]') || url.username || url.password || url.search || url.hash) throw new CoreAuthError('authentication_required')
  coreAdapterPort(url)
  return url
}

// WHATWG URL normalizes the explicit HTTP default port to an empty string.
export function coreAdapterPort(endpoint: URL): number {
  const port = endpoint.port === '' ? 80 : Number(endpoint.port)
  if (endpoint.protocol !== 'http:' || !Number.isInteger(port) || port < 1 || port > 65535) throw new CoreAuthError('authentication_required')
  return port
}
