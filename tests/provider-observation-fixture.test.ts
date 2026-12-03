import test from 'node:test'
import assert from 'node:assert/strict'
import { providerProcessFixture } from './support/provider-process-fixture.js'

test('observation fixture answers only declared live panes on their declared server', async () => {
  const provider = providerProcessFixture([{ id: '%909701', session: 'tns-observation', family: 'codex', index: 1 }])
  const capture = provider.observationRunner()
  const options = { timeoutMs: 250, signal: new AbortController().signal }
  assert.equal((await capture(['capture-pane', '-t', '%909701', '-p', '-e'], options)).stdout, '› \n')
  assert.equal((await capture(['capture-pane', '-t', 'tns-observation:0.1', '-p'], options)).status, 0)
  assert.notEqual((await capture(['capture-pane', '-t', '%909702', '-p'], options)).status, 0)
  assert.notEqual((await capture(['-S', '/fixture/other', 'capture-pane', '-t', '%909701', '-p'], options)).status, 0)
  assert.notEqual((await capture(['send-keys', '-t', '%909701', 'Enter'], options)).status, 0)
  assert.notEqual((await capture(['send-keys', '-t', '%909701', 'capture-pane'], options)).status, 0)
  assert.notEqual((await capture(['capture-pane', '-p'], options)).status, 0)
  provider.declare({ id: '%909704', session: 'tns-observation-socket', family: 'codex', index: 1, socketPath: '/fixture/declared' })
  assert.equal((await capture(['-S', '/fixture/declared', 'capture-pane', '-t', '%909704', '-p'], options)).status, 0)
  assert.notEqual((await capture(['capture-pane', '-t', '%909704', '-p'], options)).status, 0)
  provider.retire('%909701')
  assert.notEqual((await capture(['capture-pane', '-t', '%909701', '-p'], options)).status, 0)
})

test('observation fixture preserves deliberate negative captures and refuses aborted reads', async () => {
  const provider = providerProcessFixture([{ id: '%909703', session: 'tns-observation-negative', family: 'claude', index: 1 }])
  let text = '✢ Working…\n❯ \n'
  let captures = 0
  const capture = provider.observationRunner(() => { captures++; return { status: 0, stdout: text, stderr: '' } })
  const controller = new AbortController()
  const options = { timeoutMs: 250, signal: controller.signal }
  assert.equal((await capture(['capture-pane', '-t', '%909703', '-p'], options)).stdout, text)
  text = '❯ keep my operator draft\n'
  assert.equal((await capture(['capture-pane', '-t', '%909703', '-p'], options)).stdout, text)
  controller.abort()
  assert.notEqual((await capture(['capture-pane', '-t', '%909703', '-p'], options)).status, 0)
  assert.equal(captures, 2, 'aborted capture must not inspect even the synthetic pane')
})
