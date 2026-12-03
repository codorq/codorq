import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cosineSimilarityNormalized, embedTextLocalHash, vectorNorm } from './localHash.js'

export type SemanticProvider = 'local-hash' | 'external-cmd' | 'ollama' | 'openai-compatible'

export interface SemanticRuntimeConfig {
  enabled: boolean
  provider: SemanticProvider
  model: string
  dims: number
  minScore: number
  maxCandidates: number
  scoreWeight: number
  vectorWeight?: number
  ftsWeight?: number
  embedCommand?: string
  endpoint?: string
  apiKey?: string
  commandTimeoutMs: number
  httpTimeoutMs?: number
}

export function embedSemanticText(text: string, config: SemanticRuntimeConfig): number[] {
  if (config.provider === 'external-cmd') {
    return embedWithExternalCommand(text, config)
  }
  if (config.provider === 'ollama' || config.provider === 'openai-compatible') {
    throw new Error(
      `Semantic provider "${config.provider}" requires async embedding. Use embedSemanticTextAsync.`
    )
  }
  return embedTextLocalHash(text, config.dims)
}

export async function embedSemanticTextAsync(
  text: string,
  config: SemanticRuntimeConfig
): Promise<number[]> {
  if (config.provider === 'ollama' || config.provider === 'openai-compatible') {
    return embedWithHttpProvider(text, config)
  }
  return embedSemanticText(text, config)
}

export function semanticCosine(left: number[], right: number[]): number {
  return cosineSimilarityNormalized(left, right)
}

export function isRealSemanticProvider(provider: SemanticProvider): boolean {
  return provider === 'external-cmd' || provider === 'ollama' || provider === 'openai-compatible'
}

function embedWithExternalCommand(text: string, config: SemanticRuntimeConfig): number[] {
  if (!config.embedCommand) {
    throw new Error(
      'Semantic provider "external-cmd" requires CODORQ_SEMANTIC_EMBED_CMD.'
    )
  }
  const firstTimeout = config.commandTimeoutMs
  const retryTimeout = Math.max(firstTimeout * 4, 20_000)
  let result = runExternalEmbedCommand(text, config.embedCommand, firstTimeout)

  // Cold-starting a local embedding daemon/model can legitimately take longer
  // than steady-state requests. Retry once with a wider budget before failing.
  if (isTimeoutError(result.error) && retryTimeout > firstTimeout) {
    result = runExternalEmbedCommand(text, config.embedCommand, retryTimeout)
  }

  if (result.error) {
    throw new Error(
      `External semantic embed command failed: ${result.error.message}`
    )
  }
  if ((result.status ?? 1) !== 0) {
    const stderr = result.stderr?.trim() || '(no stderr)'
    throw new Error(`External semantic embed command exited non-zero: ${stderr}`)
  }

  const raw = (result.stdout || '').trim()
  const parsed = parseEmbeddingOutput(raw)
  if (!parsed || parsed.length === 0) {
    throw new Error('External semantic embed command did not return a numeric vector.')
  }

  const coerced = coerceDims(parsed, config.dims)
  return normalizeVector(coerced)
}

async function embedWithHttpProvider(text: string, config: SemanticRuntimeConfig): Promise<number[]> {
  const fetchImpl = globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new Error(`Semantic provider "${config.provider}" requires global fetch support.`)
  }

  const endpoint = resolveHttpEndpoint(config)
  const controller = new AbortController()
  const timeoutMs = config.httpTimeoutMs || config.commandTimeoutMs || 20_000
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: buildHttpHeaders(config),
      body: JSON.stringify(buildHttpBody(text, config)),
      signal: controller.signal
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new Error(
        `HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}`
      )
    }
    const parsed = await response.json()
    const vector = parseHttpEmbeddingOutput(parsed)
    if (!vector || vector.length === 0) {
      throw new Error('HTTP semantic provider did not return a numeric vector.')
    }
    return normalizeVector(coerceDims(vector, config.dims))
  } catch (error) {
    if (isAbortError(error)) {
      throw new Error(`HTTP semantic provider timed out after ${timeoutMs}ms.`)
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

function resolveHttpEndpoint(config: SemanticRuntimeConfig): string {
  const configured = config.endpoint?.trim()
  if (configured) return configured
  if (config.provider === 'ollama') return 'http://127.0.0.1:11434/api/embeddings'
  return 'http://127.0.0.1:8000/v1/embeddings'
}

function buildHttpHeaders(config: SemanticRuntimeConfig): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`
  return headers
}

function buildHttpBody(text: string, config: SemanticRuntimeConfig): Record<string, unknown> {
  if (config.provider === 'ollama') {
    return { model: config.model, prompt: text }
  }
  return { model: config.model, input: text }
}

function parseHttpEmbeddingOutput(parsed: unknown): number[] | null {
  if (Array.isArray(parsed)) return asNumericVector(parsed)
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as {
    embedding?: unknown[]
    embeddings?: unknown[][]
    data?: Array<{ embedding?: unknown[] }>
  }
  if (Array.isArray(obj.embedding)) return asNumericVector(obj.embedding)
  if (Array.isArray(obj.embeddings?.[0])) return asNumericVector(obj.embeddings[0])
  if (Array.isArray(obj.data?.[0]?.embedding)) return asNumericVector(obj.data[0].embedding)
  return null
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

// Prefer zsh (macOS default; login shell picks up operator PATH for embed CLIs),
// but fall back to POSIX sh on hosts without zsh (e.g. Linux CI runners).
const EMBED_SHELL = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'

function runExternalEmbedCommand(text: string, command: string, timeout: number) {
  return spawnSync(EMBED_SHELL, ['-lc', command], {
    encoding: 'utf-8',
    input: text,
    maxBuffer: 10 * 1024 * 1024,
    timeout
  })
}

function isTimeoutError(error: Error | undefined): boolean {
  if (!error) return false
  const maybeCode = (error as Error & { code?: unknown }).code
  return maybeCode === 'ETIMEDOUT' || error.message.includes('ETIMEDOUT')
}

function parseEmbeddingOutput(raw: string): number[] | null {
  if (!raw) return null
  const candidates = [raw, ...raw.split(/\r?\n/g).map((line) => line.trim()).filter(Boolean)]
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]
    try {
      const parsed = JSON.parse(candidate)
      if (Array.isArray(parsed)) return asNumericVector(parsed)
      if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { embedding?: unknown[] }).embedding)
      ) {
        return asNumericVector((parsed as { embedding: unknown[] }).embedding)
      }
    } catch {
      // Continue scanning candidate lines.
    }
  }
  return null
}

function asNumericVector(values: unknown[]): number[] | null {
  const out: number[] = []
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    out.push(value)
  }
  return out
}

function coerceDims(input: number[], dims: number): number[] {
  if (input.length === dims) return input
  if (input.length > dims) return input.slice(0, dims)
  const out = [...input]
  while (out.length < dims) out.push(0)
  return out
}

function normalizeVector(input: number[]): number[] {
  const norm = vectorNorm(input)
  if (norm === 0) return input
  return input.map((value) => value / norm)
}
