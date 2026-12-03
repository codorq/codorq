import test from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../src/config.js'
import {
  embedSemanticTextAsync,
  type SemanticRuntimeConfig
} from '../src/semantic/provider.js'

function semanticConfig(overrides: Partial<SemanticRuntimeConfig>): SemanticRuntimeConfig {
  return {
    enabled: true,
    provider: 'ollama',
    model: 'test-embed',
    dims: 2,
    minScore: 0.22,
    maxCandidates: 400,
    scoreWeight: 2,
    vectorWeight: 0.7,
    ftsWeight: 0.3,
    commandTimeoutMs: 8000,
    httpTimeoutMs: 8000,
    ...overrides
  }
}

test('ollama semantic provider posts prompt and normalizes returned embedding', async () => {
  const originalFetch = globalThis.fetch
  let capturedUrl = ''
  let capturedBody: unknown
  globalThis.fetch = (async (url, init) => {
    capturedUrl = String(url)
    capturedBody = JSON.parse(String(init?.body || '{}'))
    return new Response(JSON.stringify({ embedding: [3, 4] }), { status: 200 })
  }) as typeof fetch

  try {
    const vector = await embedSemanticTextAsync('vehicle maintenance', semanticConfig({
      provider: 'ollama',
      endpoint: 'http://127.0.0.1:11434/api/embeddings'
    }))

    assert.equal(capturedUrl, 'http://127.0.0.1:11434/api/embeddings')
    assert.deepEqual(capturedBody, { model: 'test-embed', prompt: 'vehicle maintenance' })
    assert.deepEqual(vector, [0.6, 0.8])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('openai-compatible semantic provider parses data[0].embedding', async () => {
  const originalFetch = globalThis.fetch
  let authorization = ''
  globalThis.fetch = (async (_url, init) => {
    authorization = String((init?.headers as Record<string, string>).authorization)
    return new Response(
      JSON.stringify({ data: [{ embedding: [0, 5] }] }),
      { status: 200 }
    )
  }) as typeof fetch

  try {
    const vector = await embedSemanticTextAsync('query', semanticConfig({
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8000/v1/embeddings',
      apiKey: 'test-key'
    }))

    assert.equal(authorization, 'Bearer test-key')
    assert.deepEqual(vector, [0, 1])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('semantic config defaults to real local provider and preserves explicit providers', () => {
  const originalProvider = process.env.CODORQ_SEMANTIC_PROVIDER
  const originalCommand = process.env.CODORQ_SEMANTIC_EMBED_CMD
  const originalModel = process.env.CODORQ_SEMANTIC_MODEL
  try {
    delete process.env.CODORQ_SEMANTIC_PROVIDER
    delete process.env.CODORQ_SEMANTIC_EMBED_CMD
    delete process.env.CODORQ_SEMANTIC_MODEL
    assert.equal(loadConfig().semantic.provider, 'ollama')
    assert.equal(loadConfig().semantic.model, 'nomic-embed-text')

    process.env.CODORQ_SEMANTIC_EMBED_CMD = 'embed-command'
    assert.equal(loadConfig().semantic.provider, 'external-cmd')

    process.env.CODORQ_SEMANTIC_PROVIDER = 'openai-compatible'
    delete process.env.CODORQ_SEMANTIC_MODEL
    const config = loadConfig().semantic
    assert.equal(config.provider, 'openai-compatible')
    assert.equal(config.model, 'text-embedding-3-small')
  } finally {
    restoreEnv('CODORQ_SEMANTIC_PROVIDER', originalProvider)
    restoreEnv('CODORQ_SEMANTIC_EMBED_CMD', originalCommand)
    restoreEnv('CODORQ_SEMANTIC_MODEL', originalModel)
  }
})

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}
