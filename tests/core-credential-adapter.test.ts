import { CORE_HTTP_AUTH_MODE } from '../src/core/credentials/types.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { bridgeCoreTransports, coreAdapterUrl, createPrivateCoreFetch, startCoreStdioHttpAdapter } from '../src/core/credentials/stdio-http-adapter.js'
import { readPrivateCredential, writePrivateCredential } from '../src/core/credentials/private-files.js'

function fixture(lease?: { transportId: string; bindingGeneration: number }) {
  const directory = mkdtempSync(join(tmpdir(), 'core-adapter-owned-'))
  chmodSync(directory, 0o700)
  const file = join(directory, 'credential.json')
  const credential = { state: 'active', credentialId: 'synthetic-public-id', secret: 'D'.repeat(43), expiresAt: Date.now() + 60_000, serverUrl: 'http://127.0.0.1:8787/mcp', lease }
  writePrivateCredential(file, credential)
  return { file, credential, close: () => { chmodSync(file, 0o600); unlinkSync(file); rmdirSync(directory) } }
}

test('host adapter permits only one literal loopback endpoint without URL secrets or redirects', () => {
  assert.equal(coreAdapterUrl('http://127.0.0.1:8787/mcp').host, '127.0.0.1:8787')
  for (const url of ['https://127.0.0.1/mcp', 'http://localhost/mcp', 'http://remote.invalid/mcp', 'http://user:pass@127.0.0.1/mcp', 'http://127.0.0.1/mcp?token=x', 'http://127.0.0.1/mcp#fragment']) assert.throws(() => coreAdapterUrl(url), /authentication_required/)
})

test('host fetch owns Authorization and generation headers; secrets never enter JSON-RPC bodies', async () => {
  const f = fixture()
  try {
    let calls = 0
    const privateFetch = createPrivateCoreFetch(f.file, (async (_url, init) => {
      calls++
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('authorization'), `Bearer ${f.credential.secret}`)
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      assert.equal(String(init?.body).includes(f.credential.secret), false)
      assert.equal(headers.get('x-codorq-binding-generation'), calls === 1 ? '0' : '1')
      return new Response('{}', { status: 200, headers: { 'x-codorq-auth-mode': CORE_HTTP_AUTH_MODE, 'mcp-session-id': 'transport-one', 'x-codorq-binding-generation': '1' } })
    }) as typeof fetch)
    await privateFetch(f.credential.serverUrl, { method: 'POST', body: '{"method":"initialize"}' })
    assert.deepEqual((readPrivateCredential(f.file) as any).lease, { transportId: 'transport-one', bindingGeneration: 1 })
    await privateFetch(f.credential.serverUrl, { method: 'POST', headers: { 'mcp-session-id': 'transport-one' }, body: '{"method":"tools/list"}' })
    assert.equal(calls, 2)
  } finally { f.close() }
})

test('redirects and endpoint/credential confusion stop further requests before forwarding credentials', async () => {
  const f = fixture()
  try {
    let calls = 0
    const privateFetch = createPrivateCoreFetch(f.file, (async () => { calls++; return new Response('', { status: 303, headers: { location: 'http://remote.invalid' } }) }) as typeof fetch)
    await assert.rejects(privateFetch(f.credential.serverUrl), /authentication_required/)
    await assert.rejects(privateFetch(f.credential.serverUrl), /authentication_required/)
    assert.equal(calls, 1)
    const other = createPrivateCoreFetch(f.file, (async () => { calls++; return new Response('{}') }) as typeof fetch)
    await assert.rejects(other('http://127.0.0.1:8787/another-path'), /authentication_required/)
    assert.equal(calls, 1)
  } finally { f.close() }
})

test('legacy endpoints that ignore Authorization cannot downgrade the private adapter or disclose their payload', async () => {
  const f = fixture()
  try {
    let calls = 0
    const privateFetch = createPrivateCoreFetch(f.file, (async () => {
      calls++
      return new Response('legacy private fixture must not reach the model', { status: 200 })
    }) as typeof fetch)
    await assert.rejects(privateFetch(f.credential.serverUrl), /authentication_required/)
    await assert.rejects(privateFetch(f.credential.serverUrl), /authentication_required/)
    assert.equal(calls, 1)
    assert.equal((readPrivateCredential(f.file) as any).lease, undefined)
  } finally { f.close() }
})

test('late old response cannot overwrite a newer private transport generation', async () => {
  const f = fixture({ transportId: 'old', bindingGeneration: 1 })
  try {
    let respond!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { respond = resolve })
    const privateFetch = createPrivateCoreFetch(f.file, (async () => pending) as typeof fetch)
    const request = privateFetch(f.credential.serverUrl, { headers: { 'mcp-session-id': 'old' } })
    writePrivateCredential(f.file, { ...f.credential, lease: { transportId: 'new', bindingGeneration: 2 } })
    respond(new Response('{}', { status: 200, headers: { 'x-codorq-auth-mode': CORE_HTTP_AUTH_MODE, 'mcp-session-id': 'old', 'x-codorq-binding-generation': '1' } }))
    await assert.rejects(request, /authentication_required/)
    assert.deepEqual((readPrivateCredential(f.file) as any).lease, { transportId: 'new', bindingGeneration: 2 })
  } finally { f.close() }
})

function transport() {
  const sent: unknown[] = []
  let closed = 0
  const value: Transport = { start: async () => undefined, send: async message => { sent.push(message) }, close: async () => { closed++; value.onclose?.() } }
  return { value, sent, closed: () => closed }
}

test('stdio bridge preserves named messages and closes each owned transport once without provider/process cleanup', async () => {
  const down = transport()
  const up = transport()
  const bridge = await bridgeCoreTransports(down.value, up.value, () => { throw new Error('unexpected failure') })
  down.value.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  up.value.onmessage?.({ jsonrpc: '2.0', id: 1, result: { tools: [] } })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(up.sent.length, 1)
  assert.equal(down.sent.length, 1)
  await bridge.close()
  assert.equal(up.closed(), 1)
  assert.equal(down.closed(), 1)
  down.value.onmessage?.({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(up.sent.length, 1)
})

test('SDK/fetch errors are not forwarded to the model and dark adapter never opens a native connection', async () => {
  const down = transport()
  const up = transport()
  up.value.send = async () => { throw new Error('synthetic private header failure') }
  let failures = 0
  const bridge = await bridgeCoreTransports(down.value, up.value, () => { failures++ })
  down.value.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(failures, 1)
  assert.deepEqual(down.sent, [])
  await bridge.close()
  assert.equal(up.closed(), 1)
  assert.equal(down.closed(), 1)
  await assert.rejects(startCoreStdioHttpAdapter('/not-a-real-credential'), /credential_feature_incomplete/)
})
