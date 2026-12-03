import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { startWebServer } from '../src/web/server.js'
import { namespaceFromUrl } from '../web/src/shared/workspaceScope.js'
import { MemoryDb } from '../src/db/index.js'
import { MemoryService } from '../src/core/service.js'
import { loadConfig } from '../src/config.js'
import {
  ApprovalReferenceError,
  approvalCockpitPath,
  buildApprovalOperatorLinks,
  cockpitBaseUrl,
  findApprovalForOperator,
  servingCliEntry
} from '../src/core/approval-operator-links.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialMemoryConfig } from './support/memory-db.js'
import { fixtureHome } from './support/fixture-home.js'

const macHome = fixtureHome('mac', "o'neil")
const macOHome = fixtureHome('mac', 'o')

// Task 3f6ec8e2: an agent asking the operator for a decision hands over the exact Cockpit location
// of the approval and a verified operator command for each decision, never only a short id.

const APPROVAL = { id: '25b1dea9-1111-4222-8333-444455556666', workspaceId: 'codorq-runtime', requestType: 'orb2_change' }
const CLI = '/srv/codorq/dist/index.js'

test('the link names the exact approval and workspace, absolute only when the Cockpit address is known', () => {
  const path = approvalCockpitPath(APPROVAL)
  assert.equal(path, `/app?workspaceId=codorq-runtime&approvalId=${APPROVAL.id}#home/needs-you`)
  // The link names the approval's namespace, so a Cockpit whose default is another one opens it there.
  const other = buildApprovalOperatorLinks({ approval: APPROVAL, cliEntry: CLI, webBaseUrl: 'http://127.0.0.1:4180', namespace: 'other' })
  assert.equal(other.url, `http://127.0.0.1:4180/app?namespace=other&workspaceId=codorq-runtime&approvalId=${APPROVAL.id}#home/needs-you`)
  assert.equal(namespaceFromUrl(new URL(other.url), ['work', 'other'], 'work'), 'other')
  assert.equal(namespaceFromUrl(new URL(other.url), ['work'], 'work'), 'work', 'an unknown namespace falls back to the runtime default')
  assert.equal(namespaceFromUrl(new URL(`http://h${path}`), ['work', 'other'], 'work'), 'work')
  assert.equal(buildApprovalOperatorLinks({ approval: APPROVAL, cliEntry: CLI }).url, path, 'unknown Cockpit address stays relative')
  assert.equal(buildApprovalOperatorLinks({ approval: APPROVAL, cliEntry: CLI, webBaseUrl: 'http://127.0.0.1:4180/' }).url, `http://127.0.0.1:4180${path}`)
  assert.equal(cockpitBaseUrl('0.0.0.0', 4173), 'http://127.0.0.1:4173')
  assert.equal(cockpitBaseUrl('::', 4173), 'http://127.0.0.1:4173')
  assert.equal(cockpitBaseUrl('::1', 4173), 'http://[::1]:4173')
  assert.equal(cockpitBaseUrl('127.0.0.1', 4181), 'http://127.0.0.1:4181')
})

const WEB = 'http://127.0.0.1:4173'
const BOUND = `--workspace codorq-runtime --runtime ${WEB} --namespace work`

test('approve and deny commands are bound to the raising runtime and carry ! only for clients with a shell mode', () => {
  for (const family of ['claude', 'codex', 'opencode']) {
    const links = buildApprovalOperatorLinks({ approval: APPROVAL, family, cliEntry: CLI, webBaseUrl: `${WEB}/`, namespace: 'work' })
    assert.equal(links.shellModePrefix, true, family)
    assert.equal(links.approveCommand, `! node ${CLI} approval-approve ${APPROVAL.id} ${BOUND}`, family)
    assert.equal(links.denyCommand, `! node ${CLI} approval-deny ${APPROVAL.id} ${BOUND}`, family)
  }
  for (const family of ['antigravity', 'human', undefined]) {
    const links = buildApprovalOperatorLinks({ approval: APPROVAL, family, cliEntry: CLI, webBaseUrl: WEB, namespace: 'work' })
    assert.equal(links.shellModePrefix, false, String(family))
    assert.equal(links.approveCommand, `node ${CLI} approval-approve ${APPROVAL.id} ${BOUND}`, String(family))
  }
  const spaced = buildApprovalOperatorLinks({ approval: APPROVAL, family: 'claude', cliEntry: `${macHome}/Codorq runtime/dist/index.js`, webBaseUrl: WEB })
  assert.equal(spaced.denyCommand, `! node '${macOHome}'\\''neil/Codorq runtime/dist/index.js' approval-deny ${APPROVAL.id} --workspace codorq-runtime --runtime ${WEB}`)
  assert.match(spaced.note, /workflow approval/)
  assert.match(spaced.note, /not grant .*native command permission/)
})

