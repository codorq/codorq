import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { MemoryDb } from '../src/db/index.js'
import { startWebServer } from '../src/web/server.js'
import { partialMemoryConfig } from './support/memory-db.js'
import {
  classifyHttpRequestSafety,
  isLoopbackOrigin,
  FORBIDDEN_ORIGIN_MESSAGE,
  UNSUPPORTED_MEDIA_TYPE_MESSAGE
} from '../src/core/http-request-safety.js'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('reads are never rejected; only mutating methods are bounded', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.equal(classifyHttpRequestSafety({ method, headers: {} }), null, `${method} must pass through`)
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const rejection = classifyHttpRequestSafety({ method, headers: {} })
    assert.equal(rejection?.status, 415, `${method} without a JSON content type must be refused`)
  }
})

test('a mutating request must declare JSON, which is what forces a browser preflight', () => {
  const allowed = ['application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON', 'application/merge-patch+json']
  for (const contentType of allowed) {
    assert.equal(classifyHttpRequestSafety({ method: 'POST', headers: { 'content-type': contentType } }), null, contentType)
  }

  // These three are exactly the CORS "simple" content types a cross-origin page can send with no
  // preflight, which is how a write reached a handler before this guard existed.
  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    const rejection = classifyHttpRequestSafety({ method: 'POST', headers: { 'content-type': contentType } })
    assert.equal(rejection?.status, 415, contentType)
    assert.equal(rejection?.error, UNSUPPORTED_MEDIA_TYPE_MESSAGE)
  }
})

test('a mutating request carrying a non-loopback Origin is refused outright', () => {
  const rejection = classifyHttpRequestSafety({
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' }
  })
  assert.equal(rejection?.status, 403)
  assert.equal(rejection?.error, FORBIDDEN_ORIGIN_MESSAGE)

  // The cockpit talking to itself must keep working.
  for (const origin of ['http://127.0.0.1:4173', 'http://localhost:4173', 'http://[::1]:4173', 'https://127.0.0.1:4173']) {
    assert.equal(
      classifyHttpRequestSafety({ method: 'POST', headers: { origin, 'content-type': 'application/json' } }),
      null,
      origin
    )
  }
})

test('isLoopbackOrigin refuses opaque, malformed and non-http origins', () => {
  assert.equal(isLoopbackOrigin('null'), false, 'a sandboxed page sends Origin: null')
  assert.equal(isLoopbackOrigin(''), false)
  assert.equal(isLoopbackOrigin('not a url'), false)
  assert.equal(isLoopbackOrigin('file://'), false)
  assert.equal(isLoopbackOrigin('http://127.0.0.1.evil.example'), false, 'a lookalike host is not loopback')
  assert.equal(isLoopbackOrigin('http://127.0.0.1'), true)
})

// The finding was verified against the live cockpit, so the fix is verified the same way.
test('the running cockpit refuses the exact cross-origin simple POST from the finding', async () => {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db })
  const base = `http://${runtime.host}:${runtime.port}`

  try {
    const simplePost = await fetch(`${base}/api/tasks/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ taskId: '00000000-0000-0000-0000-000000000000' })
    })
    assert.equal(simplePost.status, 415, 'a text/plain write must not reach application validation')
    const simpleBody = await simplePost.json() as any
    assert.equal(simpleBody.ok, false)
    assert.match(simpleBody.error, /not authentication/)

    const formPost = await fetch(`${base}/api/tasks/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'taskId=00000000-0000-0000-0000-000000000000'
    })
    assert.equal(formPost.status, 415, 'an HTML form post must not reach a handler either')

    const foreignOrigin = await fetch(`${base}/api/tasks/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ taskId: '00000000-0000-0000-0000-000000000000' })
    })
    assert.equal(foreignOrigin.status, 403)

    // Loopback compatibility: the cockpit's own shape still reaches the handler and gets the
    // ordinary application-level answer, not a safety rejection.
    const cockpitPost = await fetch(`${base}/api/tasks/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({})
    })
    assert.equal(cockpitPost.status, 400, 'same-origin JSON writes still reach field validation')

    // Reads are untouched.
    const read = await fetch(`${base}/api/config`)
    assert.equal(read.status, 200)
  } finally {
    await runtime.close()
    await db.close()
  }
})

// Regression guard: the guard only holds if the cockpit always declares JSON on mutating calls.
// One call site previously set the header only when a body was present, which this would catch.
test('every cockpit fetch that mutates declares application/json unconditionally', () => {
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.tsx?$/.test(entry)) continue
      const src = readFileSync(full, 'utf-8')
      const conditionalHeader = /headers:\s*[A-Za-z_$][\w$]*\s*\?/g
      let match: RegExpExecArray | null
      while ((match = conditionalHeader.exec(src))) {
        const line = src.slice(0, match.index).split('\n').length
        offenders.push(`${full.replace(repoRoot + '/', '')}:${line}`)
      }
    }
  }
  walk(join(repoRoot, 'web/src'))
  assert.deepEqual(offenders, [], 'a conditionally-set header means a bodyless mutating call would be refused with 415')
})
