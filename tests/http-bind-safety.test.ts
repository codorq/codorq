import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import test from 'node:test'
import {
  assertSafeHttpBind,
  isLoopbackHost,
  REMOTE_BIND_WARNING
} from '../src/core/http-bind-safety.js'

test('loopback host recognition covers supported local forms', () => {
  for (const host of ['127.0.0.1', '127.12.34.56', 'localhost', 'LOCALHOST.', '::1', '[::1]']) {
    assert.equal(isLoopbackHost(host), true, host)
  }

  for (const host of ['0.0.0.0', '192.168.1.2', 'codorq.internal', '::', '127.0.0.999']) {
    assert.equal(isLoopbackHost(host), false, host)
  }
})

test('non-loopback binds are refused without an explicit unsafe acknowledgement', () => {
  assert.throws(
    () => assertSafeHttpBind({ host: '0.0.0.0' }),
    error => {
      const message = String(error)
      assert.match(message, /Refusing non-loopback HTTP bind/)
      assert.match(message, /--allow-remote-without-authentication/)
      assert.match(message, /no authentication or authorization/)
      // The refusal is the operator's most direct guidance, so it has to point at the supported
      // deployment rather than the unsupported one (finding a7656b0b).
      assert.match(message, /localhost use only/i)
      assert.doesNotMatch(message, /behind an authenticated trusted tunnel or proxy/i)
      assert.match(message, /SSH port forwarding/i)
      return true
    }
  )
})

test('explicitly acknowledged remote binds emit a high-signal warning', () => {
  const warnings: string[] = []
  assertSafeHttpBind({
    host: '10.0.0.8',
    allowRemoteWithoutAuthentication: true,
    warn: message => warnings.push(message)
  })

  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /UNSAFE REMOTE BIND/)
  assert.equal(warnings[0].includes(REMOTE_BIND_WARNING), true)
  // The warning must distinguish what is absent from the narrow guards that do exist, so it can
  // neither overclaim nor deny the implemented Origin checks.
  assert.match(warnings[0], /no permissive CORS layer/i)
  assert.match(warnings[0], /are not authentication/i)
  assert.doesNotMatch(warnings[0], /browser-origin protection/i)
})

test('every HTTP CLI entry point refuses a remote bind before opening the runtime', async t => {
  for (const command of ['mcp-http', 'web', 'up']) {
    await t.test(command, () => {
      const run = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'src/index.ts', command, '--host', '0.0.0.0'],
        { cwd: process.cwd(), encoding: 'utf8' }
      )

      assert.equal(run.status, 1)
      assert.match(run.stderr, /Refusing non-loopback HTTP bind/)
      assert.match(run.stderr, /--allow-remote-without-authentication/)
      assert.doesNotMatch(run.stderr, /at assertSafeHttpBind/)
    })
  }
})

// Finding 17c814d9: the refusal path was covered but nothing exercised the escape hatch through the
// CLI. A rename, a dropped option on one command, or a broken Commander camelCase mapping would
// have left every other assertion green while the flag silently stopped working — and the operator
// would only find out in the field, unable to bind at all.
//
// Binding a real remote port in a test is undesirable, so the child is killed the moment the
// warning appears: the assertion is that the process gets PAST the guard, not that it serves.
function runUntilBindDecision(command: string): Promise<{ output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/index.ts', command, '--host', '0.0.0.0', '--allow-remote-without-authentication'],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }
    )

    let output = ''
    let settled = false
    const finish = (timedOut: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      resolve({ output, timedOut })
    }

    const timer = setTimeout(() => finish(true), 30_000)
    const collect = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      // Either decision is terminal for this test: the guard warned, or it refused.
      if (/UNSAFE REMOTE BIND/.test(output) || /Refusing non-loopback HTTP bind/.test(output)) finish(false)
    }

    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', () => finish(false))
    child.on('exit', () => finish(false))
  })
}

test('every HTTP CLI entry point honours the explicit unsafe acknowledgement', async t => {
  for (const command of ['mcp-http', 'web', 'up']) {
    await t.test(command, async () => {
      const { output, timedOut } = await runUntilBindDecision(command)

      assert.equal(timedOut, false, `${command} reached no bind decision within the budget`)
      assert.match(output, /UNSAFE REMOTE BIND/, `${command} must reach the warning path with the flag`)
      assert.doesNotMatch(output, /Refusing non-loopback HTTP bind/, `${command} must not refuse the acknowledged bind`)
      assert.equal(output.includes(REMOTE_BIND_WARNING), true, 'the warning states why the bind is unsafe')
      // The acknowledgement is an exposure decision, never a claim of protection.
      assert.doesNotMatch(output, /authenticated bind|now secured|now protected/i)
    })
  }
})
