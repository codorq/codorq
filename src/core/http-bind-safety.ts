export const REMOTE_BIND_WARNING =
  'Codorq HTTP endpoints have no authentication or authorization, and no permissive CORS layer. ' +
  'The narrow Origin and request-shape guards on the cockpit and MCP bound what a browser page can do; they are not authentication ' +
  'and they do not restrict a non-browser client. A non-loopback bind exposes the MCP control plane and operator cockpit to every ' +
  'client that can reach the port.'

export function isLoopbackHost(host: string) {
  const normalized = host.trim().toLowerCase()
  if (normalized === 'localhost' || normalized === 'localhost.') return true
  if (normalized === '::1' || normalized === '[::1]') return true

  if (!/^127(?:\.\d{1,3}){3}$/.test(normalized)) return false
  return normalized
    .split('.')
    .every(part => Number(part) >= 0 && Number(part) <= 255)
}

export function assertSafeHttpBind(input: {
  host: string
  allowRemoteWithoutAuthentication?: boolean
  warn?: (message: string) => void
}) {
  if (isLoopbackHost(input.host)) return

  if (!input.allowRemoteWithoutAuthentication) {
    throw new Error(
      `Refusing non-loopback HTTP bind ${JSON.stringify(input.host)}. ${REMOTE_BIND_WARNING} ` +
      'Codorq supports localhost use only: reverse-proxy, public-network, shared-team and multi-user deployments are unsupported, ' +
      'and putting a proxy in front of it does not make one supported. Keep --host on 127.0.0.1/localhost. SSH port forwarding is ' +
      'fine because the browser and the service both stay loopback-local. Pass --allow-remote-without-authentication only when you ' +
      'explicitly accept this exposure.'
    )
  }

  const warn = input.warn ?? console.warn
  warn(`[codorq][warn] UNSAFE REMOTE BIND: ${REMOTE_BIND_WARNING}`)
}
