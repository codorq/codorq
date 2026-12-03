import { IncomingMessage, ServerResponse } from 'node:http'

export const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024

export class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeds the ${limitBytes} byte limit.`)
    this.name = 'PayloadTooLargeError'
  }
}

// Responding while the client is still uploading makes Node close the socket with a
// TCP RST that can discard the in-flight 413 on the client side. Discard the rest of
// the body first (time-bounded so a slow sender cannot hold the connection open),
// then let the caller respond; the response must advertise connection close.
export async function discardRemainingBody(req: IncomingMessage, res: ServerResponse, graceMs = 1000): Promise<void> {
  req.on('error', () => {})
  req.socket?.on('error', () => {})
  res.setHeader('connection', 'close')
  if (req.readableEnded || req.destroyed) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      req.destroy()
      resolve()
    }, graceMs)
    timer.unref()
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    req.once('end', done)
    req.once('close', done)
    req.resume()
  })
}

export async function readBodyWithinLimit(
  req: IncomingMessage,
  limitBytes: number = MAX_JSON_BODY_BYTES
): Promise<Buffer[]> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limitBytes) {
    throw new PayloadTooLargeError(limitBytes)
  }
  // Event-based on purpose: breaking out of `for await (... of req)` destroys the
  // stream and resets the connection before a 413 can be delivered. Pausing instead
  // keeps the socket intact so the caller can drain and respond.
  return await new Promise<Buffer[]>((resolve, reject) => {
    const chunks: Buffer[] = []
    let received = 0
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
    }
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      received += buffer.length
      if (received > limitBytes) {
        cleanup()
        req.pause()
        reject(new PayloadTooLargeError(limitBytes))
        return
      }
      chunks.push(buffer)
    }
    const onEnd = () => {
      cleanup()
      resolve(chunks)
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
  })
}
