import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url))

test('codorq up continues serving after an uncaught exception, EPIPE, or rejection', { timeout: 45_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cq-up-'))
  const ports = [createServer(), createServer()]
  const preload = join(root, 'process-errors.mjs')
  try {
    writeFileSync(preload, `
      process.on('message', (kind) => {
        setTimeout(() => process.send(kind), 100)
        if (kind === 'rejection') {
          void Promise.reject(new Error('fixture unhandled rejection'))
          return
        }
        if (kind === 'epipe') throw Object.assign(new Error('fixture closed pipe'), { code: 'EPIPE' })
        throw new Error('fixture uncaught exception')
      })
    `)
    const listeners = await Promise.all(ports.map(async (server) => {
      await once(server.listen(0, '127.0.0.1'), 'listening')
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      return address.port
    }))
    await Promise.all(ports.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))

    const [mcpPort, webPort] = listeners
    const child = spawn(process.execPath, [
      '--import', import.meta.resolve('tsx'), '--import', preload,
      cli, 'up', '--mcp-port', String(mcpPort), '--web-port', String(webPort), '--socket', join(root, 'chan.sock')
    ], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        NODE_ENV: 'test',
        CODORQ_DIR: join(root, 'data'),
        CODORQ_DB_ENGINE: 'sqlite',
        CODORQ_SCHEDULER_DISABLED: 'true',
        CODORQ_NOTIFY_BACKENDS: 'off'
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    const exited = once(child, 'exit')
    let stdout = ''
    let stderr = ''
    try {
      assert.ok(child.stdout && child.stderr)
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
      const deadline = Date.now() + 20_000
      while (!stdout.includes('"mode": "all-in-one"') && child.exitCode === null && Date.now() < deadline) await delay(25)
      assert.match(stdout, /"mode": "all-in-one"/, stderr)
      const health = `http://127.0.0.1:${mcpPort}/health`
      const assertHealthy = async () => {
        const response = await fetch(health, { signal: AbortSignal.timeout(2_000) })
        await response.text()
        assert.equal(response.status, 200)
      }
      await assertHealthy()
      for (const kind of ['uncaught', 'epipe', 'rejection']) {
        const message = once(child, 'message', { signal: AbortSignal.timeout(3_000) })
        child.send(kind)
        const observed = await Promise.race([
          message.then(([value]) => value),
          exited.then(([code, signal]) => `exited (${code ?? signal})`)
        ])
        assert.equal(observed, kind, stderr)
        await assertHealthy()
      }
      assert.match(stderr, /UNCAUGHT EXCEPTION:.*fixture uncaught exception/)
      assert.match(stderr, /UNHANDLED REJECTION:.*fixture unhandled rejection/)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      const forceExit = setTimeout(() => child.kill('SIGKILL'), 2_000)
      try { await exited } finally { clearTimeout(forceExit) }
    }
  } finally {
    for (const server of ports) if (server.listening) server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
