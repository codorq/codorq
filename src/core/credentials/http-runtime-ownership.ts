import { CoreAuthError } from './types.js'

export async function connectOwnedCoreSdk<T>(server: { connect(transport: T): Promise<unknown>; close(): Promise<unknown> }, transport: T): Promise<void> {
  try { await server.connect(transport) } catch (error) {
    try { await server.close() } catch { /* Preserve original connect failure. */ }
    throw error
  }
}

// No asynchronous gap between the closing check and publication. A session
// factory already in flight at shutdown closes its late SDK instead of adopting.
export async function publishOwnedCoreSession<T>(isClosing: () => boolean, sdk: { close(): Promise<void> }, publish: () => T): Promise<T> {
  if (isClosing()) {
    try { await sdk.close() } finally { throw new CoreAuthError('authentication_required') }
  }
  return publish()
}

export interface CoreHttpOwnershipPorts {
  listen(): Promise<void>
  stopAccept(): Promise<void>
  closeConnections(): void
  onError(handler: () => void): void
  startSweep(tick: () => void): () => void
  sweep(): Promise<void>
  shutdown(): Promise<void>
  failed(): void
}

// Pure listener lifetime owner. Pool/network/query work is not timed out or
// cancelled here; no retry/rebind. Actual server/timer capabilities are injected.
export async function ownCoreHttpRuntime(ports: CoreHttpOwnershipPorts): Promise<{ close(): Promise<void> }> {
  let started = false, fault = false, notified = false
  let stopSweep = () => {}
  let sweepRun: Promise<void> | undefined
  let closing: Promise<void> | undefined
  const failed = () => {
    if (notified) return
    notified = true
    try { ports.failed() } catch { /* Fixed diagnostic cannot reopen admission. */ }
  }
  const close = (): Promise<void> => closing ??= (async () => {
    let cleanupError = false
    try { stopSweep() } catch { cleanupError = true }
    // Start stop-accept synchronously before awaiting a sweep or host shutdown.
    let stopError = false
    let stopped: Promise<void>
    try { stopped = ports.stopAccept().catch(() => { stopError = true }) }
    catch { stopError = true; stopped = Promise.resolve() }
    try {
      await sweepRun
      await ports.shutdown()
    } catch { cleanupError = true }
    finally {
      try { ports.closeConnections() } catch { cleanupError = true }
      await stopped
    }
    if (stopError || cleanupError) throw new Error('core_http_runtime_close_unverified')
  })()
  ports.onError(() => {
    fault = true
    if (started) {
      // Notify the up owner synchronously, so a failure in the listen/add window
      // closes startup before READY can be published. Close remains idempotent.
      failed()
      void close().catch(() => undefined)
    }
  })
  try {
    await ports.listen()
    if (fault) throw new Error('core_http_runtime_start_unverified')
    started = true
    stopSweep = ports.startSweep(() => {
      if (closing || sweepRun) return
      sweepRun = Promise.resolve().then(() => ports.sweep()).catch(() => undefined).finally(() => { sweepRun = undefined })
    })
    return { close }
  } catch {
    try { await close() } catch { /* Startup remains refused. */ }
    throw new Error('core_http_runtime_start_unverified')
  }
}
