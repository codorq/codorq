import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startSetupServer } from '../src/setup/server.js'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import type { SetupSession, SetupSnapshot } from '../src/setup/contracts.js'

/** Literal HTTP/1.1 transport to this fixture's already-owned loopback server only. */
async function requestWithHost(url: string, host: string): Promise<{ status: number | undefined; body: string }> {
  return new Promise((accept, reject) => {
    const request = httpRequest(new URL('/api/setup/session', url), {
      method: 'GET', headers: { Host: host }, agent: false
    }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
        if (Buffer.byteLength(body) > 8192) response.destroy(new Error('Owned Host fixture response exceeded its limit.'))
      })
      response.once('error', reject)
      response.once('end', () => accept({ status: response.statusCode, body }))
    })
    request.once('error', reject)
    request.setTimeout(2000, () => request.destroy(new Error('Owned Host fixture request timed out.')))
    request.end()
  })
}

async function fixture(record?: string) {
  // This test owns precisely the root it creates. Execution requires later HTTP/filesystem admission.
  const root = mkdtempSync(join(tmpdir(), 'codorq-setup-owned-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { mode: 0o700 })
  mkdirSync(join(root, 'web', 'setup-dist', 'assets'), { recursive: true })
  mkdirSync(join(root, 'docs', 'user'), { recursive: true })
  writeFileSync(join(root, 'web', 'setup-dist', 'setup.html'), '<!doctype html><title>Owned setup fixture</title>')
  writeFileSync(join(root, 'web', 'setup-dist', 'assets', 'setup-owned.js'), '/* fixture */')
  writeFileSync(join(root, 'docs', 'user', 'GETTING_STARTED.md'), 'Owned Help')
  if (record !== undefined) writeFileSync(join(dataDir, 'installation-state.json'), record)
  let runtime: Awaited<ReturnType<typeof startSetupServer>>
  try { runtime = await startSetupServer({ rootDir: root, dataDir, version: '0.5.0', workerLaunch: () => {
    // Fixed absent-DB oracle. The server fixture launches no native/database closure.
    const child = new EventEmitter() as ChildProcess
    Object.defineProperty(child, 'connected', { value: false })
    queueMicrotask(() => {
      child.emit('message', { type: 'snapshot', snapshot: {
        mode: 'unknown', targetVersion: '0.5.0', installedVersion: null, checkedAt: new Date().toISOString(), stage: 'checked',
        checks: [{ id: 'postgres', label: 'PostgreSQL target', status: 'unknown', required: true,
          detail: 'Fixture database is unavailable.', remediation: 'Configure PostgreSQL privately.' }], installAvailable: false } })
      child.emit('message', { type: 'end', phase: 'failed' })
      child.emit('close', 1)
    })
    return child
  } }) }
  catch (error) { rmSync(root, { recursive: true, force: true }); throw error }
  const session = async () => (await fetch(`${runtime.url}/api/setup/session`)).json() as Promise<SetupSession>
  const post = (route: string, token: string, value: unknown, origin = runtime.url) => fetch(runtime.url + route, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Codorq-Setup-Token': token }, body: JSON.stringify(value)
  })
  return { root, dataDir, runtime, session, post, close: async () => {
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  } }
}

test('no-Postgres guide opens, explicit checks stay unknown and no record is written', async () => {
  const f = await fixture()
  try {
    const page = await fetch(f.runtime.url)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Owned setup fixture/)
    assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
    const session = await f.session()
    assert.equal(session.snapshot.mode, 'unknown')
    assert.equal(session.token.length, 64)
    assert.deepEqual(readdirSync(f.dataDir), [])
    const check = await f.post('/api/setup/preflight', session.token, { families: [] })
    assert.equal(check.status, 200)
    const value = await check.json() as SetupSnapshot
    assert.equal(value.checks.find(item => item.id === 'postgres')?.status, 'unknown')
    assert.equal(value.installAvailable, false)
    assert.ok(value.checkedAt)
    assert.equal((await f.post('/api/setup/install', session.token, {})).status, 400)
    const install = await f.post('/api/setup/install', session.token, { families: [] })
    assert.equal(install.status, 202)
    const run = await install.json()
    const status = await f.post('/api/setup/status', session.token, { runId: run.id })
    assert.equal((await status.json()).phase, 'failed')
    assert.deepEqual(readdirSync(f.dataDir), [])
  } finally { await f.close() }
})

