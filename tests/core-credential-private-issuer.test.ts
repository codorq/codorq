import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, closeSync, constants, fstatSync, mkdtempSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Command } from 'commander'
import { executePrivateIssuerDescriptor, registerPrivateIssuerCommand } from '../src/core/credentials/issuer-command.js'
import { PrivateIssuerDeliveryError, PrivateClaimRecoveryUnverifiedError, type PrivateOperatorConfig } from '../src/core/credentials/private-issuer.js'
import { readPrivateCoreDatabaseConfig } from '../src/core/credentials/private-registry-config.js'
import { credentialDigest } from '../src/core/credentials/authority.js'
import { createPrivateDirectory, writePrivateCredential } from '../src/core/credentials/private-files.js'
import { CoreAuthError } from '../src/core/credentials/types.js'
import { withPostgresTransactionClient } from '../src/db/postgres-transaction-context.js'

// Regular files under the reviewed runner's owned TMPDIR and injected backend
// only. No default CLI/app/PG backend, process, service, socket or native client.
const capability = 'I'.repeat(43)
const config: PrivateOperatorConfig = { installationId: 'synthetic-installation', issuerId: 'synthetic-issuer', capabilityHash: credentialDigest(capability), credentialDirectory: '/unused-synthetic-private-root', serverUrl: 'http://127.0.0.1:1' }
const request = { operation: 'revoke', capability, credentialId: 'synthetic-credential-id' }

function descriptor(raw: unknown = request) {
  const directory = mkdtempSync(join(tmpdir(), 'core-private-issuer-owned-'))
  const file = join(directory, 'request.json')
  writePrivateCredential(file, raw)
  return openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
}

test('issuer authenticates and closes the private request FD before opening; public receipt waits backend closure', async () => {
  const fd = descriptor()
  const sequence: string[] = []
  const output: string[] = []
  await executePrivateIssuerDescriptor(fd, { config, open: async () => {
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })
    sequence.push('open')
    return { issuer: { execute: async (raw: unknown) => { assert.deepEqual(raw, request); sequence.push('execute'); return { operation: 'revoke' } } } as any,
      close: async () => { assert.equal(output.length, 0); sequence.push('close') } }
  }, print: text => { sequence.push('print'); output.push(text) } })
  assert.deepEqual(sequence, ['open', 'execute', 'close', 'print'])
  assert.deepEqual(output, ['{"operation":"revoke"}'])
  assert.equal(output.join('').includes(capability), false)
})

test('forged or invalid issuer descriptor cannot open the registry and is closed without output', async () => {
  for (const raw of [{ ...request, capability: 'J'.repeat(43) }, { ...request, agentId: 'conflicting-selector' }, { ...request, workspaceId: 'untrusted-scope' }]) {
    const fd = descriptor(raw)
    let opened = false
    await assert.rejects(executePrivateIssuerDescriptor(fd, { config, open: async () => { opened = true; throw new Error('must not open') }, print: () => assert.fail('must not print') }), /enrollment_denied/)
    assert.equal(opened, false); assert.throws(() => fstatSync(fd), { code: 'EBADF' })
  }
})

test('raw backend and print failures use a fixed uncertainty error and never emit a success before close', async () => {
  for (const mode of ['open', 'execute', 'close', 'print']) {
    const fd = descriptor()
    let closed = false
    let printed = false
    await assert.rejects(executePrivateIssuerDescriptor(fd, { config, open: async () => {
      if (mode === 'open') throw new Error('synthetic secret connection diagnostic')
      return { issuer: { execute: async () => { if (mode === 'execute') throw new Error('synthetic secret SQL diagnostic'); return { operation: 'revoke' } } } as any,
        close: async () => { closed = true; if (mode === 'close') throw new Error('synthetic secret pool diagnostic') } }
    }, print: () => { assert.equal(closed, true); if (mode === 'print') throw new Error('synthetic secret output diagnostic'); printed = true } }), /^Error: private_issuer_operation_unverified$/)
    assert.equal(closed, mode !== 'open'); assert.equal(printed, false)
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })
  }
})

