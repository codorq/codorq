/** Node IPC paths may be truncated by the native Unix socket implementation.
 * Validate the exact UTF-8 address before any filesystem cleanup, bind or connect.
 * Node documents 103 bytes on macOS and 107 on Linux (excluding the terminator).
 * Other Unix platforms use a conservative application ceiling, not a native-size claim.
 */
export function validateChannelSocketAddress(socketPath: string, platform: NodeJS.Platform = process.platform): void {
  // Windows IPC uses named pipes, not sockaddr_un; leave its native validation unchanged.
  if (platform === 'win32') return
  const maxBytes = platform === 'linux' ? 107 : 103
  const actualBytes = Buffer.byteLength(socketPath, 'utf8')
  if (actualBytes <= maxBytes) return
  throw new ChannelSocketAddressError(socketPath, actualBytes, maxBytes, platform)
}

export class ChannelSocketAddressError extends Error {
  readonly code = 'CODORQ_CHANNEL_SOCKET_ADDRESS_TOO_LONG'

  constructor(
    readonly socketPath: string,
    readonly actualBytes: number,
    readonly maxBytes: number,
    readonly platform: NodeJS.Platform
  ) {
    super(`Channel socket address is ${actualBytes} UTF-8 bytes; limit ${maxBytes} on ${platform}. Choose a shorter explicit socket path consistently for the runtime and clients. No endpoint was opened or substituted.`)
    this.name = 'ChannelSocketAddressError'
  }
}