test('no command is offered without a built CLI, without a known runtime address, or for an identity takeover', () => {
  const unbound = buildApprovalOperatorLinks({ approval: APPROVAL, family: 'claude', cliEntry: CLI })
  assert.equal(unbound.approveCommand, undefined, 'a command not bound to a runtime would decide in whatever store the shell selects')
  assert.match(unbound.commandsUnavailableReason ?? '', /does not know its Cockpit address/)
  const unbuilt = buildApprovalOperatorLinks({ approval: APPROVAL, family: 'claude', webBaseUrl: WEB })
  assert.equal(unbuilt.approveCommand, undefined)
  assert.equal(unbuilt.denyCommand, undefined)
  assert.match(unbuilt.commandsUnavailableReason ?? '', /no built CLI/)
  const takeover = buildApprovalOperatorLinks({ approval: { ...APPROVAL, requestType: 'identity_takeover' }, family: 'claude', cliEntry: CLI, webBaseUrl: WEB })
  assert.equal(takeover.approveCommand, undefined)
  assert.match(takeover.commandsUnavailableReason ?? '', /Cockpit only/)
  assert.ok(takeover.url.endsWith('#home/needs-you'))
})

test('the CLI entry is the built dist/index.js beside the bundled module, and absent when run from source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codorq-cli-entry-'))
  try {
    const chunk = pathToFileURL(join(dir, 'chunk-ABC.js')).href
    assert.equal(servingCliEntry(chunk), undefined)
    writeFileSync(join(dir, 'index.js'), '')
    assert.equal(servingCliEntry(chunk), join(dir, 'index.js'))
    assert.equal(servingCliEntry(), undefined, 'this test runs the module from src/core, where no built CLI sits')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function setup() {
  const db = new MemoryDb(partialMemoryConfig({ engine: 'sqlite', dataDir: ':memory:' }))
  await db.init()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'A', paths: ['/a'] })
  await service.upsertWorkspaceAsync({ id: 'ws-b', title: 'B', paths: ['/b'] })
  const a = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'], sessionId: 'sess-a' })
  const b = await service.registerAgentInstance({ workspaceId: 'ws-b', family: 'codex', roles: ['dev'], sessionId: 'sess-b' })
  const create = (workspaceId: string, agentId: string, sessionId: string, description: string) =>
    service.createApprovalRequestAsync({ workspaceId, agentId, sessionId, requestType: 'push', description })
  return { db, service, a, b, create }
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof ApprovalReferenceError, String(error))
    return error.code
  }
  assert.fail('expected a refusal')
}

