// Capability-injected lifetime owner: no process exit, timeout, signals or I/O here.
export function createRuntimeShutdown(ports: {
  stopTelemetry(): void
  closeChannel(): void | Promise<void>
  closeWeb(): void | Promise<void>
  closeMcp(): void | Promise<void>
  closeCoreHttp?: () => void | Promise<void>
  closeService(): void | Promise<void>
  closeDatabase(): void | Promise<void>
}): () => Promise<void> {
  let closing: Promise<void> | undefined
  return () => closing ??= Promise.resolve().then(async () => {
    const closePeers: Array<Promise<void>> = [
      Promise.resolve().then(() => ports.stopTelemetry()),
      Promise.resolve().then(() => ports.closeChannel()),
      Promise.resolve().then(() => ports.closeWeb()),
      Promise.resolve().then(() => ports.closeMcp())
    ]
    if (ports.closeCoreHttp) {
      const closeCoreHttp = ports.closeCoreHttp
      closePeers.push(Promise.resolve().then(() => closeCoreHttp()))
    }
    const results = await Promise.allSettled(closePeers)
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    // Request/channel producers must finish before the final service drain;
    // otherwise their last callbacks could enqueue work after close returned.
    try { await ports.closeService() } catch (reason) { failures.push({ status: 'rejected', reason }) }
    // An unverified listener/service drain must not close storage beneath a writer.
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'runtime_shutdown_incomplete')
    await ports.closeDatabase()
  })
}

export interface ShutdownSignals {
  on(signal: 'SIGINT' | 'SIGTERM', handler: () => void): unknown
  off(signal: 'SIGINT' | 'SIGTERM', handler: () => void): unknown
}

export function installShutdownSignals(
  signals: ShutdownSignals,
  close: () => Promise<void>,
  failed: (error: unknown) => void,
  hold: () => () => void = () => () => undefined
): () => void {
  let closing: Promise<void> | undefined
  const handler = () => {
    if (!closing) closing = Promise.resolve().then(async () => {
      const release = hold()
      try { await close() } catch (error) { failed(error) }
      finally { release() }
    })
  }
  // Keep both handlers installed throughout cleanup. A second signal is not a
  // default-action exit that can interrupt pending writes or duplicate cleanup.
  signals.on('SIGINT', handler)
  signals.on('SIGTERM', handler)
  return () => {
    signals.off('SIGINT', handler)
    signals.off('SIGTERM', handler)
  }
}

/** Stop admitting new asynchronous callbacks and await every admitted callback. */
export function createAsyncDrain() {
  let stopped = false
  const pending = new Set<Promise<unknown>>()
  return {
    run<T>(action: () => Promise<T>): Promise<T> {
      if (stopped) return Promise.reject(new Error('runtime_closing'))
      const result = Promise.resolve().then(action)
      pending.add(result)
      void result.then(() => pending.delete(result), () => pending.delete(result))
      return result
    },
    async close(): Promise<void> {
      stopped = true
      while (pending.size) await Promise.allSettled([...pending])
    }
  }
}

export function createDrainedClose(
  drain: { close(): Promise<void> },
  close: () => Promise<void>
): () => Promise<void> {
  let closing: Promise<void> | undefined
  return () => closing ??= Promise.resolve().then(async () => {
    await drain.close()
    await close()
  })
}
