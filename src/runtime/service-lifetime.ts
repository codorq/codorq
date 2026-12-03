import { AsyncLocalStorage } from 'node:async_hooks'

export interface ServiceWorkScope {
  run<T>(action: () => Promise<T>): Promise<T>
  own(stop: () => void): () => void
  close(): Promise<void>
}

export interface ServiceLifetime {
  scope(): ServiceWorkScope
  close(): Promise<void>
}

// Lifetime identity carries no actor, credential, namespace or dispatch authority.
// Only descendants of a still-admitted callback can join a closing lifetime.
export function createServiceLifetime(): ServiceLifetime {
  const context = new AsyncLocalStorage<{ active: boolean }>()
  const pending = new Set<Promise<unknown>>()
  const stops = new Set<() => void>()
  let closing: Promise<void> | undefined
  let closed = false
  let failed = false
  let failure: unknown
  const remember = (error: unknown) => {
    if (!failed) failure = error
    failed = true
  }
  const stopAll = (owned: Set<() => void>) => {
    for (const stop of [...owned]) {
      owned.delete(stop)
      stops.delete(stop)
      try { stop() } catch (error) { remember(error) }
    }
  }
  const drain = async (work: Set<Promise<unknown>>) => {
    while (work.size) await Promise.allSettled([...work])
  }
  return {
    scope() {
      const work = new Set<Promise<unknown>>()
      const owned = new Set<() => void>()
      let scopeClosing: Promise<void> | undefined
      let scopeClosed = false
      return {
        run<T>(action: () => Promise<T>): Promise<T> {
          if (closed || scopeClosed || ((closing || scopeClosing) && !context.getStore()?.active)) {
            return Promise.reject(new Error('service_lifetime_closing'))
          }
          const token = { active: true }
          // Preserve the callback's synchronous start while tracking its asynchronous tail.
          const result = context.run(token, async () => action())
          pending.add(result)
          work.add(result)
          const settled = () => {
            token.active = false
            pending.delete(result)
            work.delete(result)
          }
          void result.then(settled, error => {
            if (closing || scopeClosing) remember(error)
            settled()
          })
          return result
        },
        own(stop) {
          if (closing || scopeClosing || closed || scopeClosed) {
            stop()
            return () => undefined
          }
          owned.add(stop)
          stops.add(stop)
          return () => {
            owned.delete(stop)
            stops.delete(stop)
          }
        },
        close: () => scopeClosing ??= Promise.resolve().then(async () => {
          stopAll(owned)
          await drain(work)
          scopeClosed = true
          if (failed) throw new AggregateError([failure], 'service_lifetime_drain_failed')
        })
      }
    },
    close: () => closing ??= Promise.resolve().then(async () => {
      stopAll(stops)
      await drain(pending)
      closed = true
      context.disable()
      if (failed) throw new AggregateError([failure], 'service_lifetime_drain_failed')
    })
  }
}
