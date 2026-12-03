process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { createOpenCodeNativePane, openCodeFixture, renderOpenCodeBox } from './support/opencode-native-pane.js'
import { reserveLeadWake, beginLeadWakeDelivery, finishLeadWake, acknowledgeLeadWake, readLeadWakeSlot } from '../src/core/lead-wake-cadence.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { IDENTITY_PANE_FORMAT } from '../src/terminal/tmux-orchestrator.js'

const semantic: SemanticRuntimeConfig = { enabled: false, provider: 'local-hash', model: 'local-hash-v1', dims:384, minScore:0.22, maxCandidates:400, scoreWeight:2, commandTimeoutMs:8000 }
const families = ['claude', 'codex', 'antigravity', 'opencode'] as const
type Family = typeof families[number]
type Change = 'idle' | 'draft' | 'busy' | 'modal' | 'recipient' | 'process' | 'fence' | 'token'
type FinalChange = Exclude<Change, 'idle' | 'recipient' | 'process'> | 'ack' | 'caller_ack'
const rule = '─'.repeat(49)

async function fixture(family: Family, change: Change, uncertainPaste = false, finalChange?: FinalChange) {
  const db = await createTestMemoryDb()
  const calls: string[][] = []
  const pane = { state:'idle' as Change, pasted:false, submitted:false, prompt:'', command:family === 'antigravity' ? 'agy' : family as string }
  const buffers = new Map<string,string>()
  const generic = createPaneCaptureStub({ codexTurnEvidence: family === 'codex', claudeTargets: family === 'claude' })
  const nativeScreen = () => pane.state === 'draft' ? renderOpenCodeBox(openCodeFixture('idle'), 'operator draft')
    : openCodeFixture(pane.state === 'busy' ? 'busy' : pane.state === 'modal' ? 'dialog' : 'idle')
  const openCode = createOpenCodeNativePane({ screen:nativeScreen })
  const target = `tns-boundary-${family}:0.1`
  const service = new MemoryService(db, { namespace:'work', redactSensitive:false, policy:'default', sensitivity:'private', semantic,
    dataDir:process.env.CODORQ_DIR, wakeInputRecheckDelayMs:0, tmuxDeliverySleeper:() => {},
    processLister:() => [{ pid:920101, ppid:1, command:'zsh' }, { pid:process.pid, ppid:920101, command:pane.command }],
    processStartTimeReader:() => '2020-01-01T00:00:00.000Z',
    tmuxRunner:(args) => {
      calls.push([...args])
      if (args[0] === 'display-message') {
        if (args.includes('#{pane_current_command}')) return { status:0, stdout:pane.command, stderr:'' }
        if (args.includes('#{pane_id}|#{pane_pid}')) return { status:0, stdout:'%920101|920101', stderr:'' }
      }
      if (args[0] === 'list-panes') return { status:0, stdout:args.includes(IDENTITY_PANE_FORMAT) ? `%920101|0|1|920101|0|tns-boundary-${family}\n` : `%920101\ttns-boundary-${family}\t0\t1\tlead\t/tmp/boundary\t${pane.command}\t920101\t0\n`, stderr:'' }
      if (args[0] === 'set-buffer') buffers.set(args[2], args[args.length-1])
      if (args[0] === 'paste-buffer') {
        pane.pasted = true
        pane.prompt = buffers.get(args[args.indexOf('-b')+1]) ?? ''
        if (uncertainPaste) return { status:1, stdout:'', stderr:'synthetic uncertain paste transport failure' }
      }
      if (args[0] === 'send-keys' && (args.includes('Enter') || args.includes('C-m'))) pane.submitted = true
      if (family === 'opencode') {
        const response = openCode(args)
        if (response) return response
        if (args[0] === 'capture-pane') return { status:0, stdout:nativeScreen(), stderr:'' }
      }
      if (args[0] === 'capture-pane') {
        if (pane.state === 'modal') return { status:0, stdout:'Allow this command?\n❯ 1. Yes\n  2. No\n', stderr:'' }
        if (pane.state === 'draft') return { status:0, stdout:family === 'antigravity' ? `${rule}\n> operator draft\n${rule}\nGemini 3.8 Flash · medium\n` : '❯ operator draft\n', stderr:'' }
        if (pane.state === 'busy') return { status:0, stdout:family === 'antigravity' ? `⣷ Calling MCP tool...\n${rule}\n> \n${rule}\nesc to cancel\n` : '✳ Thinking…\n❯ \n', stderr:'' }
        if (family === 'antigravity') return { status:0, stdout:pane.submitted ? `⣷ Working...\n${rule}\n> \n${rule}\nesc to cancel\n` : `${rule}\n> ${pane.pasted ? pane.prompt : ''}\n${rule}\nGemini 3.8 Flash · medium\n`, stderr:'' }
      }
      return generic(args) ?? { status:0, stdout:'', stderr:'' }
    }
  })
  const ws = `ws-boundary-${family}-${change}-${uncertainPaste}`
  service.upsertWorkspace({ id:ws, title:ws, paths:[`/tmp/${ws}`] })
  const lead = await service.registerAgentInstance({ workspaceId:ws, family, roles:['lead'], sessionId:'boundary-session' })
  await service.startRuntimeSessionAsync({ workspaceId:ws, agentId:lead.id, sessionId:'boundary-session', tmuxSessionName:`tns-boundary-${family}`, primaryWindowIndex:0, primaryPaneId:'%920101' })
  await service.setWorkspaceLeadAsync({ workspaceId:ws, agentId:lead.id, actorAgentId:lead.id, trigger:'manual', leadState:'locked' })
  await service.createTerminalBinding({ workspaceId:ws, agentId:lead.id, sessionId:'boundary-session', tmuxSessionName:`tns-boundary-${family}`, tmuxWindowIndex:0, tmuxPaneIndex:1, tmuxPaneId:'%920101' })
  const sqlite = db.raw()
  const old = new Date(Date.now()-1000).toISOString()
  for (const table of ['terminal_bindings','sessions']) sqlite.prepare(`UPDATE ${table} SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(old,old,lead.id)
  sqlite.prepare("UPDATE terminal_bindings SET status = 'live' WHERE agent_id = ?").run(lead.id)
  const binding = await service.getTerminalBinding(lead.id,ws)
  assert.ok(binding)
  const prepare = sqlite.prepare.bind(sqlite)
  let boundaries = 0
  let fences = 0
  let finalBoundary = false
  let finalFenceLive = true
  const scope = { workspaceId:ws, agentId:lead.id, sessionId:'boundary-session' }
  sqlite.prepare = ((sql: string) => {
    const statement = prepare(sql)
    if (sql.includes("UPDATE lead_wake_cadence SET state = 'pending'")) {
      const all = statement.all.bind(statement)
      statement.all = ((...args:unknown[]) => {
        const result = all(...args)
        boundaries++
        pane.state = change
        if (change === 'recipient') prepare('UPDATE agent_instances SET session_id = ? WHERE id = ?').run('foreign-session',lead.id)
        if (change === 'process') pane.command = 'zsh'
        if (change === 'token') prepare("UPDATE lead_wake_cadence SET token = 'foreign-token' WHERE workspace_id = ?").run(ws)
        return result
      }) as typeof statement.all
    }
    return statement
  }) as typeof sqlite.prepare
  if (finalChange) {
    const internal = service as any
    const held = internal.refuseHeldWorkspaceWakeAtDeliveryAsync.bind(service)
    internal.refuseHeldWorkspaceWakeAtDeliveryAsync = async (input: unknown) => {
      const result = await held(input)
      if (boundaries && !finalBoundary) {
        finalBoundary = true
        if (finalChange === 'ack') await acknowledgeLeadWake(db.getAdapter(), scope)
        else if (finalChange === 'token') prepare("UPDATE lead_wake_cadence SET token = 'final-hold-token' WHERE workspace_id = ?").run(ws)
        else if (finalChange === 'fence') finalFenceLive = false
        else if (finalChange !== 'caller_ack') pane.state = finalChange
      }
      return result
    }
  }
  calls.length = 0
  const wake = (extra: Record<string, unknown> = {}) => (service as any).sendWakeToBindingAsync({ workspaceId:ws, agent:lead, binding, target,
    taskId:'workspace-event', title:'Cadence boundary', reason:'lead_event', leadAttention:true, contentDedupedByCaller:true,
    routineLeadFingerprint:'boundary', deliveryFence:async () => {
      fences++
      assert.equal(boundaries,1, 'caller claim fence follows durable pending preparation')
      if (finalChange === 'caller_ack' && finalBoundary) await acknowledgeLeadWake(db.getAdapter(), scope)
      return change !== 'fence' && finalFenceLive
    }, ...extra })
  return { db,service,calls,pane,wake,scope, boundaries:() => boundaries, fences:() => fences,
    finalBoundary:() => finalBoundary,
    close:async () => { sqlite.prepare = prepare; await service.close(); await db.close() } }
}

for (const prompt of ['codorq-wake: check-in', 'codorq-wake: directed runtime prompt (not operator-typed) — c', 'c']) {
  test(`real cadence and terminal chain retains its pending token across concurrent alias: ${prompt}`, async ctx => {
    ctx.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 })
    const f = await fixture('codex', 'idle')
    const service = f.service as any
    const original = service.refuseHeldWorkspaceWakeAtDeliveryAsync.bind(service)
    let reached!: () => void
    let release!: () => void
    const atBoundary = new Promise<void>(resolve => { reached = resolve })
    const waiting = new Promise<void>(resolve => { release = resolve })
    let paused = false
    service.refuseHeldWorkspaceWakeAtDeliveryAsync = async (input: unknown) => {
      const result = await original(input)
      if (f.boundaries() && !paused) { paused = true; reached(); await waiting }
      return result
    }
    const first = f.wake()
    try {
      await atBoundary
      const pending = await readLeadWakeSlot(f.db.getAdapter(), f.scope)
      assert.equal(pending?.state, 'pending', 'real reserve/begin path must run before the pause')
      assert.ok(pending?.token)
      const second = await f.wake({ target: '%920101', taskId: 'operator-prompt', prompt })
      assert.deepEqual(second, { ok: false, reason: 'wake_delivery_in_progress' })
      assert.equal(f.boundaries(), 1)
      assert.deepEqual(f.calls.filter(c => ['paste-buffer', 'send-keys'].includes(c[0])), [])
      release()
      assert.equal((await first).ok, true)
      const finished = await readLeadWakeSlot(f.db.getAdapter(), f.scope)
      assert.equal(finished?.token, pending?.token)
      assert.equal(finished?.state, 'pending', 'finish preserves the delivered slot until recipient ACK')
      assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length, 1)
      assert.equal(f.calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 1)
      assert.equal(service.activeWakeDeliveries.size, 0)
    } finally { release(); await first.catch(() => {}); await f.close() }
  })
}

for (const family of families) {
  for (const change of ['idle','draft','busy','modal','recipient','process','fence','token'] as const) {
    test(`${family}: pending-slot boundary renews ${change} state before any terminal write`, async () => {
      const f = await fixture(family,change)
      try {
        const result = await f.wake()
        console.log(JSON.stringify({ family, change, boundaries:f.boundaries(), result }))
        assert.equal(f.boundaries(),1, 'actual production pending statement executes')
        const writes = f.calls.filter(c => c[0] === 'paste-buffer' || c[0] === 'send-keys')
        const slot = await readLeadWakeSlot(f.db.getAdapter(),f.scope)
        if (change === 'idle') {
          assert.equal(result.ok,true)
          assert.equal(f.calls.filter(c => c[0] === 'paste-buffer').length,1)
          assert.equal(f.calls.filter(c => c[0] === 'send-keys').length,1)
          assert.equal(slot?.state,'pending','a verified send still awaits the exact recipient ACK')
          assert.equal(f.pane.prompt,'codorq-wake: lead')
        } else {
          assert.equal(result.ok,false)
          assert.deepEqual(writes,[], 'new draft/busy/modal/recipient/claim state receives no paste or keys')
          assert.equal(slot?.state,change === 'token' ? 'pending' : 'attention','only this known no-write token is released')
          if (change === 'token') assert.equal(slot?.token,'foreign-token','stale cleanup must not erase another token')
        }
      } finally { await f.close() }
    })
  }
}

for (const family of families) {
  for (const change of ['ack', 'token', 'fence', 'draft', 'busy', 'modal', 'caller_ack'] as const) {
    test(`${family}: final hold boundary renews ${change} before any terminal write`, async () => {
      const f = await fixture(family, 'idle', false, change)
      try {
        const result = await f.wake()
        assert.equal(f.finalBoundary(), true, 'mutation occurs after the actual awaited hold read')
        assert.equal(f.boundaries(), 1)
        assert.equal(result.ok, false)
        assert.deepEqual(f.calls.filter(c => c[0] === 'paste-buffer' || c[0] === 'send-keys'), [])
        const slot = await readLeadWakeSlot(f.db.getAdapter(), f.scope)
        if (change === 'ack' || change === 'caller_ack') {
          assert.equal(slot?.state, 'acknowledged', 'stale no-write cleanup preserves the verified ACK')
        } else if (change === 'token') {
          assert.equal(slot?.state, 'pending')
          assert.equal(slot?.token, 'final-hold-token', 'stale cleanup preserves the replacement token')
        } else {
          assert.equal(slot?.state, 'attention', 'only the own proven no-write token is released')
        }
      } finally { await f.close() }
    })
  }
}

test('an uncertain attempted paste keeps its durable pending token and refuses another wake', async () => {
  const f = await fixture('claude','idle',true)
  const events: Array<{ event: string; data: Record<string, unknown> }> = []
  ;(f.service as any).logSchedulerDiagnostic = (_level: string, event: string, data: Record<string, unknown>) => events.push({ event, data })
  try {
    assert.equal((await f.wake()).ok,false)
    const slot = await readLeadWakeSlot(f.db.getAdapter(),f.scope)
    assert.equal(slot?.state,'pending')
    assert.equal(f.calls.filter(c=>c[0]==='paste-buffer').length,1)
    f.calls.length=0
    assert.deepEqual(await f.wake(),{ ok:false, reason:'routine_lead_wake_unprocessed' })
    assert.deepEqual(f.calls.filter(c=>c[0]==='paste-buffer' || c[0]==='send-keys'),[])
    assert.deepEqual(events.find(row => row.event === 'wake-pending-cadence-outcome')?.data, {
      workspaceId: f.scope.workspaceId, agentId: f.scope.agentId, refusal: 'existing_pending',
      firstRefusal: 'insertion_time_unreadable', submissionAttemptId: null
    })
    assert.equal((await readLeadWakeSlot(f.db.getAdapter(),f.scope))?.token,slot?.token)
  } finally { await f.close() }
})

for (const engine of ['sqlite','postgres'] as const) {
  test(`${engine}: no-write recovery is bounded and stale-token cleanup cannot erase a new pending delivery`, {
    skip:engine === 'postgres' && !process.env.CODORQ_CADENCE_TEST_PG_URL
  }, async () => {
    const db = await createTestMemoryDb(engine === 'postgres' ? { dbEngine:'postgres', postgres:{ url:process.env.CODORQ_CADENCE_TEST_PG_URL!, host:'127.0.0.1',port:Number(new URL(process.env.CODORQ_CADENCE_TEST_PG_URL!).port),database:'codorq-test' } } : {})
    try {
      const adapter = db.getAdapter()
      const scope = { workspaceId:'ws-boundary-store',agentId:'lead',sessionId:'exact-session' }
      const input = { ...scope,now:1_800_000_000_000,cooldownMs:120_000,attentionOnly:false,taskId:'task',reason:'lead_event',fingerprint:'state' }
      const old = await reserveLeadWake(adapter,input)
      assert.ok('token' in old)
      assert.equal(await beginLeadWakeDelivery(adapter,scope,{ ...old,now:input.now }),true)
      await finishLeadWake(adapter,scope,{ ...old,delivered:false,now:input.now,abandonedBeforeWrite:true })
      assert.equal((await readLeadWakeSlot(adapter,scope))?.state,'attention')
      const next = await reserveLeadWake(adapter,{ ...input,now:input.now+120_000,fingerprint:'latest' })
      assert.ok('token' in next,'known no-write refusal does not leave a perpetual pending slot')
      assert.equal(await beginLeadWakeDelivery(adapter,scope,{ ...next,now:input.now+120_000 }),true)
      await finishLeadWake(adapter,scope,{ ...old,delivered:false,now:input.now+120_000,abandonedBeforeWrite:true })
      assert.equal((await readLeadWakeSlot(adapter,scope))?.token,next.token)
      assert.equal((await readLeadWakeSlot(adapter,scope))?.state,'pending')
      await acknowledgeLeadWake(adapter,scope)
      assert.equal((await readLeadWakeSlot(adapter,scope))?.state,'acknowledged')
    } finally { await db.close() }
  })
}
