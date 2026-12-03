/** Strict opt-in loop provider. Legacy semantic adapters/coerceDims remain unchanged. */
export interface LoopEmbeddingConfig {
  endpoint: string
  model: string
  nativeDims: number
  timeoutMs: number
}
export function assertLoopVector(value: unknown, dims: number): asserts value is number[] {
  if (!Number.isInteger(dims) || dims < 1 || dims > 16000 || !Array.isArray(value) || value.length !== dims ||
    !value.every(n => typeof n === 'number' && Number.isFinite(n)) || !value.some(n => n !== 0)) {
    throw new Error('MEMORY_LOOP_VECTOR_DIMENSION_OR_VALUE')
  }
}
/** No pulls/retry/fallback, no dimension request/coercion, no vector normalization. */
export async function embedLoopOllama(text: string, config: LoopEmbeddingConfig, fetchImpl: typeof fetch = globalThis.fetch): Promise<number[]> {
  const endpoint = new URL(config.endpoint)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/api/embed' || endpoint.username || endpoint.password ||
    endpoint.search || endpoint.hash || !config.model || !Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0 ||
    !Number.isInteger(config.nativeDims) || config.nativeDims < 1 || config.nativeDims > 16000) {
    throw new Error('MEMORY_LOOP_EMBED_CONFIG')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const response = await fetchImpl(endpoint.toString(), {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: config.model, input: text, truncate: false }), signal: controller.signal
    })
    if (!response.ok) throw new Error(`MEMORY_LOOP_EMBED_HTTP_${response.status}`)
    const data = await response.json() as { model?: unknown; embeddings?: unknown }
    if (!data || data.model !== config.model || !Array.isArray(data.embeddings) || data.embeddings.length !== 1) {
      throw new Error('MEMORY_LOOP_EMBED_RESPONSE')
    }
    const vector = data.embeddings[0]
    assertLoopVector(vector, config.nativeDims)
    return vector
  } finally { clearTimeout(timer) }
}
