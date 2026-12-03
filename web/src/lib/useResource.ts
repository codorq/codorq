import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getResourceSnapshot,
  scheduleResourceFetch,
  subscribeResource,
  type ResourceFetchOptions,
  type ResourceKey,
  type ResourceSnapshot
} from './resource-cache'

export type UseResourceOptions<T = unknown> = ResourceFetchOptions & {
  enabled?: boolean
  skipInitialFetch?: boolean
  refreshIntervalMs?: number
  isEmpty?: (data: T) => boolean
}

export type UseResourceResult<T> = ResourceSnapshot<T> & {
  status: ResourceStatus
  refresh: () => void
}

export type ResourceStatus = 'loading' | 'empty' | 'ready' | 'error'

export function resourceStatus<T>(
  snapshot: Pick<ResourceSnapshot<T>, 'data' | 'error'>,
  isEmpty: (data: T) => boolean = (data) => Array.isArray(data) && data.length === 0
): ResourceStatus {
  if (snapshot.data === undefined) return snapshot.error ? 'error' : 'loading'
  return isEmpty(snapshot.data) ? 'empty' : 'ready'
}

export function useResource<T>(
  key: ResourceKey,
  fetcher: () => Promise<T>,
  options: UseResourceOptions<T> = {}
): UseResourceResult<T> {
  const enabled = options.enabled ?? true
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  const [snapshot, setSnapshot] = useState<ResourceSnapshot<T>>(() => getResourceSnapshot<T>(key))

  useEffect(() => {
    setSnapshot(getResourceSnapshot<T>(key))
    return subscribeResource(key, () => {
      setSnapshot(getResourceSnapshot<T>(key))
    })
  }, [key])

  const refresh = useCallback(() => {
    if (!enabled) return
    scheduleResourceFetch(key, () => fetcherRef.current(), options)
  }, [enabled, key, options.debounceMs, options.retry, options.retryDelayMs])

  useEffect(() => {
    if (!enabled || options.skipInitialFetch) return
    refresh()
  }, [enabled, options.skipInitialFetch, key, refresh])

  useEffect(() => {
    if (!enabled || !options.refreshIntervalMs) return
    const timer = setInterval(() => {
      scheduleResourceFetch(key, () => fetcherRef.current(), options)
    }, options.refreshIntervalMs)
    return () => clearInterval(timer)
  }, [enabled, key, options.debounceMs, options.refreshIntervalMs, options.retry, options.retryDelayMs])

  return {
    ...snapshot,
    status: resourceStatus(snapshot, options.isEmpty),
    refresh
  }
}
