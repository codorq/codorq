import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { defaultTmuxRunner, tmuxRunnerForSocket } from '../src/terminal/tmux-orchestrator.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixtureRoot } from './support/fixture-paths.js'

// Task 9ae1a432 against a real tmux server on its own socket. The runtime records the server a
// binding's pane lives on, a transport_dead identity whose pane still exists stays recoverable,
// the same identity is retired once that pane is closed, and a server that no longer answers
// retires nothing.

const WS = 'ws-phantom-per-server'
const hasTmux = spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0

// Fixture servers run on private sockets; an inherited client environment must not point at
// the operator's server.
const fixtureEnv = { ...process.env }
delete fixtureEnv.TMUX
delete fixtureEnv.TMUX_PANE

class PostgresUnavailable extends Error {}

function runTmux(socket: string, ...args: string[]) {
  return spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8', env: fixtureEnv })
}

function tmux(socket: string, ...args: string[]): string {
  const result = runTmux(socket, ...args)
  assert.equal(result.status, 0, `tmux ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

interface FixtureServer {
  socket: string
  sessionId: string
  pid: string
  dev: number
  ino: number
}

function startFixtureServer(dir: string, socket: string, session: string): FixtureServer {
  assert.ok(socket.startsWith(`${dir}/`), `fixture socket ${socket} is outside its owned directory ${dir}`)
  assert.equal(existsSync(socket), false, `fixture socket ${socket} existed before the fixture created it`)
  const sessionId = tmux(socket, 'new-session', '-d', '-P', '-F', '#{session_id}', '-s', session, 'sleep 600')
  const stat = lstatSync(socket)
  assert.ok(stat.isSocket() && !stat.isSymbolicLink(), `fixture socket ${socket} is not a plain socket`)
  // One field per query: tmux 3.3a renders a tab inside a display-message format as '_'.
  const socketPath = tmux(socket, 'display-message', '-p', '-t', sessionId, '#{socket_path}')
  const pid = tmux(socket, 'display-message', '-p', '-t', sessionId, '#{pid}')
  assert.equal(realpathSync(socketPath), socket, 'the fixture server answers on its own socket')
  return { socket, sessionId, pid, dev: stat.dev, ino: stat.ino }
}

// Removes only the fixture's own session after proving the server is the one it started.
// A failed check throws and leaves the server and its directory in place as evidence.
function stopFixtureServer(server: FixtureServer): void {
  const stat = lstatSync(server.socket)
  assert.ok(stat.dev === server.dev && stat.ino === server.ino, `fixture socket ${server.socket} was replaced`)
  assert.equal(tmux(server.socket, 'display-message', '-p', '-t', server.sessionId, '#{pid}'), server.pid,
    `fixture socket ${server.socket} is served by another tmux server`)
  assert.deepEqual(tmux(server.socket, 'list-sessions', '-F', '#{session_id}').split('\n'), [server.sessionId],
    `fixture server ${server.socket} holds sessions it did not create`)
  const paneSessions = new Set(tmux(server.socket, 'list-panes', '-a', '-F', '#{session_id}').split('\n'))
  assert.deepEqual([...paneSessions], [server.sessionId], `fixture server ${server.socket} holds panes outside its session`)
  tmux(server.socket, 'kill-session', '-t', server.sessionId)
  const remaining = runTmux(server.socket, 'list-sessions', '-F', '#{session_id}')
  assert.ok(remaining.status !== 0 || !remaining.stdout.trim(), `fixture server ${server.socket} still holds sessions`)
}

function startPrimaryFixture(dir: string, socket: string) {
  const server = startFixtureServer(dir, socket, 'tns-cqps')
  try {
    tmux(socket, 'split-window', '-d', '-t', server.sessionId, 'sleep 600')
    const [boundPane, otherPane] = tmux(socket, 'list-panes', '-t', server.sessionId, '-F', '#{pane_id}').split('\n')
    return { server, boundPane, otherPane }
  } catch (error) {
    stopFixtureServer(server)
    throw error
  }
}

async function setup(engine: 'sqlite' | 'postgres') {
  let db: Awaited<ReturnType<typeof createTestMemoryDb>>
  try {
    db = await createTestMemoryDb({ dbEngine: engine })
  } catch (error) {
    if (engine === 'postgres') throw new PostgresUnavailable((error as Error).message)
    throw error
  }
  // Not under testFixtureRoot(): its exit handler removes the root unconditionally, which would
  // discard a directory that a refused teardown leaves behind as evidence.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cqps-')))
  const socket = join(dir, 's')
  let primary: ReturnType<typeof startPrimaryFixture>
  try {
    primary = startPrimaryFixture(dir, socket)
  } catch (error) {
    await db.close()
    throw error
  }
  const { boundPane, otherPane } = primary
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixtureRoot(),
    tmuxRunner: tmuxRunnerForSocket(socket, defaultTmuxRunner)
  } as any)
  const exec = async (sql: string, params: unknown[]) => {
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') {
      adapter.requireSqlite().prepare(sql).run(...params)
      return
    }
    let index = 0
    await adapter.requirePostgres().query(sql.replace(/\?/g, () => `$${++index}`), params)
  }
  const socketOf = async (bindingId: string) => {
    const adapter = db.getAdapter()
    if (adapter.engine === 'sqlite') {
      return (adapter.requireSqlite().prepare('SELECT tmux_socket_path AS s FROM terminal_bindings WHERE id = ?').get(bindingId) as { s: string | null }).s
    }
    return (await adapter.requirePostgres().query<{ s: string | null }>('SELECT tmux_socket_path AS s FROM terminal_bindings WHERE id = $1', [bindingId])).rows[0]?.s ?? null
  }
  await service.upsertWorkspaceAsync({ id: WS, title: 'Phantom per server', paths: ['/tmp/ws-phantom-per-server'] })
  // The binding's session process runs in the bound pane, as an agent started inside it does.
  const bind = async (sessionId: string) => {
    const agent = await service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId })
    const panePid = Number(tmux(socket, 'display-message', '-p', '-t', boundPane, '#{pane_pid}'))
    await service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId, pid: panePid })
    const binding = await service.createTerminalBinding({
      workspaceId: WS, agentId: agent.id, sessionId, tmuxSessionName: 'tns-cqps', tmuxWindowIndex: 0, tmuxPaneIndex: 0, tmuxPaneId: boundPane
    })
    await exec("UPDATE terminal_bindings SET status = 'transport_dead' WHERE id = ?", [binding.id])
    return { agent, binding }
  }
  const cleanup = async (...extraServers: FixtureServer[]) => {
    try {
      for (const server of [...extraServers, primary.server]) stopFixtureServer(server)
    } finally {
      await db.close()
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return { db, service, dir, socket, boundPane, otherPane, exec, socketOf, bind, cleanup }
}

for (const engine of ['sqlite', 'postgres'] as const) {
  test(`${engine}: a transport_dead identity is kept while its pane lives and retired once it is closed on its own server`, { skip: !hasTmux }, async (t) => {
    let s: Awaited<ReturnType<typeof setup>>
    try {
      s = await setup(engine)
    } catch (error) {
      if (error instanceof PostgresUnavailable) return t.skip(`no reachable Postgres: ${error.message}`)
      throw error
    }
    try {
      const { agent, binding } = await s.bind('sess-per-server-closed')
      assert.equal(await s.socketOf(binding.id), tmux(s.socket, 'display-message', '-p', '-t', s.boundPane, '#{socket_path}'))

      await s.service.expireStaleAgents(WS)
      assert.equal((await s.service.getAgentInstanceByIdAsync(agent.id))?.status, 'active', 'a lost transport in a live pane stays recoverable')

      tmux(s.socket, 'kill-pane', '-t', s.boundPane)
      await s.service.expireStaleAgents(WS)
      const retired = await s.service.getAgentInstanceByIdAsync(agent.id)
      assert.notEqual(retired?.status, 'active')
      assert.equal(retired?.exitReason, 'dead-pane')
    } finally {
      await s.cleanup()
    }
  })

  test(`${engine}: a binding whose tmux server no longer answers retires nothing`, { skip: !hasTmux }, async (t) => {
    let s: Awaited<ReturnType<typeof setup>>
    try {
      s = await setup(engine)
    } catch (error) {
      if (error instanceof PostgresUnavailable) return t.skip(`no reachable Postgres: ${error.message}`)
      throw error
    }
    try {
      const { agent, binding } = await s.bind('sess-per-server-unreachable')
      await s.exec('UPDATE terminal_bindings SET tmux_socket_path = ? WHERE id = ?', [join(s.socket, '..', 'gone'), binding.id])

      await s.service.expireStaleAgents(WS)
      assert.equal((await s.service.getAgentInstanceByIdAsync(agent.id))?.status, 'active')
    } finally {
      await s.cleanup()
    }
  })

  // Finding d8ebc372: a %id is local to one server, so an equal id on the runtime's server is not the
  // agent's pane. The runtime must not record its own server for it, and closing that unrelated pane
  // must not retire an identity whose real pane is alive on another server.
  test(`${engine}: an equal pane id on the runtime's server is not the agent's pane on another server`, { skip: !hasTmux }, async (t) => {
    let s: Awaited<ReturnType<typeof setup>>
    try {
      s = await setup(engine)
    } catch (error) {
      if (error instanceof PostgresUnavailable) return t.skip(`no reachable Postgres: ${error.message}`)
      throw error
    }
    const agentSocket = join(s.dir, 'b')
    let agentServer: FixtureServer | undefined
    try {
      agentServer = startFixtureServer(s.dir, agentSocket, 'tns-cqps-b')
      const agentPane = tmux(agentSocket, 'list-panes', '-t', agentServer.sessionId, '-F', '#{pane_id}')
      assert.equal(agentPane, s.boundPane, 'precondition: the same %id exists on both servers')
      const agentPanePid = Number(tmux(agentSocket, 'display-message', '-p', '-t', agentPane, '#{pane_pid}'))
      const agent = await s.service.registerAgentInstance({ workspaceId: WS, family: 'codex', roles: ['dev'], sessionId: 'sess-other-server' })
      await s.service.startRuntimeSessionAsync({ workspaceId: WS, agentId: agent.id, sessionId: 'sess-other-server', pid: agentPanePid })
      const binding = await s.service.createTerminalBinding({
        workspaceId: WS, agentId: agent.id, sessionId: 'sess-other-server', tmuxSessionName: 'tns-cqps-b', tmuxWindowIndex: 0, tmuxPaneIndex: 0, tmuxPaneId: agentPane
      })
      assert.equal(await s.socketOf(binding.id), null, "the runtime's server is not recorded for a pane it cannot prove is there")
      await s.exec("UPDATE terminal_bindings SET status = 'transport_dead' WHERE id = ?", [binding.id])

      tmux(s.socket, 'kill-pane', '-t', s.boundPane)
      await s.service.expireStaleAgents(WS)
      assert.equal((await s.service.getAgentInstanceByIdAsync(agent.id))?.status, 'active', 'its pane on the other server is alive, so it stays recoverable')
    } finally {
      await s.cleanup(...(agentServer ? [agentServer] : []))
    }
  })
}