test('an approval reference resolves to exactly one approval of the named workspace, or is refused', async () => {
  const { db, service, a, b, create } = await setup()
  try {
    const mine = await create('ws-a', a.id, 'sess-a', 'Push the fix')
    const theirs = await create('ws-b', b.id, 'sess-b', 'Their push')
    assert.equal((await findApprovalForOperator(service, { workspaceId: 'ws-a', reference: mine.id })).id, mine.id)
    assert.equal((await findApprovalForOperator(service, { workspaceId: 'ws-a', reference: mine.id.slice(0, 8).toUpperCase() })).id, mine.id)
    assert.equal(await refusal(findApprovalForOperator(service, { workspaceId: 'ws-a', reference: theirs.id })), 'wrong_workspace')
    assert.equal(await refusal(findApprovalForOperator(service, { workspaceId: 'ws-a', reference: '00000000' })), 'not_found')
    assert.equal(await refusal(findApprovalForOperator(service, { workspaceId: 'ws-a', reference: mine.id.slice(0, 7) })), 'invalid_reference')
    assert.equal(await refusal(findApprovalForOperator(service, { workspaceId: 'ws-a', reference: '%%%%%%%%' })), 'invalid_reference')

    // Two approvals sharing a prefix: rewrite ids so the collision is deterministic.
    const twin = await create('ws-a', a.id, 'sess-a', 'Second push')
    const sqlite = db.getAdapter().requireSqlite()
    sqlite.prepare('UPDATE approvals SET id = ? WHERE id = ?').run('abcdef01-0000-4000-8000-000000000001', mine.id)
    sqlite.prepare('UPDATE approvals SET id = ? WHERE id = ?').run('abcdef01-0000-4000-8000-000000000002', twin.id)
    assert.equal(await refusal(findApprovalForOperator(service, { workspaceId: 'ws-a', reference: 'abcdef01' })), 'ambiguous')
    assert.equal((await findApprovalForOperator(service, { workspaceId: 'ws-a', reference: 'abcdef01-0000-4000-8000-000000000002' })).description, 'Second push')

    // A resolved approval is still found, so the operator learns it was already decided.
    await service.resolveApprovalRequestAsync({ id: theirs.id, status: 'denied', decidedBy: 'operator-ui' }, { route: 'operator_ui' })
    assert.equal((await findApprovalForOperator(service, { workspaceId: 'ws-b', reference: theirs.id.slice(0, 8) })).status, 'denied')
  } finally {
    db.close()
  }
})


const execFileAsync = promisify(execFile)

async function cli(clientDir: string, args: string[]): Promise<{ code: number; body: Record<string, any> }> {
  // The operator's shell selects a different store than the serving runtime (finding 8e123348).
  const env = { ...process.env, CODORQ_DIR: clientDir, CODORQ_DB_ENGINE: 'sqlite', NODE_ENV: 'test' }
  try {
    const { stdout } = await execFileAsync('npx', ['tsx', 'src/index.ts', ...args], { env, encoding: 'utf-8' })
    return { code: 0, body: JSON.parse(stdout) }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    assert.ok(failed.stdout, `CLI produced no JSON: ${failed.stderr}`)
    return { code: failed.code ?? 1, body: JSON.parse(failed.stdout) }
  }
}

async function withStore<T>(dir: string, run: (service: MemoryService, db: MemoryDb) => Promise<T>): Promise<T> {
  const names = ['CODORQ_DIR', 'CODORQ_DB_ENGINE', 'NODE_ENV'] as const
  const previous = names.map((name) => process.env[name])
  process.env.CODORQ_DIR = dir
  process.env.CODORQ_DB_ENGINE = 'sqlite'
  process.env.NODE_ENV = 'test'
  try {
    const config = loadConfig()
    const db = new MemoryDb(config)
    await db.init()
    return await run(new MemoryService(db, partialServiceOptions({ namespace: config.namespace })), db)
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name]
      else process.env[name] = previous[index]
    })
  }
}

async function seed(service: MemoryService, dir: string, requestTypes: string[]) {
  mkdirSync(join(dir, 'proj-a'), { recursive: true })
  mkdirSync(join(dir, 'proj-b'), { recursive: true })
  await service.upsertWorkspaceAsync({ id: 'ws-a', title: 'A', paths: [join(dir, 'proj-a')] })
  await service.upsertWorkspaceAsync({ id: 'ws-b', title: 'B', paths: [join(dir, 'proj-b')] })
  const agent = await service.registerAgentInstance({ workspaceId: 'ws-a', family: 'claude', roles: ['dev'], sessionId: 'sess-a' })
  const other = await service.registerAgentInstance({ workspaceId: 'ws-b', family: 'claude', roles: ['dev'], sessionId: 'sess-b' })
  const ids: string[] = []
  for (const requestType of requestTypes) {
    const [workspaceId, agentId, sessionId] = requestType === 'foreign' ? ['ws-b', other.id, 'sess-b'] : ['ws-a', agent.id, 'sess-a']
    ids.push((await service.createApprovalRequestAsync({ workspaceId, agentId, sessionId, requestType: requestType === 'foreign' ? 'push' : requestType, description: requestType })).id)
  }
  return ids
}

