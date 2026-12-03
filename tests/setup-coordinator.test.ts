import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { createSetupCoordinator } from '../src/setup/coordinator.js'
import { parseWorkerEvent } from '../src/setup/contracts.js'

function fixture() {
  const children: Array<ChildProcess & { sent: unknown[] }> = []
  const coordinator = createSetupCoordinator({ rootDir: '/owned/source', dataDir: '/owned/private', version: '0.5.0' }, () => {
    const child = Object.assign(new EventEmitter(), { connected: true, sent: [] as unknown[], send(value: unknown) { this.sent.push(value); return true } }) as unknown as ChildProcess & { sent: unknown[] }
    children.push(child)
    return child
  })
  return { coordinator, children }
}
test('construction is inert, active actions single-flight and cancellation targets only the owned child', async () => {
  const f = fixture(); assert.equal(f.children.length, 0)
  const run = f.coordinator.start('install', [])!
  assert.equal(f.coordinator.start('check', []), null)
  assert.equal(f.coordinator.cancel('foreign-run'), false)
  assert.equal(f.coordinator.cancel(run.id), true)
  assert.deepEqual(f.children[0].sent, [{ type: 'cancel' }])
  const closing = f.coordinator.close()
  f.children[0].emit('message', { type: 'end', phase: 'cancelled' })
  f.children[0].emit('close', 0)
  await closing
  assert.equal(f.coordinator.get(run.id)?.phase, 'cancelled')
})
test('zero exit and unverified completion never constitute success; failed receipts survive retries', () => {
  const f = fixture()
  const first = f.coordinator.start('install', [])!
  f.children[0].emit('message', { type: 'end', phase: 'succeeded' })
  f.children[0].emit('close', 0)
  assert.equal(f.coordinator.get(first.id)?.phase, 'failed')
  const second = f.coordinator.start('install', ['codex'])!
  for (const step of ['preflight', 'database', 'initialize', 'migrations', 'codex', 'record']) {
    f.children[1].emit('message', { type: 'step', step, verified: true })
  }
  f.children[1].emit('message', { type: 'end', phase: 'succeeded' })
  f.children[1].emit('close', 0)
  assert.equal(f.coordinator.get(second.id)?.phase, 'succeeded')
  assert.equal(f.coordinator.get(first.id)?.phase, 'failed')
  const copy = f.coordinator.get(second.id)!
  copy.verified.length = 0
  assert.equal(f.coordinator.get(second.id)?.verified.length, 6)
})
test('foreign IPC fields, unsupported actions and oversize payloads fail closed', () => {
  assert.equal(parseWorkerEvent({ type: 'exec', command: 'unsafe' }), null)
  assert.equal(parseWorkerEvent({ type: 'step', step: 'shell', verified: true }), null)
  assert.equal(parseWorkerEvent({ type: 'end', phase: 'succeeded', raw: 'x'.repeat(9000) }), null)
  const f = fixture(); const run = f.coordinator.start('install', [])!
  f.children[0].emit('message', { type: 'step', step: 'record', verified: true })
  f.children[0].emit('message', { type: 'end', phase: 'succeeded' })
  f.children[0].emit('close', 0)
  assert.equal(f.coordinator.get(run.id)?.phase, 'failed')
})
