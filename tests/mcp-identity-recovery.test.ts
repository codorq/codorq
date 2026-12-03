import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { IDENTITY_PANE_FORMAT, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import {
  PANE,
  FOREIGN_MACHINE,
  OTHER_PANE,
  IN_PANE_PID,
  paneRunner,
  pathTabsRunner,
  openTransport,
  callTool,
  createIdentityHarnessSuite,
  structuredCheckpoint,
  mint,
  setAgentStatus,
  removeRuntimeSession,
  setBindingStatus,
  makeBindingLegacyOnly,
  recordPreBootProcess
} from './support/identity-adopt-harness.js'

const withHarness = createIdentityHarnessSuite()

// Keep each identity fixture group under the unchanged 60s file deadline.
// Both SQLite and Postgres cases retain their original assertions and cleanup.

for (const dbEngine of ['sqlite', 'postgres'] as const) {
  test(`unplanned host reboot recovers a dead transport despite recycled source pane id (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'unplanned-reboot-same-conversation'
      const agentId = await h.hookRegister(sessionId, PANE, ['lead', 'dev'])
      await h.service.setWorkspaceLeadAsync({ workspaceId: h.workspaceId, agentId, actorAgentId: agentId })
      const workspaceBefore = await h.service.getWorkspaceByIdAsync(h.workspaceId)
      const list = await h.service.upsertTaskListAsync({ id: 'crash-work', title: 'Crash work', metadata: { workspaceId: h.workspaceId } })
      const durableTask = await h.service.createTaskAsync({ listId: list.id, title: 'Pre-crash durable work', status: 'draft' })
      const agentBefore = await h.service.getAgentInstanceByIdAsync(agentId)
      const bootTime = Date.now() - 60_000
      await recordPreBootProcess(h, agentId, sessionId, bootTime)
      await setBindingStatus(h, agentId, 'transport_dead')
      await setAgentStatus(h, agentId, 'expired')
      ;(h.service as any).options.hostBootTimeReader = () => bootTime
      // Both numbers exist in the NEW tmux server; PANE is now an unrelated shell.
      ;(h.service as any).options.tmuxRunner = paneRunner([PANE, OTHER_PANE])
      const before = await h.service.getTerminalBinding(agentId, h.workspaceId)
      assert.equal((await mint(h, agentId, OTHER_PANE, sessionId, IN_PANE_PID[PANE])).ok, false)
      assert.equal((await mint(h, agentId, OTHER_PANE, 'wrong-conversation')).ok, false)
      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(proof.ok, JSON.stringify(proof))
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before, 'mint is non-mutating')
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }),
        { ok: true, runtimeSessionId: sessionId })
      assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.primaryPaneId, OTHER_PANE)
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.status, 'live')
      assert.deepEqual((await h.service.getAgentInstanceByIdAsync(agentId))?.roles, agentBefore?.roles)
      const workspaceAfter = await h.service.getWorkspaceByIdAsync(h.workspaceId)
      assert.equal(workspaceAfter?.leadAgentId, workspaceBefore?.leadAgentId)
      assert.equal(workspaceAfter?.leadState, workspaceBefore?.leadState)
      assert.equal((await h.service.getTaskByIdAsync(durableTask.id))?.status, durableTask.status)
      assert.equal((await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })).length, 1)
      assert.equal((await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof })).ok, false)
    }, { dbEngine })
  })

  test(`same-socket tmux restart needs a dead process and a verified new server lifetime (${dbEngine})`, async () => {
    for (const state of ['restarted', 'live-process', 'wrong-socket', 'unknown-server', 'same-server'] as const) {
      await withHarness(async (h) => {
        const sessionId = `tmux-lifetime-${state}`
        const agentId = await h.hookRegister(sessionId, PANE)
        const serverStart = Math.floor((Date.now() - 60_000) / 1000) * 1000
        await recordPreBootProcess(h, agentId, sessionId, serverStart)
        await setBindingStatus(h, agentId, 'transport_dead')
        const adapter = h.service.getAdapter()
        const socket = state === 'wrong-socket' ? '/tmp/another-tmux.sock' : '/tmp/test-tmux.sock'
        const pid = state === 'live-process' ? process.pid : 4194303
        if (adapter.engine === 'sqlite') {
          adapter.requireSqlite().prepare('UPDATE terminal_bindings SET tmux_socket_path = ?, last_heartbeat_at = ? WHERE agent_id = ?')
            .run(socket, new Date(serverStart - 10_000).toISOString(), agentId)
          adapter.requireSqlite().prepare('UPDATE sessions SET pid = ? WHERE id = ?').run(pid, sessionId)
        } else {
          await adapter.requirePostgres().query('UPDATE terminal_bindings SET tmux_socket_path = $1, last_heartbeat_at = $2 WHERE agent_id = $3',
            [socket, new Date(serverStart - 10_000).toISOString(), agentId])
          await adapter.requirePostgres().query('UPDATE sessions SET pid = $1 WHERE id = $2', [pid, sessionId])
        }
        ;(h.service as any).options.hostBootTimeReader = () => null
        const normal = paneRunner([PANE, OTHER_PANE])
        ;(h.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) => {
          if (args.includes('#{socket_path}')) return { status: 0, stdout: '/tmp/test-tmux.sock', stderr: '' }
          if (args.includes('#{start_time}')) return {
            status: state === 'unknown-server' ? 1 : 0,
            stdout: String((serverStart - (state === 'same-server' ? 120_000 : 0)) / 1000), stderr: ''
          }
          return normal(args)
        }
        const proof = await mint(h, agentId, OTHER_PANE, sessionId)
        if (state === 'restarted') {
          assert.ok(proof.ok, JSON.stringify(proof))
          assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }),
            { ok: true, runtimeSessionId: sessionId })
        } else {
          assert.deepEqual(proof, { ok: false, reason: 'terminal_binding_not_live' }, state)
        }
      }, { dbEngine })
    }
  })

  test(`crash recovery fails closed without trustworthy local pre-boot process evidence (${dbEngine})`, async () => {
    for (const invalid of ['unknown', 'throw', 'future', 'foreign-host', 'no-machine-id', 'missing-start', 'new-binding'] as const) {
      await withHarness(async (h) => {
        const sessionId = `boot-evidence-${invalid}`
        const agentId = await h.hookRegister(sessionId, PANE)
        const bootTime = Date.now() - 60_000
        await recordPreBootProcess(h, agentId, sessionId, bootTime)
        await setBindingStatus(h, agentId, 'transport_dead')
        ;(h.service as any).options.hostBootTimeReader = () => {
          if (invalid === 'throw') throw new Error('kernel probe refused')
          return invalid === 'unknown' ? null : invalid === 'future' ? Date.now() + 60_000 : bootTime
        }
        const adapter = h.service.getAdapter()
        const sql = invalid === 'foreign-host' ? `UPDATE sessions SET host_machine_id = '${FOREIGN_MACHINE}' WHERE id = `
          : invalid === 'no-machine-id' ? 'UPDATE sessions SET host_machine_id = NULL WHERE id = '
          : invalid === 'missing-start' ? 'UPDATE sessions SET process_start_time = NULL WHERE id = ' : null
        if (sql) {
          if (adapter.engine === 'sqlite') adapter.requireSqlite().prepare(sql + '?').run(sessionId)
          else await adapter.requirePostgres().query(sql + '$1', [sessionId])
        }
        if (invalid === 'new-binding') {
          if (adapter.engine === 'sqlite') adapter.requireSqlite().prepare('UPDATE terminal_bindings SET created_at = ? WHERE agent_id = ?').run(new Date().toISOString(), agentId)
          else await adapter.requirePostgres().query('UPDATE terminal_bindings SET created_at = $1 WHERE agent_id = $2', [new Date().toISOString(), agentId])
        }
        assert.deepEqual(await mint(h, agentId, OTHER_PANE, sessionId), { ok: false, reason: 'terminal_binding_not_live' }, invalid)
        assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.primaryPaneId, PANE)
      }, { dbEngine })
    }
  })

  test(`crash proof rechecks the boot boundary inside the adoption lock (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'boot-proof-locked-race'
      const agentId = await h.hookRegister(sessionId, PANE)
      const bootTime = Date.now() - 60_000
      await recordPreBootProcess(h, agentId, sessionId, bootTime)
      await setBindingStatus(h, agentId, 'transport_dead')
      ;(h.service as any).options.hostBootTimeReader = () => bootTime
      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(proof.ok, JSON.stringify(proof))
      const before = await h.service.getTerminalBinding(agentId, h.workspaceId)
      const verify = (h.service as any).verifyIdentityProofPaneAsync.bind(h.service)
      let calls = 0
      ;(h.service as any).verifyIdentityProofPaneAsync = async (input: unknown) => {
        if (++calls === 2) (h.service as any).options.hostBootTimeReader = () => null
        return verify(input)
      }
      await assert.rejects(h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }), /terminal_binding_not_live/)
      assert.equal(calls, 2)
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before)
    }, { dbEngine })
  })

  test(`crash recovery cannot steal a current destination in another workspace (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'boot-cross-workspace-source'
      const agentId = await h.hookRegister(sessionId, PANE)
      const bootTime = Date.now() - 60_000
      await recordPreBootProcess(h, agentId, sessionId, bootTime)
      await setBindingStatus(h, agentId, 'transport_dead')
      ;(h.service as any).options.hostBootTimeReader = () => bootTime
      await h.service.upsertWorkspaceAsync({ id: 'other-workspace', title: 'other', paths: ['/tmp/other'] })
      h.setProcessFamily('codex')
      const other = await h.service.registerAgentInstance({ workspaceId: 'other-workspace', family: 'codex', roles: ['dev'], sessionId: 'new-owner-session' })
      await h.service.startRuntimeSessionAsync({ workspaceId: 'other-workspace', agentId: other.id, sessionId: 'new-owner-session', primaryPaneId: OTHER_PANE })
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, sessionId), { ok: false, reason: 'current_pane_occupied' })
      assert.equal((await h.service.getRuntimeSessionByIdAsync('new-owner-session'))?.agentId, other.id)
    }, { dbEngine })
  })

  test(`dead transport recovers only its exact same-session pane (${dbEngine})`, async (t) => {
    for (const state of ['active', 'expired', 'missing'] as const) await t.test(state, async () => {
      await withHarness(async (h) => {
        const sessionId = `dead-transport-${state}`
        const agentId = await h.hookRegister(sessionId, PANE)
        await setBindingStatus(h, agentId, 'transport_dead')
        if (state !== 'active') await setAgentStatus(h, agentId, 'expired')
        if (state === 'missing') await removeRuntimeSession(h, sessionId)
        const before = await h.service.getTerminalBinding(agentId, h.workspaceId)
        assert.equal((await mint(h, agentId, PANE, sessionId, IN_PANE_PID[OTHER_PANE])).ok, false)
        assert.equal((await mint(h, agentId, PANE, 'another-session')).ok, false)
        ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
        assert.equal((await mint(h, agentId, OTHER_PANE, sessionId)).ok, false, 'dead binding cannot authorize a pane move')
        ;(h.service as any).options.tmuxRunner = paneRunner([PANE, OTHER_PANE])
        assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before)

        const proof = await mint(h, agentId, PANE, sessionId)
        assert.ok(proof.ok, JSON.stringify(proof))
        assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before, 'mint does not revive identity')
        const transport = await openTransport(h.base)
        const adopted = await callTool(h.base, transport, 'identity_adopt', { workspaceId: h.workspaceId, agentId, proof: proof.proof })
        assert.equal(adopted.ok, true, JSON.stringify(adopted))
        assert.equal(adopted.agentId, agentId)
        assert.equal(adopted.sessionId, sessionId)
        assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.status, 'live')
        assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'active')
        assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.primaryPaneId, PANE)
        assert.equal((await callTool(h.base, transport, 'workspace_my_work', { workspaceId: h.workspaceId, agentId })).data?.ok, true)
        assert.equal((await callTool(h.base, transport, 'capture_checkpoint', structuredCheckpoint(h.workspaceId, 'recovered-task'))).perAgentCheckpoint, 'written')
        assert.equal((await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof })).ok, false, 'proof is single-use')
        assert.equal((await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true })).length, 1)
      }, { dbEngine })
    })
  })

  test(`dead transport proof refuses replacement at adoption and locked recheck (${dbEngine})`, async () => {
    for (const locked of [false, true]) await withHarness(async (h) => {
      const sessionId = `dead-replacement-race-${locked}`
      const agentId = await h.hookRegister(sessionId, PANE)
      await setBindingStatus(h, agentId, 'transport_dead')
      const proof = await mint(h, agentId, PANE, sessionId)
      assert.ok(proof.ok, JSON.stringify(proof))
      if (locked) {
        const start = h.service.startRuntimeSessionAsync.bind(h.service)
        let starts = 0
        ;(h.service as any).startRuntimeSessionAsync = async (input: any, context: any) => {
          starts++
          await setBindingStatus(h, agentId, 'replaced')
          return start(input, context)
        }
        await assert.rejects(h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }), /recoverable terminal binding/)
        assert.equal(starts, 1)
      } else {
        await setBindingStatus(h, agentId, 'replaced')
        assert.equal((await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof })).ok, false)
      }
      assert.equal(await h.service.getTerminalBinding(agentId, h.workspaceId), null, 'replaced row stays unavailable')
      assert.equal((await mint(h, agentId, PANE, sessionId)).ok, false)
    }, { dbEngine })
  })

  test(`dead transport recovery refuses a foreign occupant and planned-offline session (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'dead-occupied-session'
      const agentId = await h.hookRegister(sessionId, PANE)
      await setBindingStatus(h, agentId, 'transport_dead')
      const proof = await mint(h, agentId, PANE, sessionId)
      assert.ok(proof.ok)
      const occupantId = await h.hookRegister('foreign-occupant', OTHER_PANE)
      const adapter = h.service.getAdapter()
      if (adapter.engine === 'sqlite') {
        adapter.requireSqlite().prepare('UPDATE terminal_bindings SET tmux_pane_id = ?, tmux_pane_index = 0 WHERE agent_id = ?').run(PANE, occupantId)
        adapter.requireSqlite().prepare("UPDATE sessions SET metadata_json = json_set(metadata_json, '$.primaryPaneId', ?) WHERE id = ?").run(PANE, 'foreign-occupant')
      } else {
        await adapter.requirePostgres().query('UPDATE terminal_bindings SET tmux_pane_id = $1, tmux_pane_index = 0 WHERE agent_id = $2', [PANE, occupantId])
        await adapter.requirePostgres().query("UPDATE sessions SET metadata_json = jsonb_set(metadata_json::jsonb, '{primaryPaneId}', to_jsonb($1::text))::text WHERE id = $2", [PANE, 'foreign-occupant'])
      }
      const before = await h.service.getTerminalBinding(agentId, h.workspaceId)
      assert.deepEqual(await mint(h, agentId, PANE, sessionId), { ok: false, reason: 'current_pane_occupied' })
      assert.equal((await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof })).ok, false)
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before)
      assert.equal((await h.service.getRuntimeSessionByIdAsync('foreign-occupant'))?.agentId, occupantId)
    }, { dbEngine })
    await withHarness(async (h) => {
      const sessionId = 'dead-planned-offline'
      const agentId = await h.hookRegister(sessionId, PANE)
      await setBindingStatus(h, agentId, 'transport_dead')
      await setAgentStatus(h, agentId, 'expired')
      const adapter = h.service.getAdapter()
      if (adapter.engine === 'sqlite') {
        adapter.requireSqlite().prepare("UPDATE sessions SET status = 'planned_offline' WHERE id = ?").run(sessionId)
      } else {
        await adapter.requirePostgres().query("UPDATE sessions SET status = 'planned_offline' WHERE id = $1", [sessionId])
      }
      const before = await h.service.getTerminalBinding(agentId, h.workspaceId)
      assert.equal((await mint(h, agentId, PANE, sessionId)).ok, false)
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), before)
      assert.equal((await h.service.getRuntimeSessionByIdAsync(sessionId))?.status, 'planned_offline')
    }, { dbEngine })
  })

  test(`tab-containing current paths never mark a live source dead (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'path-tabs-live-source'
      const agentId = await h.hookRegister(sessionId, PANE)
      ;(h.service as any).options.tmuxRunner = pathTabsRunner()
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, sessionId), { ok: false, reason: 'previous_pane_still_live' })
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.tmuxPaneId, PANE)
    }, { dbEngine })
  })

  test(`tab-containing paths cannot authorize adoption or its locked recheck (${dbEngine})`, async () => {
    for (const locked of [false, true]) await withHarness(async (h) => {
      const sessionId = `path-tabs-adopt-${locked}`
      const agentId = await h.hookRegister(sessionId, PANE)
      ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(proof.ok)
      const sessionBefore = await h.service.getRuntimeSessionByIdAsync(sessionId)
      const bindingBefore = await h.service.getTerminalBinding(agentId, h.workspaceId)
      if (locked) {
        const verify = (h.service as any).verifyIdentityProofPaneAsync.bind(h.service)
        let calls = 0
        ;(h.service as any).verifyIdentityProofPaneAsync = async (input: unknown) => {
          if (++calls === 2) (h.service as any).options.tmuxRunner = pathTabsRunner()
          return verify(input)
        }
        await assert.rejects(h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }), /previous_pane_still_live/)
        assert.equal(calls, 2)
      } else {
        ;(h.service as any).options.tmuxRunner = pathTabsRunner()
        assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }), { ok: false, code: 'identity_proof_invalid' })
      }
      assert.deepEqual(await h.service.getRuntimeSessionByIdAsync(sessionId), sessionBefore)
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), bindingBefore)
    }, { dbEngine })
  })

  test(`tab-containing paths cannot authorize expired replacement with stable or legacy source (${dbEngine})`, async () => {
    for (const legacy of [false, true]) await withHarness(async (h) => {
      const sessionId = `path-tabs-replacement-${legacy}`
      const agentId = await h.hookRegister(sessionId, PANE)
      await setAgentStatus(h, agentId, 'expired')
      if (legacy) await makeBindingLegacyOnly(h, agentId)
      await removeRuntimeSession(h, sessionId)
      ;(h.service as any).options.tmuxRunner = pathTabsRunner()
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'restored-hook'), { ok: false, reason: 'previous_pane_still_live' })
      assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'expired')
      assert.equal(await h.service.getRuntimeSessionByIdAsync(sessionId), null)
    }, { dbEngine })
  })

  test(`reviewer repro: intermittent source inspection errors cannot authorize a live-pane move (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister('reviewer-probe-error', PANE)
      const normal = paneRunner([PANE, OTHER_PANE])
      let listCalls = 0
      ;(h.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === 'list-panes' && ++listCalls % 3 === 0) {
          return { status: 1, stdout: '', stderr: 'temporary tmux inspection failure' }
        }
        return normal(args)
      }
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'reviewer-probe-error'), { ok: false, reason: 'previous_pane_still_live' })
      assert.equal(listCalls, 1, 'one successful snapshot verifies source and destination together')
      assert.equal((await h.service.getRuntimeSessionByIdAsync('reviewer-probe-error'))?.primaryPaneId, PANE)
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.tmuxPaneId, PANE)
    }, { dbEngine })
  })

  test(`tmux inspection failure refuses mint and adoption without moving identity (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'snapshot-error-session'
      const agentId = await h.hookRegister(sessionId, PANE)
      const healthy = paneRunner([OTHER_PANE])
      ;(h.service as any).options.tmuxRunner = healthy
      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(proof.ok)
      const sessionBefore = await h.service.getRuntimeSessionByIdAsync(sessionId)
      const bindingBefore = await h.service.getTerminalBinding(agentId, h.workspaceId)
      const agentBefore = await h.service.getAgentInstanceByIdAsync(agentId)
      ;(h.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) => args[0] === 'list-panes'
        ? { status: 1, stdout: '', stderr: 'temporary inspection failure' } : healthy(args)
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, sessionId), { ok: false, reason: 'previous_pane_unverifiable' })
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }), { ok: false, code: 'identity_proof_invalid' })
      assert.deepEqual(await h.service.getRuntimeSessionByIdAsync(sessionId), sessionBefore)
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), bindingBefore)
      assert.deepEqual(await h.service.getAgentInstanceByIdAsync(agentId), agentBefore)
      ;(h.service as any).options.tmuxRunner = healthy
      // Refused adoption still burns its single-use credential; healthy recovery needs a new mint.
      assert.equal((await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof })).ok, false)
      const retry = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(retry.ok)
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: retry.proof }), { ok: true, runtimeSessionId: sessionId })
    }, { dbEngine })
  })

  test(`tmux inspection failure under the adoption lock refuses the move (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'locked-snapshot-error'
      const agentId = await h.hookRegister(sessionId, PANE)
      const healthy = paneRunner([OTHER_PANE])
      ;(h.service as any).options.tmuxRunner = healthy
      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(proof.ok)
      const sessionBefore = await h.service.getRuntimeSessionByIdAsync(sessionId)
      const bindingBefore = await h.service.getTerminalBinding(agentId, h.workspaceId)
      const verify = (h.service as any).verifyIdentityProofPaneAsync.bind(h.service)
      let verifications = 0
      ;(h.service as any).verifyIdentityProofPaneAsync = async (input: unknown) => {
        if (++verifications === 2) {
          ;(h.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) => args[0] === 'list-panes'
            ? { status: 1, stdout: '', stderr: 'inspection failed inside lock' } : healthy(args)
        }
        return verify(input)
      }
      await assert.rejects(h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }), /previous_pane_unverifiable/)
      assert.equal(verifications, 2, 'the second verification is the locked pre-mutation check')
      assert.deepEqual(await h.service.getRuntimeSessionByIdAsync(sessionId), sessionBefore)
      assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), bindingBefore)
    }, { dbEngine })
  })

  for (const legacy of [false, true]) {
    test(`inspection errors refuse expired missing-session replacement (${dbEngine}, legacy=${legacy})`, async () => {
      await withHarness(async (h) => {
        const sessionId = 'replacement-snapshot-error'
        const agentId = await h.hookRegister(sessionId, PANE)
        await setAgentStatus(h, agentId, 'expired')
        if (legacy) await makeBindingLegacyOnly(h, agentId)
        await removeRuntimeSession(h, sessionId)
        const bindingBefore = await h.service.getTerminalBinding(agentId, h.workspaceId)
        const normal = paneRunner([PANE, OTHER_PANE])
        ;(h.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) => args[0] === 'list-panes'
          ? { status: null, stdout: '', stderr: 'timed out', signal: 'SIGTERM' } : normal(args)
        assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'restored-hook'), { ok: false, reason: 'previous_pane_unverifiable' })
        assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'expired')
        assert.equal(await h.service.getRuntimeSessionByIdAsync(sessionId), null)
        assert.deepEqual(await h.service.getTerminalBinding(agentId, h.workspaceId), bindingBefore)
      }, { dbEngine })
    })
  }

  test(`legacy coordinate liveness comes from the snapshot, not failed display-message (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'legacy-display-error'
      const agentId = await h.hookRegister(sessionId, PANE)
      await setAgentStatus(h, agentId, 'expired')
      await makeBindingLegacyOnly(h, agentId)
      await removeRuntimeSession(h, sessionId)
      const normal = paneRunner([PANE, OTHER_PANE])
      ;(h.service as any).options.tmuxRunner = (args: ReadonlyArray<string>) => args[0] === 'display-message' && args.includes('#{pane_dead}')
        ? { status: 1, stdout: '', stderr: 'temporary coordinate inspection failure' } : normal(args)
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'restored-hook'), { ok: false, reason: 'previous_pane_still_live' })
    }, { dbEngine })
  })

  test(`same-session proof recovery refuses while the recorded old pane is still live (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister('still-live-hook-session', PANE)
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, 'still-live-hook-session'), {
        ok: false,
        reason: 'previous_pane_still_live'
      })
      assert.equal((await h.service.getRuntimeSessionByIdAsync('still-live-hook-session'))?.primaryPaneId, PANE)
    }, { dbEngine })
  })

  test(`a successfully inspected dead source permits recovery but a dead destination does not (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const sessionId = 'dead-pane-snapshot'
      const agentId = await h.hookRegister(sessionId, PANE)
      const normal = paneRunner([PANE, OTHER_PANE])
      const deadRunner = (deadPane: string): TmuxRunner => (args) => {
        const result = normal(args)
        if (args[0] !== 'list-panes') return result
        if (args.includes(IDENTITY_PANE_FORMAT)) return {
          ...result,
          stdout: result.stdout.split('\n').map((line) => {
            const fields = line.split('|')
            fields[4] = fields[0] === deadPane ? '1' : '0'
            return fields.join('|')
          }).join('\n')
        }
        return { ...result, stdout: result.stdout.split('\n').map((line) => `${line}\tclaude\t\t${line.startsWith(`${deadPane}\t`) ? '1' : '0'}`).join('\n') }
      }
      ;(h.service as any).options.tmuxRunner = deadRunner(OTHER_PANE)
      assert.deepEqual(await mint(h, agentId, OTHER_PANE, sessionId), { ok: false, reason: 'pane_not_live' })
      ;(h.service as any).options.tmuxRunner = deadRunner(PANE)
      const proof = await mint(h, agentId, OTHER_PANE, sessionId)
      assert.ok(proof.ok)
      assert.deepEqual(await h.service.adoptIdentityProofAsync({ workspaceId: h.workspaceId, agentId, proof: proof.proof }), { ok: true, runtimeSessionId: sessionId })
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.tmuxPaneId, OTHER_PANE)
    }, { dbEngine })
  })

  test(`same-session proof recovery moves to a new pane only after the old pane is absent (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister('moved-hook-session', PANE)
      ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
      const minted = await mint(h, agentId, OTHER_PANE, 'moved-hook-session')
      assert.equal(minted.ok, true, JSON.stringify(minted))
      const adopted = await h.service.adoptIdentityProofAsync({
        workspaceId: h.workspaceId,
        agentId,
        proof: (minted as { ok: true; proof: string }).proof
      })
      assert.deepEqual(adopted, { ok: true, runtimeSessionId: 'moved-hook-session' })
      assert.equal((await h.service.getRuntimeSessionByIdAsync('moved-hook-session'))?.primaryPaneId, OTHER_PANE)
      assert.equal((await h.service.getTerminalBinding(agentId, h.workspaceId))?.tmuxPaneId, OTHER_PANE)
      const active = (await h.service.listActiveAgentInstancesAsync(h.workspaceId, { includeHistoricalRoster: true }))
        .filter((agent) => agent.id === agentId && (agent.status === 'active' || agent.status === 'idle'))
      assert.equal(active.length, 1, 'recovery reuses the identity instead of minting a duplicate')
    }, { dbEngine })
  })

  test(`expired same-session identity moves after its old pane is absent (${dbEngine})`, async () => {
    await withHarness(async (h) => {
      const agentId = await h.hookRegister('expired-move-session', PANE)
      await setAgentStatus(h, agentId, 'expired')
      ;(h.service as any).options.tmuxRunner = paneRunner([OTHER_PANE])
      const minted = await mint(h, agentId, OTHER_PANE, 'expired-move-session')
      assert.equal(minted.ok, true, JSON.stringify(minted))
      const adopted = await h.service.adoptIdentityProofAsync({
        workspaceId: h.workspaceId,
        agentId,
        proof: (minted as { ok: true; proof: string }).proof
      })
      assert.deepEqual(adopted, { ok: true, runtimeSessionId: 'expired-move-session' })
      assert.equal((await h.service.getAgentInstanceByIdAsync(agentId))?.status, 'active')
      assert.equal((await h.service.getRuntimeSessionByIdAsync('expired-move-session'))?.primaryPaneId, OTHER_PANE)
    }, { dbEngine })
  })

}