test('existing and corrupt records never enable fresh installation or get overwritten', async () => {
  for (const [record, expected] of [
    [JSON.stringify({ version: '0.4.1', recordedAt: '2026-10-01T00:00:00Z', password: 'fake-secret' }), 'existing'],
    ['{"invalid":"fake-secret"}', 'unknown']
  ]) {
    const f = await fixture(record)
    try {
      const session = await f.session()
      assert.equal(session.snapshot.mode, expected)
      assert.equal(JSON.stringify(session).includes('fake-secret'), false)
      await f.post('/api/setup/preflight', session.token, { families: ['codex'] })
      assert.equal(readFileSync(join(f.dataDir, 'installation-state.json'), 'utf8'), record)
    } finally { await f.close() }
  }
})

test('strict requests reject foreign origins, token mismatch, arbitrary keys and large bodies', async () => {
  const f = await fixture()
  try {
    const session = await f.session()
    for (const token of ['', 'bad', 'é'.repeat(64)]) assert.equal((await f.post('/api/setup/preflight', token, { families: [] })).status, 403)
    assert.equal((await f.post('/api/setup/preflight', session.token, { families: [] }, 'http://foreign.test')).status, 403)
    for (const value of [{ families: [], command: 'touch fake' }, { families: ['shell'] }, { families: [], extra: 'x'.repeat(2100) }]) {
      assert.equal((await f.post('/api/setup/preflight', session.token, value)).status, 400)
    }
    // Observe what this existing server actually receives, independently of client options.
    const received: Array<{ host: string | undefined; rawHosts: string[] }> = []
    const observe = (request: IncomingMessage) => {
      received.push({ host: request.headers.host, rawHosts: request.rawHeaders.filter((_value, index, values) =>
        index % 2 === 1 && values[index - 1].toLowerCase() === 'host') })
    }
    f.runtime.server.on('request', observe)
    try {
      const allowedHost = new URL(f.runtime.url).host
      const allowed = await requestWithHost(f.runtime.url, allowedHost)
      assert.deepEqual(received, [{ host: allowedHost, rawHosts: [allowedHost] }])
      assert.equal(allowed.status, 200)
      assert.equal((JSON.parse(allowed.body) as SetupSession).token.length, 64)
      const refused = await requestWithHost(f.runtime.url, 'foreign.test')
      assert.deepEqual(received, [
        { host: allowedHost, rawHosts: [allowedHost] },
        { host: 'foreign.test', rawHosts: ['foreign.test'] }
      ])
      assert.equal(refused.status, 403)
      assert.deepEqual(JSON.parse(refused.body), { error: 'Request not allowed.' })
    } finally { f.runtime.server.off('request', observe) }
    assert.equal((await fetch(`${f.runtime.url}/api/setup/session?path=anything`)).status, 400)
    assert.deepEqual(readdirSync(f.dataDir), [])
  } finally { await f.close() }
})

test('only shipped docs and bounded assets are served, including symlink escape refusal', async () => {
  const f = await fixture()
  try {
    assert.equal(await (await fetch(`${f.runtime.url}/docs/user/GETTING_STARTED.md`)).text(), 'Owned Help')
    for (const path of ['/private-config', '/assets/escape.txt', '/%2e%2e/private', '/docs/user/NOPE.md']) {
      assert.equal((await fetch(f.runtime.url + path)).status, 404)
    }
    const privateFile = join(f.root, 'private.js')
    writeFileSync(privateFile, 'fake-private')
    symlinkSync(privateFile, join(f.root, 'web', 'setup-dist', 'assets', 'escape.js'))
    assert.equal((await fetch(`${f.runtime.url}/assets/escape.js`)).status, 404)
  } finally { await f.close() }
})
