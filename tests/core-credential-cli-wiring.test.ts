import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { closeSync, constants, existsSync, mkdtempSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { privateIssuerHostDependencies } from '../src/core/credentials/issuer-command-host.js'
import { coreAdapterLaunchPorts } from '../src/core/credentials/adapter-launch-host.js'
import { executeCoreAdapterLaunch } from '../src/core/credentials/adapter-launch.js'
import { PrivateCredentialIssuer } from '../src/core/credentials/private-issuer.js'
import { credentialDigest } from '../src/core/credentials/authority.js'
import { createPrivateDirectory, writePrivateCredential } from '../src/core/credentials/private-files.js'
import { ProcessAdmission } from '../src/core/credentials/process-admission.js'
import { acquireCoreMaintenanceLease, CORE_ADMISSION_LOCK_KEY } from '../src/core/credentials/admission-lock.js'

// Private temporary files, a fake advisory lock and a closed registry port only: nothing here
// connects to PostgreSQL, starts an adapter or changes the disabled activation gate.

const capability = 'W'.repeat(43)
const installationId = 'synthetic-installation'
const serverUrl = 'http://127.0.0.1:1/mcp'

function installation() {
  const root = mkdtempSync(join(tmpdir(), 'core-cli-wiring-'))
  const dataDir = join(root, 'data'); const hostDir = join(root, 'host'); const credentials = join(root, 'credentials')
  for (const directory of [dataDir, hostDir, credentials, join(dataDir, 'core-auth')]) createPrivateDirectory(directory)
  const hostFenceFile = join(hostDir, 'generation.json')
  const host = { format: 1, minimumReader: 1, installationId, generation: 3, requireCredentials: true, status: 'active' }
  writePrivateCredential(join(dataDir, 'core-auth', 'reader.json'), { format: 1, minimumReader: 1, installationId, requireCredentials: true, hostFenceFile })
  writePrivateCredential(hostFenceFile, host)
  writePrivateCredential(join(hostDir, 'operator.json'), { installationId, issuerId: 'synthetic-issuer', capabilityHash: credentialDigest(capability), credentialDirectory: credentials, serverUrl })
  writePrivateCredential(join(hostDir, 'registry.json'), { host: '127.0.0.1', port: 1, database: 'synthetic', user: 'synthetic', password: 'synthetic-password', schema: 'synthetic_schema', ssl: false, sslRejectUnauthorized: true })
  return { root, dataDir, hostDir, credentials, hostFenceFile, host }
}

function descriptor(root: string, value: unknown): number {
  const file = join(root, `request-${randomUUID()}.json`)
  writePrivateCredential(file, value)
  return openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
}

// One database-wide advisory lock: shared holders or one exclusive holder, never both.
function lockServer() {
  let shared = 0
  let exclusive = false
  const clients: (EventEmitter & { ended: boolean })[] = []
  const factory = async (onLoss: (error: Error) => void) => {
    const client = Object.assign(new EventEmitter(), { ended: false, mode: undefined as 'shared' | 'exclusive' | undefined })
    client.on('error', onLoss)
    clients.push(client)
    return Object.assign(client, {
      query: async (sql: string, values: number[]) => {
        assert.deepEqual(values.slice(0, 2), [...CORE_ADMISSION_LOCK_KEY])
        if (sql.includes('pg_try_advisory_lock')) {
          const wantsShared = sql.includes('_shared')
          const locked = !exclusive && (wantsShared || shared === 0)
          if (locked) { client.mode = wantsShared ? 'shared' : 'exclusive'; if (wantsShared) shared++; else exclusive = true }
          return { rows: [{ locked, backendPid: 4242 }] }
        }
        if (client.mode === 'shared') shared--
        else if (client.mode === 'exclusive') exclusive = false
        client.mode = undefined
        return { rows: [{ unlocked: true }] }
      },
      end: async () => { client.ended = true }
    }) as unknown as pg.Client
  }
  return { factory, clients, holders: () => ({ shared, exclusive }) }
}

function issuerDependencies(dataDir: string, server: ReturnType<typeof lockServer>) {
  const owner = new ProcessAdmission()
  return privateIssuerHostDependencies(() => dataDir, (root, registry) => async guard => {
    assert.equal(root, dataDir)
    assert.equal(registry.port, 1, 'admission is taken on the private registry database')
    await owner.acquire({ dataDir: root, engine: 'postgres', target: 'registry' }, server.factory, guard)
    return owner
  })
}

test('the production issuer holds the shared registry lock for exactly its open backend and keeps the host fence', async () => {
  const f = installation()
  const server = lockServer()
  const dependencies = issuerDependencies(f.dataDir, server)
  const loaded = dependencies.load()
  assert.equal(loaded.config.installationId, installationId)
  assert.equal(loaded.config.credentialDirectory, f.credentials)

  const backend = await loaded.open()
  assert.ok(backend.issuer instanceof PrivateCredentialIssuer)
  assert.deepEqual(server.holders(), { shared: 1, exclusive: false })
  await assert.rejects(acquireCoreMaintenanceLease(server.factory, () => {}), /core_auth_maintenance_in_progress/)

  // A host fence that moved after open refuses before any registry connection is attempted.
  writePrivateCredential(f.hostFenceFile, { ...f.host, generation: 4 })
  await assert.rejects(backend.issuer.execute({ operation: 'revoke', capability, credentialId: 'synthetic' }), /core_auth_reader_refused/)

  await backend.close()
  await backend.close()
  assert.deepEqual(server.holders(), { shared: 0, exclusive: false })
  assert.equal(server.clients[0].ended, true)
  const maintenance = await acquireCoreMaintenanceLease(server.factory, () => {})
  await maintenance.release()
})

test('the production issuer refuses to open under installation maintenance', async () => {
  const f = installation()
  const server = lockServer()
  const maintenance = await acquireCoreMaintenanceLease(server.factory, () => {})
  const loaded = issuerDependencies(f.dataDir, server).load()
  await assert.rejects(loaded.open(), /core_auth_maintenance_in_progress/)
  assert.deepEqual(server.holders(), { shared: 0, exclusive: true })
  await maintenance.release()
})

test('the production issuer loads nothing without a complete private host installation', () => {
  const f = installation()
  writePrivateCredential(f.hostFenceFile, { ...f.host, status: 'pending' })
  assert.throws(() => issuerDependencies(f.dataDir, lockServer()).load(), /enrollment_denied/)
})

test('the production adapter ports refuse at the reader guard before reading credential metadata or starting', async () => {
  const f = installation()
  const credentialId = randomUUID()
  const calls: string[] = []
  const ports = { ...coreAdapterLaunchPorts, activationGate: () => {},
    readCredential: (file: string) => { calls.push('readCredential'); return coreAdapterLaunchPorts.readCredential(file) },
    start: async () => { calls.push('start'); return { close: async () => {} } } }
  const requestFd = descriptor(f.root, { format: 1, installationId, credentialId })
  await assert.rejects(executeCoreAdapterLaunch({ requestFd, dataDir: f.dataDir, hostFenceFile: f.hostFenceFile }, ports), /core_auth_private_repair_required/)
  assert.deepEqual(calls, [])
})

test('the production adapter ports pass only public credential metadata and start one adapter for the exact file', async () => {
  const f = installation()
  const credentialId = randomUUID()
  const secret = 'S'.repeat(43)
  const file = join(f.credentials, `credential-${credentialId}.json`)
  writePrivateCredential(file, { state: 'active', credentialId, secret, serverUrl, expiresAt: Date.now() + 60_000 })
  const view = coreAdapterLaunchPorts.readCredential(file)
  assert.deepEqual(Object.keys(view).sort(), ['credentialId', 'expiresAt', 'serverUrl', 'state'])
  assert.equal(JSON.stringify(view).includes(secret), false)

  const started: string[] = []
  let closed = 0
  const ports = { ...coreAdapterLaunchPorts, activationGate: () => {}, assertReader: () => {},
    start: async (path: string) => { started.push(path); return { close: async () => { closed++ } } } }
  const adapter = await executeCoreAdapterLaunch({ requestFd: descriptor(f.root, { format: 1, installationId, credentialId }),
    dataDir: f.dataDir, hostFenceFile: f.hostFenceFile }, ports)
  assert.deepEqual(started, [file])
  await Promise.all([adapter.close(), adapter.close()])
  assert.equal(closed, 1)

  writePrivateCredential(file, { state: 'active', credentialId, secret, serverUrl: 'http://127.0.0.1:2/mcp', expiresAt: Date.now() + 60_000 })
  await assert.rejects(executeCoreAdapterLaunch({ requestFd: descriptor(f.root, { format: 1, installationId, credentialId }),
    dataDir: f.dataDir, hostFenceFile: f.hostFenceFile }, ports), /core_auth_private_repair_required/)
  assert.deepEqual(started, [file], 'a credential for another endpoint never starts an adapter')
})

// Built CLI, like direct-database-upgrades: needs `npm run build`.
function cli(args: string[], dataDir: string, requestFd?: number) {
  const { TMUX: _tmux, TMUX_PANE: _pane, CODORQ_WORKSPACE_ID: _ws, CODORQ_AGENT_ID: _agent, ...inherited } = process.env
  return spawnSync(process.execPath, ['dist/index.js', ...args], {
    env: { ...inherited, CODORQ_DIR: dataDir, CODORQ_DB_ENGINE: 'postgres', CODORQ_PG_URL: 'postgresql://127.0.0.1:1/offline', CODORQ_PG_SSL: 'false', CODORQ_LOGGING_ENABLED: 'false', CODORQ_EVENTS_ENABLED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe', requestFd ?? 'ignore'], encoding: 'utf8', timeout: 20000
  })
}

test('the CLI registers the private credential, host and adapter entrypoints without secret-valued options', () => {
  const dataDir = join(mkdtempSync(join(tmpdir(), 'core-cli-help-')), 'data')
  const help = cli(['--help'], dataDir)
  assert.equal(help.status, 0, help.stderr)
  for (const command of ['core-credential', 'core-host', 'core-adapter']) assert.match(help.stdout, new RegExp(`\\n\\s+${command}\\b`))
  const adapter = cli(['core-adapter', '--help'], dataDir)
  assert.equal(adapter.status, 0, adapter.stderr)
  const options = [...adapter.stdout.matchAll(/^\s+(?:-[a-z], )?(--[a-z-]+)/gm)].map(match => match[1]).sort()
  assert.deepEqual(options, ['--help', '--host-fence-file', '--request-fd'])
  assert.equal(existsSync(dataDir), false)
})

test('every disabled entrypoint refuses before reading its descriptor or touching private or database state', () => {
  const root = mkdtempSync(join(tmpdir(), 'core-cli-disabled-'))
  const dataDir = join(root, 'data')
  const canary = `canary-${randomUUID()}`
  const hostFenceFile = join(root, 'host', 'generation.json')
  for (const args of [
    ['core-credential', '--request-fd', '3'],
    ['core-host', '--request-fd', '3', '--host-fence-file', hostFenceFile],
    ['core-adapter', '--request-fd', '3', '--host-fence-file', hostFenceFile]
  ]) {
    const request = join(root, `request-${args[0]}.json`)
    writePrivateCredential(request, { capability, canary })
    const fd = openSync(request, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const result = cli(args, dataDir, fd)
      assert.equal(result.status, 1, `${args[0]} exits non-zero`)
      assert.match(result.stderr, /credential_feature_incomplete/)
      assert.equal(result.stdout, '')
      for (const secret of [canary, capability]) assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false)
      const unread = Buffer.alloc(4096)
      assert.ok(readSync(fd, unread, 0, unread.length, null) > 0, `${args[0]} never read its inherited descriptor`)
    } finally { closeSync(fd) }
  }
  assert.equal(existsSync(dataDir), false, 'no data directory, database or private state is created')
  assert.equal(existsSync(join(root, 'host')), false)
})
