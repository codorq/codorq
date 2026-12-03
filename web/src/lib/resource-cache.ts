export type ResourceKey = string

export type ResourceSnapshot<T> = {
  data: T | undefined
  error: Error | null
  /** The last failure, kept while a later refresh is in flight and cleared only by a success. */
  lastError: Error | null
  lastErrorAt: string
  lastErrorRequestedAt?: string
  isLoading: boolean
  isFetching: boolean
  updatedAt: string
  requestedAt?: string
}

export type ResourceFetchOptions = {
  debounceMs?: number
  retry?: number
  retryDelayMs?: number
}

type ResourceEntry<T = unknown> = {
  data?: T
  error: Error | null
  lastError: Error | null
  lastErrorAt: string
  lastErrorRequestedAt: string
  promise: Promise<T> | null
  timer: ReturnType<typeof setTimeout> | null
  subscribers: Set<() => void>
  updatedAt: string
  requestedAt: string
}

const entries = new Map<ResourceKey, ResourceEntry>()

function emptyEntry<T>(): ResourceEntry<T> {
  return {
    error: null,
    lastError: null,
    lastErrorAt: '',
    lastErrorRequestedAt: '',
    promise: null,
    timer: null,
    subscribers: new Set(),
    updatedAt: '',
    requestedAt: ''
  }
}

function getEntry<T>(key: ResourceKey): ResourceEntry<T> {
  const existing = entries.get(key)
  if (existing) return existing as ResourceEntry<T>
  const entry = emptyEntry<T>()
  entries.set(key, entry)
  return entry
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function isTerminalRequestError(error: unknown): boolean {
  return error instanceof Error && error.name === 'RuntimeTimeoutError'
}

function notify(entry: ResourceEntry): void {
  for (const subscriber of entry.subscribers) subscriber()
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function getResourceSnapshot<T>(key: ResourceKey): ResourceSnapshot<T> {
  const entry = getEntry<T>(key)
  return {
    data: entry.data,
    error: entry.error,
    lastError: entry.lastError,
    lastErrorAt: entry.lastErrorAt,
    lastErrorRequestedAt: entry.lastErrorRequestedAt,
    isLoading: entry.data === undefined && Boolean(entry.promise),
    isFetching: Boolean(entry.promise),
    updatedAt: entry.updatedAt,
    requestedAt: entry.requestedAt
  }
}

export function subscribeResource(key: ResourceKey, subscriber: () => void): () => void {
  const entry = getEntry(key)
  entry.subscribers.add(subscriber)
  return () => {
    entry.subscribers.delete(subscriber)
  }
}

export function fetchResource<T>(
  key: ResourceKey,
  fetcher: () => Promise<T>,
  options: ResourceFetchOptions = {}
): Promise<T> {
  const entry = getEntry<T>(key)
  if (entry.promise) return entry.promise

  const retry = options.retry ?? 1
  const retryDelayMs = options.retryDelayMs ?? 350
  const requestStartedAt = new Date().toISOString()
  entry.error = null

  const run = async (attempt = 0): Promise<T> => {
    try {
      return await fetcher()
    } catch (error) {
      if (attempt < retry && !isTerminalRequestError(error)) {
        await delay(retryDelayMs * (attempt + 1))
        return run(attempt + 1)
      }
      throw error
    }
  }

  entry.promise = run()
    .then((data) => {
      entry.data = data
      entry.error = null
      entry.lastError = null
      entry.lastErrorAt = ''
      entry.lastErrorRequestedAt = ''
      entry.updatedAt = new Date().toISOString()
      entry.requestedAt = requestStartedAt
      return data
    })
    .catch((error) => {
      entry.error = toError(error)
      entry.lastError = entry.error
      entry.lastErrorAt = new Date().toISOString()
      entry.lastErrorRequestedAt = requestStartedAt
      throw entry.error
    })
    .finally(() => {
      entry.promise = null
      notify(entry)
    })

  notify(entry)
  return entry.promise
}

export function scheduleResourceFetch<T>(
  key: ResourceKey,
  fetcher: () => Promise<T>,
  options: ResourceFetchOptions = {}
): void {
  const entry = getEntry<T>(key)
  if (entry.timer) clearTimeout(entry.timer)
  const debounceMs = options.debounceMs ?? 0
  entry.timer = setTimeout(() => {
    entry.timer = null
    void fetchResource(key, fetcher, options).catch(() => undefined)
  }, debounceMs)
}

export function clearResource(key: ResourceKey): void {
  const entry = entries.get(key)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  entries.delete(key)
}

export function clearAllResources(): void {
  for (const entry of entries.values()) {
    if (entry.timer) clearTimeout(entry.timer)
  }
  entries.clear()
}
