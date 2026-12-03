import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import type { AddressInfo } from 'node:net'
import { readInstallationRecord } from '../core/installation-record.js'
import { resolveShippedDoc } from '../web/docs-route.js'
import { parseSelection } from './contracts.js'
import { setupSnapshot } from './state.js'
import { createSetupCoordinator, type WorkerLaunch } from './coordinator.js'

export interface SetupServerOptions {
  dataDir: string
  rootDir: string
  version: string
  port?: number
  workerLaunch?: WorkerLaunch
}
const MAX_BODY = 2048
const ASSET_TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }
function reply(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}
async function body(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type'] !== 'application/json') throw new Error('invalid')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk)
    if (size > MAX_BODY) throw new Error('invalid')
    chunks.push(Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}
function tokenMatches(received: unknown, expected: string): boolean {
  if (typeof received !== 'string' || received.length !== expected.length) return false
  const receivedBytes = Buffer.from(received)
  const expectedBytes = Buffer.from(expected)
  return receivedBytes.length === expectedBytes.length && timingSafeEqual(receivedBytes, expectedBytes)
}
/** Opening the dedicated guide never constructs a DB/service, writes setup state or launches a child. */
export async function startSetupServer(options: SetupServerOptions) {
  const coordinator = createSetupCoordinator(options, options.workerLaunch)
  const token = randomBytes(32).toString('hex')
  const assetRoot = resolve(options.rootDir, 'web', 'setup-dist')
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    const port = (server.address() as AddressInfo).port
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`]
    const host = req.headers.host
    const origin = req.headers.origin
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '') ||
      !host || !allowedHosts.includes(host) || (origin && origin !== `http://${host}`)) {
      reply(res, 403, { error: 'Request not allowed.' })
      return
    }
    try {
      const url = new URL(req.url || '/', `http://${host}`)
      if (url.search || url.hash) { reply(res, 400, { error: 'Unexpected parameters.' }); return }
      const snapshot = () => setupSnapshot(readInstallationRecord(options.dataDir), options.version)
      if (req.method === 'GET' && url.pathname === '/api/setup/session') {
        reply(res, 200, { token, snapshot: snapshot(), progress: coordinator.current() })
        return
      }
      if (req.method === 'POST' && ['/api/setup/preflight', '/api/setup/install', '/api/setup/status', '/api/setup/cancel'].includes(url.pathname)) {
        if (origin !== `http://${host}` || !tokenMatches(req.headers['x-codorq-setup-token'], token)) {
          reply(res, 403, { error: 'Reload the guide before taking a setup action.' }); return
        }
        let input: unknown
        try { input = await body(req) } catch { reply(res, 400, { error: 'Invalid setup request.' }); return }
        if (url.pathname === '/api/setup/status' || url.pathname === '/api/setup/cancel') {
          const value = input as { runId?: unknown } | null
          if (!value || Object.keys(value).length !== 1 || typeof value.runId !== 'string' || !/^[0-9a-f-]{36}$/.test(value.runId)) {
            reply(res, 400, { error: 'Invalid setup run.' }); return
          }
          const run = coordinator.get(value.runId)
          if (!run) { reply(res, 404, { error: 'Setup run not found. Reload the guide.' }); return }
          if (url.pathname === '/api/setup/cancel') coordinator.cancel(value.runId)
          reply(res, 200, run); return
        }
        const families = parseSelection(input)
        if (!families) { reply(res, 400, { error: 'Choose only supported clients.' }); return }
        if (url.pathname === '/api/setup/preflight') {
          const result = await coordinator.check(families)
          if (!result) { reply(res, 409, { error: 'Inspection could not finish, another action is active, or the retained history is full. Wait for active work, then retry or reopen the guide.' }); return }
          reply(res, 200, result); return
        }
        const run = coordinator.start('install', families)
        if (!run) { reply(res, 409, { error: 'Another action is active or retained history is full. Wait for active work before retrying or reopening the guide.' }); return }
        reply(res, 202, run); return
      }
      if (url.pathname.startsWith('/api/')) { reply(res, 404, { error: 'Action unavailable.' }); return }
      if (req.method !== 'GET') { reply(res, 405, { error: 'Method not allowed.' }); return }
      const doc = resolveShippedDoc(options.rootDir, url.pathname)
      if (doc) {
        const content = await readFile(doc.path)
        res.writeHead(200, { 'Content-Type': doc.contentType })
        res.end(content); return
      }
      let path: string
      let contentType: string
      if (url.pathname === '/' || url.pathname === '/setup.html') {
        path = resolve(assetRoot, 'setup.html'); contentType = ASSET_TYPES['.html']
      } else if (/^\/assets\/[a-zA-Z0-9_-]+\.(js|css)$/.test(url.pathname)) {
        path = resolve(assetRoot, `.${url.pathname}`)
        contentType = url.pathname.endsWith('.js') ? ASSET_TYPES['.js'] : ASSET_TYPES['.css']
      } else { reply(res, 404, { error: 'Page not found.' }); return }
      const realRoot = await realpath(assetRoot)
      const realFile = await realpath(path)
      if (!realFile.startsWith(`${realRoot}${sep}`)) { reply(res, 404, { error: 'Page not found.' }); return }
      const content = await readFile(realFile)
      res.writeHead(200, { 'Content-Type': contentType })
      res.end(content)
    } catch {
      if (!res.headersSent) reply(res, 503, { error: 'The guide could not read a required file. Rebuild the setup assets and retry.' })
      else res.end()
    }
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 5000
  await new Promise<void>((accept, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); accept() })
  })
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => { await coordinator.close(); await new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept())) } }
}
