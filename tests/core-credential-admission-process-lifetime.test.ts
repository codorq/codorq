import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Task e04f67cf: ordinary startup admission ran in a fresh CLI with no listener or other referenced
// handle yet. The admission connection was unreferenced on 'connect', before the shared advisory
// lock query answered, so the awaited admission vanished with a clean exit and no output. Only a
// real child process without unrelated handles shows it; an in-process harness keeps the loop alive.

const LOCK_REPLY_DELAY_MS = 400

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5)
  header.write(type, 0, 'latin1')
  header.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([header, body])
}
const int32 = (value: number) => { const b = Buffer.alloc(4); b.writeInt32BE(value); return b }
const int16 = (value: number) => { const b = Buffer.alloc(2); b.writeInt16BE(value); return b }
const cstring = (value: string) => Buffer.from(`${value}\0`, 'utf8')
const readyForQuery = () => message('Z', Buffer.from('I'))

function rowReply(columns: Array<{ name: string; typeOid: number; value: string }>): Buffer {
  const description = Buffer.concat([int16(columns.length), ...columns.map(column =>
    Buffer.concat([cstring(column.name), int32(0), int16(0), int32(column.typeOid), int16(-1), int32(-1), int16(0)]))])
  const row = Buffer.concat([int16(columns.length), ...columns.map(column => {
    const value = Buffer.from(column.value, 'utf8')
    return Buffer.concat([int32(value.length), value])
  })])
  return Buffer.concat([message('1', Buffer.alloc(0)), message('2', Buffer.alloc(0)), message('T', description),
    message('D', row), message('C', cstring('SELECT 1')), readyForQuery()])
}

// A minimal PostgreSQL wire peer: trust authentication, then the extended-protocol queries the
// admission lease issues. It answers the shared lock only after a delay, the window in which a
// prematurely unreferenced client lets the child exit.
function fakePostgres(unlockReplyDelayMs = 0) {
  const queries: string[] = []
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = Buffer.alloc(0)
    let started = false
    let pendingQuery = ''
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return
          const length = buffer.readInt32BE(0)
          if (buffer.length < length) return
          buffer = buffer.subarray(length)
          started = true
          socket.write(Buffer.concat([message('R', int32(0)), message('K', Buffer.concat([int32(4242), int32(1)])), readyForQuery()]))
          continue
        }
        if (buffer.length < 5) return
        const type = buffer.toString('latin1', 0, 1)
        const length = buffer.readInt32BE(1)
        if (buffer.length < length + 1) return
        const body = buffer.subarray(5, length + 1)
        buffer = buffer.subarray(length + 1)
        if (type === 'P') {
          const nameEnd = body.indexOf(0)
          pendingQuery = body.toString('utf8', nameEnd + 1, body.indexOf(0, nameEnd + 1))
        } else if (type === 'S') {
          const sql = pendingQuery
          queries.push(sql)
          if (sql.includes('pg_try_advisory_lock_shared')) {
            setTimeout(() => socket.write(rowReply([{ name: 'locked', typeOid: 16, value: 't' }, { name: 'backendPid', typeOid: 23, value: '4242' }])), LOCK_REPLY_DELAY_MS)
          } else if (sql.includes('pg_advisory_unlock')) {
            const reply = () => socket.write(rowReply([{ name: 'unlocked', typeOid: 16, value: 't' }]))
            if (unlockReplyDelayMs > 0) setTimeout(reply, unlockReplyDelayMs)
            else reply()
          } else {
            socket.write(Buffer.concat([message('1', Buffer.alloc(0)), message('2', Buffer.alloc(0)), message('n', Buffer.alloc(0)), message('C', cstring('SELECT 0')), readyForQuery()]))
          }
        } else if (type === 'X') {
          socket.end()
          return
        }
      }
    })
  })
  return {
    queries,
    listen: () => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))),
    close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()) })
  }
}

test('a fresh process keeps ordinary admission alive until the shared lock answers, then still exits by itself', async ctx => {
  const peer = fakePostgres()
  const port = await peer.listen()
  ctx.after(() => peer.close())
  const dataDir = mkdtempSync(join(tmpdir(), 'cq-admission-lifetime-'))
  const host = pathToFileURL(join(process.cwd(), 'src/core/credentials/process-admission-host.ts')).href
  const script = `
    const { acquireOrdinaryAdmission } = await import(${JSON.stringify(host)})
    await acquireOrdinaryAdmission({ dataDir: ${JSON.stringify(dataDir)}, dbEngine: 'postgres',
      postgres: { url: 'postgres://fixture:fixture@127.0.0.1:${port}/fixture', ssl: false } }, () => {})
    process.stdout.write('ADMITTED\\n')
  `
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(), env: { ...process.env, CODORQ_PG_URL: '' }, stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const killer = setTimeout(() => child.kill('SIGKILL'), 20_000)
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(resolve => child.on('exit', (c, s) => resolve([c, s])))
  clearTimeout(killer)
  assert.ok(peer.queries.some(sql => sql.includes('pg_try_advisory_lock_shared')), 'the child reached the shared lock query')
  assert.equal(stdout.trim(), 'ADMITTED', `admission completed before the process ended (stderr: ${stderr.trim()})`)
  assert.equal(signal, null, 'a completed command exits by itself; the held admission never keeps it alive')
  assert.equal(code, 0)
})

test('a fresh process finishes delayed admission release before reporting a command refusal', async ctx => {
  const peer = fakePostgres(LOCK_REPLY_DELAY_MS)
  const port = await peer.listen()
  ctx.after(() => peer.close())
  const dataDir = mkdtempSync(join(tmpdir(), 'cq-admission-release-lifetime-'))
  const host = pathToFileURL(join(process.cwd(), 'src/core/credentials/process-admission-host.ts')).href
  // Like task-update, report the command rejection only after awaited cleanup. There is no app
  // pool or listener keeping this child alive while its unreferenced lease sends UNLOCK.
  const script = `
    const { acquireOrdinaryAdmission } = await import(${JSON.stringify(host)})
    const admission = await acquireOrdinaryAdmission({ dataDir: ${JSON.stringify(dataDir)}, dbEngine: 'postgres',
      postgres: { url: 'postgres://fixture:fixture@127.0.0.1:${port}/fixture', ssl: false } }, () => {})
    try {
      try { throw new Error('structured command refusal') }
      finally { await admission.release(); process.stdout.write('RELEASED\\n') }
    } catch (error) { process.stderr.write(error.message + '\\n'); process.exitCode = 1 }
  `
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(), env: { ...process.env, CODORQ_PG_URL: '' }, stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const killer = setTimeout(() => child.kill('SIGKILL'), 20_000)
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(resolve => child.on('exit', (c, s) => resolve([c, s])))
  clearTimeout(killer)
  assert.equal(peer.queries.filter(sql => sql.includes('pg_advisory_unlock')).length, 1)
  assert.equal(stdout.trim(), 'RELEASED', 'awaited release completes before the process exits')
  assert.equal(stderr.trim(), 'structured command refusal')
  assert.equal(signal, null, 'cleanup finishes without the parent killing the child')
  assert.equal(code, 1, 'the original command refusal determines the exit code')
})
