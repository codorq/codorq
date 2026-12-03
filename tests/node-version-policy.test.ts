import test from 'node:test'
import assert from 'node:assert/strict'
import {
  checkNodeVersionPolicy,
  parseNodeMajor,
  expectedNodeAbiForMajor,
  classifyNativeModuleError,
  nativeSqliteRecoveryMessage,
  checkNativeSqliteAbi
} from '../scripts/lib/node-version-policy.mjs'

test('parseNodeMajor handles v-prefixed and plain versions', () => {
  assert.equal(parseNodeMajor('v22.12.0'), 22)
  assert.equal(parseNodeMajor('22.12.0'), 22)
  assert.equal(parseNodeMajor('not-a-version'), null)
})

test('expectedNodeAbiForMajor returns the Node 22 ABI', () => {
  assert.equal(expectedNodeAbiForMajor(22), '127')
})

test('checkNodeVersionPolicy accepts pinned Node 22 with matching ABI', () => {
  const result = checkNodeVersionPolicy({
    pinnedMajor: 22,
    actualVersion: 'v22.12.0',
    actualModules: '127'
  })

  assert.equal(result.ok, true)
})

test('checkNodeVersionPolicy rejects an incompatible Node major before native rebuilds', () => {
  const result = checkNodeVersionPolicy({
    pinnedMajor: 22,
    actualVersion: 'v25.0.0',
    actualModules: '141'
  })

  assert.equal(result.ok, false)
  assert.match(result.message, /requires Node\.js 22\.x/)
  assert.match(result.message, /NODE_MODULE_VERSION 141/)
  assert.match(result.message, /Do not rebuild better-sqlite3/)
})

test('checkNodeVersionPolicy rejects mismatched Node 22 ABI evidence', () => {
  const result = checkNodeVersionPolicy({
    pinnedMajor: 22,
    actualVersion: 'v22.12.0',
    actualModules: '141'
  })

  assert.equal(result.ok, false)
  assert.match(result.message, /NODE_MODULE_VERSION 127/)
  assert.match(result.message, /NODE_MODULE_VERSION 141/)
})

test('classifyNativeModuleError flags ABI mismatch by message or dlopen code', () => {
  assert.equal(
    classifyNativeModuleError(new Error('was compiled against a different Node.js version using NODE_MODULE_VERSION 141')).abiMismatch,
    true
  )
  const dlopen = Object.assign(new Error('failed to load'), { code: 'ERR_DLOPEN_FAILED' })
  assert.equal(classifyNativeModuleError(dlopen).abiMismatch, true)
  assert.equal(classifyNativeModuleError(new Error('database is locked')).abiMismatch, false)
})

test('nativeSqliteRecoveryMessage gives a deterministic non-clobbering recovery', () => {
  const message = nativeSqliteRecoveryMessage({ actualVersion: 'v22.12.0', actualModules: '127' })
  assert.match(message, /npm rebuild better-sqlite3/)
  assert.match(message, /\.nvmrc/)
  assert.match(message, /clobbers the shared native binary/)
})

test('checkNativeSqliteAbi passes when the module loads', async () => {
  const result = await checkNativeSqliteAbi({ loader: async () => ({ default: {} }) })
  assert.equal(result.ok, true)
})

test('checkNativeSqliteAbi reports rebuild guidance on an ABI mismatch', async () => {
  const result = await checkNativeSqliteAbi({
    loader: async () => {
      throw new Error('NODE_MODULE_VERSION 141 mismatch')
    }
  })
  assert.equal(result.ok, false)
  assert.equal(result.abiMismatch, true)
  assert.match(result.message, /npm rebuild better-sqlite3/)
})

test('checkNativeSqliteAbi does not misclassify an unrelated load failure', async () => {
  const result = await checkNativeSqliteAbi({
    loader: async () => {
      throw new Error('Cannot find module better-sqlite3')
    }
  })
  assert.equal(result.ok, false)
  assert.equal(result.abiMismatch, false)
})