test('issuer preserves safe authorization and ambiguous delivery/recovery errors after successful backend closure', async () => {
  for (const error of [new CoreAuthError('policy_denied'), new PrivateIssuerDeliveryError('synthetic-id', false), new PrivateClaimRecoveryUnverifiedError()]) {
    let closed = false
    await assert.rejects(executePrivateIssuerDescriptor(descriptor(), { config, open: async () => ({ issuer: { execute: async () => { throw error } } as any, close: async () => { closed = true } }), print: () => assert.fail('no success') }), value => value === error)
    assert.equal(closed, true)
  }
})

test('issuer refuses SQL context and production command refuses activation before config/FD/backend', async () => {
  const fd = descriptor()
  try {
    await assert.rejects(withPostgresTransactionClient({} as any, { query: async () => ({ rows: [] }) } as any, () => executePrivateIssuerDescriptor(fd, { config, open: async () => { assert.fail('must not open') }, print: () => assert.fail('must not print') })), /database_lifecycle_refused/)
    assert.equal(fstatSync(fd).isFile(), true)
  } finally { closeSync(fd) }
  const program = new Command().exitOverride()
  let loaded = false
  registerPrivateIssuerCommand(program, { load: () => { loaded = true; throw new Error('must not load') }, print: () => assert.fail('must not print') })
  await assert.rejects(program.parseAsync(['core-credential', '--request-fd', '900'], { from: 'user' }), /credential_feature_incomplete/)
  assert.equal(loaded, false)
})

test('private raw database configuration has no ambient fallback and requires active independent host policy', () => {
  const root = mkdtempSync(join(tmpdir(), 'core-private-registry-owned-'))
  const dataDir = join(root, 'data'); const hostDir = join(root, 'host')
  createPrivateDirectory(dataDir); createPrivateDirectory(hostDir)
  const authDir = join(dataDir, 'core-auth'); createPrivateDirectory(authDir)
  const hostFenceFile = join(hostDir, 'generation.json')
  const host = { format: 1, minimumReader: 1, installationId: config.installationId, generation: 3, requireCredentials: true, status: 'active' }
  writePrivateCredential(join(authDir, 'reader.json'), { format: 1, minimumReader: 1, installationId: config.installationId, requireCredentials: true, hostFenceFile })
  writePrivateCredential(hostFenceFile, host)
  assert.throws(() => readPrivateCoreDatabaseConfig(dataDir), /enrollment_denied/)
  const databaseFile = join(hostDir, 'registry.json')
  const route = { host: 'synthetic.invalid', port: 1, database: 'synthetic-db', user: 'synthetic-user', password: 'synthetic-password', schema: 'synthetic_schema', ssl: false, sslRejectUnauthorized: true }
  writePrivateCredential(databaseFile, route)
  assert.deepEqual(readPrivateCoreDatabaseConfig(dataDir), route)
  for (const change of [{ port: 0 }, { schema: 'public;select' }, { url: 'postgres://synthetic.invalid' }, { ssl: undefined }, { user: '' }, { password: '' }, { password: undefined }]) {
    writePrivateCredential(databaseFile, { ...route, ...change })
    assert.throws(() => readPrivateCoreDatabaseConfig(dataDir), /enrollment_denied/)
  }
  writePrivateCredential(databaseFile, route)
  chmodSync(databaseFile, 0o644)
  assert.throws(() => readPrivateCoreDatabaseConfig(dataDir), /enrollment_denied/)
  chmodSync(databaseFile, 0o600)
  writePrivateCredential(hostFenceFile, { ...host, status: 'pending' })
  assert.throws(() => readPrivateCoreDatabaseConfig(dataDir), /enrollment_denied/)
})