test('approval-approve and approval-deny decide in the raising runtime, not in the store the shell selects', async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'codorq-approval-runtime-'))
  const clientDir = mkdtempSync(join(tmpdir(), 'codorq-approval-client-'))
  const shared = '5ca1ab1e-0000-4000-8000-000000000001'
  try {
    // The shell's own store holds an unrelated pending approval under the very same id.
    await withStore(clientDir, async (service, db) => {
      const [decoy] = await seed(service, clientDir, ['push'])
      db.getAdapter().requireSqlite().prepare('UPDATE approvals SET id = ? WHERE id = ?').run(shared, decoy)
      db.close()
    })
    await withStore(runtimeDir, async (service, db) => {
      const [approve, deny, foreign, takeover] = await seed(service, runtimeDir, ['push', 'push', 'foreign', 'identity_takeover'])
      db.getAdapter().requireSqlite().prepare('UPDATE approvals SET id = ? WHERE id = ?').run(shared, approve)
      const runtime = await startWebServer({ host: '127.0.0.1', port: 0, db, startIdleWakeTimer: false })
      const base = `http://127.0.0.1:${runtime.port}`
      try {
        const approved = await cli(clientDir, ['approval-approve', shared.slice(0, 8), '--workspace', 'ws-a', '--runtime', base, '--namespace', 'work'])
        assert.equal(approved.code, 0, JSON.stringify(approved.body))
        assert.deepEqual(approved.body.approval, { id: shared, workspaceId: 'ws-a', status: 'approved', decidedBy: 'operator-cli', decidedByKind: 'operator_cli' })

        const denied = await cli(clientDir, ['approval-deny', deny, '--workspace', 'ws-a', '--runtime', base, '--decided-by', 'operator-one'])
        assert.equal(denied.code, 0, JSON.stringify(denied.body))
        assert.equal(denied.body.approval.status, 'denied')

        const again = await cli(clientDir, ['approval-deny', shared, '--workspace', 'ws-a', '--runtime', base])
        assert.equal(again.code, 1)
        assert.match(again.body.error, /already approved/)
        const wrong = await cli(clientDir, ['approval-approve', foreign, '--workspace', 'ws-a', '--runtime', base])
        assert.equal(wrong.body.code, 'wrong_workspace')
        const takeoverRefusal = await cli(clientDir, ['approval-approve', takeover, '--workspace', 'ws-a', '--runtime', base])
        assert.match(takeoverRefusal.body.error, /decide it in the Cockpit/)
        const otherNamespace = await cli(clientDir, ['approval-approve', foreign, '--workspace', 'ws-b', '--runtime', base, '--namespace', 'elsewhere'])
        assert.equal(otherNamespace.body.code, 'not_found', 'the named namespace scopes the lookup')
      } finally {
        await runtime.close()
      }
      const unreachable = await cli(clientDir, ['approval-approve', foreign, '--workspace', 'ws-b', '--runtime', base])
      assert.equal(unreachable.code, 1)
      assert.match(unreachable.body.error, /not reachable, so nothing was decided/)

      const page = await service.listApprovalHistoryAsync({ limit: 10 })
      const byId = new Map(page.items.map((item) => [item.id, item]))
      assert.equal(byId.get(shared)?.metadata?.resolvedFrom, 'operator_cli')
      assert.equal(byId.get(deny)?.decidedBy, 'operator-one')
      assert.equal(byId.get(deny)?.decidedByKind, 'operator_cli')
      assert.equal(byId.get(foreign)?.status, 'pending', 'refusals decide nothing')
      assert.equal(byId.get(takeover)?.status, 'pending', 'takeovers stay Cockpit-only')
      db.close()
    })
    await withStore(clientDir, async (service, db) => {
      const decoy = (await service.listApprovalHistoryAsync({ idPrefix: shared, limit: 1 })).items[0]
      assert.equal(decoy?.status, 'pending', "the shell's own store is never touched")
      db.close()
    })
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true })
    rmSync(clientDir, { recursive: true, force: true })
  }
})
