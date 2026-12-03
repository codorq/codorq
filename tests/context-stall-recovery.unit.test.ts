import test from 'node:test'
import assert from 'node:assert/strict'
import {
  detectHardContextLimitStall,
  scanForHardContextLimitStall,
  scanCompactLifecycle,
  evaluateContextStallRecovery,
  evaluateAndRecoverContextStallsAsync,
  compactCompletionAlreadyContinued,
  CONTEXT_STALL_RESUME_PROMPT,
  type ContextStallRecoveryState
} from '../src/core/context-stall-recovery.js'

const NOW = 1_000_000_000_000
const COOLDOWN_MS = 20 * 60_000

// Shape of the real trailing footer, captured from a live Claude pane (tmux capture-pane).
// Every line below the wall in an actual stall comes from this block.
const LIVE_FOOTER = [
  '✻ Cogitated for 13m 31s',
  '                      ✘ Auto-update failed · Run claude doctor',
  '───────────────────────────────────────────────────────────────',
  '❯ ',
  '───────────────────────────────────────────────────────────────',
  '   [Opus 5] 📁 codorq | 🌿 main ~1',
  '   ██████░░░░ 68% | 137K/200K | ⏱️ 384m 29s',
  '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'
]

// The actual pane %1634 stall: the wall arrives as a tool-result continuation line, directly
// above the live footer. This is the fixture the detector must keep returning true for.
const STALLED_PANE = [
  '  ⎿  wrote 42 lines to src/core/service.ts',
  '',
  '  ⎿  Context limit reached · /compact or /clear to continue',
  'Context low (2% remaining) · Run /compact to compact & continue',
  ...LIVE_FOOTER
].join('\n')

const HEALTHY_PANE = ['  ⎿  done', ...LIVE_FOOTER].join('\n')

// The wall is gone the moment /compact is accepted, but the session is unusable for ~2 minutes.
const COMPACTING_PANE = [
  '✳ Compacting conversation… (esc to interrupt · ctrl+t to hide todos)',
  ...LIVE_FOOTER
].join('\n')

// Claude's own completion line, back at an idle prompt. This is the only success signal.
const COMPACTED_PANE = ['  ⎿  Compacted (ctrl+o to see full summary)', ...LIVE_FOOTER].join('\n')

test('detectHardContextLimitStall matches the real wall and ignores mere mentions of it', () => {
  assert.equal(detectHardContextLimitStall(STALLED_PANE), true)
  assert.equal(detectHardContextLimitStall(HEALTHY_PANE), false)
  assert.equal(detectHardContextLimitStall(null), false)
  assert.equal(detectHardContextLimitStall(''), false)
  // An agent discussing the failure mode must not trip recovery: the phrase alone is not
  // the wall — the /compact-or-/clear affordance has to be on screen too.
  assert.equal(
    detectHardContextLimitStall('I hit a context limit reached error yesterday while writing the task'),
    false
  )
})

// Regression for finding d421a8f1: this repo's own tasks, reviews and transcripts quote the wall
// string verbatim, so an agent that prints it and then returns to an idle prompt used to satisfy
// every action gate and get /compact driven into a healthy session.
test('detectHardContextLimitStall rejects an exact quoted wall followed by ordinary output', () => {
  const inlineQuote = [
    'Review note: the pane printed Context limit reached · /compact or /clear to continue',
    'Done discussing the incident.',
    '❯ '
  ].join('\n')
  assert.equal(detectHardContextLimitStall(inlineQuote), false)
  assert.equal(scanForHardContextLimitStall(inlineQuote).reason, 'no_wall_line')

  // Even on its own line, an unmarked quote is agent output, not Claude's tool-result row.
  const ownLineQuote = [
    '  The wall reads:',
    '  Context limit reached · /compact or /clear to continue',
    '  Done discussing the incident.',
    '  ❯ ',
    '  ? for shortcuts'
  ].join('\n')
  assert.equal(detectHardContextLimitStall(ownLineQuote), false)
  assert.equal(scanForHardContextLimitStall(ownLineQuote).reason, 'no_wall_line')

  // The real marked wall followed by further output is a session that kept going.
  const markedThenOutput = [
    '  ⎿  Context limit reached · /compact or /clear to continue',
    '  Done discussing the incident.',
    '  ❯ ',
    '  ? for shortcuts'
  ].join('\n')
  assert.equal(detectHardContextLimitStall(markedThenOutput), false)
  assert.equal(scanForHardContextLimitStall(markedThenOutput).reason, 'output_after_wall')

  // A wall scrolled far above the current prompt is history, not a live stall.
  const scrolledAway = [
    '  ⎿  Context limit reached · /compact or /clear to continue',
    ...Array.from({ length: 10 }, (_, i) => `  line ${i}`),
    '  ❯ '
  ].join('\n')
  assert.equal(detectHardContextLimitStall(scrolledAway), false)
})

// Regression for the reviewer's reproduction on a719ce0 ({real:true, lastLineQuote:true}):
// position plus footer is not enough on its own, because an agent's LAST output line can be the
// standalone quoted wall. Claude renders the genuine wall as a tool-result row carrying `⎿`;
// text the agent writes never does, and that marker is the only thing separating the two captures.
test('detectHardContextLimitStall requires the ⎿ control marker on the wall line', () => {
  const wallText = 'Context limit reached · /compact or /clear to continue'

  const markedWall = [`  ⎿  ${wallText}`, ...LIVE_FOOTER].join('\n')
  assert.deepEqual(scanForHardContextLimitStall(markedWall), {
    stalled: true,
    reason: 'wall_at_idle_prompt'
  })

  // Byte-identical trailing region, marker removed: an agent that ended its turn on the quote.
  const lastLineQuote = [`  ${wallText}`, ...LIVE_FOOTER].join('\n')
  assert.equal(detectHardContextLimitStall(lastLineQuote), false)
  assert.equal(scanForHardContextLimitStall(lastLineQuote).reason, 'no_wall_line')

  // Nor does a decorative bullet stand in for the control marker.
  const bulletQuote = [`  - ${wallText}`, ...LIVE_FOOTER].join('\n')
  assert.equal(detectHardContextLimitStall(bulletQuote), false)

  // As trailing content the marker is still rejected: it means the session kept emitting rows.
  const markerBelowWall = [`  ⎿  ${wallText}`, '  ⎿  ran 3 tests', '❯ '].join('\n')
  assert.equal(detectHardContextLimitStall(markerBelowWall), false)
  assert.equal(scanForHardContextLimitStall(markerBelowWall).reason, 'output_after_wall')
})

test('scanForHardContextLimitStall accepts every line of the live footer as chrome', () => {
  // If any real footer line reads as output, the detector silently stops recovering actual
  // stalls — which is how round 2 failed against the pane %1634 capture.
  assert.deepEqual(scanForHardContextLimitStall(STALLED_PANE), {
    stalled: true,
    reason: 'wall_at_idle_prompt'
  })
  for (const footerLine of LIVE_FOOTER) {
    const capture = ['  ⎿  Context limit reached · /compact or /clear to continue', footerLine, '❯ '].join('\n')
    assert.equal(detectHardContextLimitStall(capture), true, `footer line rejected: ${footerLine}`)
  }

  // The same wall inside Claude's bordered input box still reads as a stall.
  const boxed = [
    '  ⎿  Context limit reached · /compact or /clear to continue',
    '╭──────────────────────────────╮',
    '│ >                            │',
    '╰──────────────────────────────╯',
    '  ? for shortcuts'
  ].join('\n')
  assert.equal(detectHardContextLimitStall(boxed), true)

  // Pending input in the prompt means someone is already typing there: not an idle prompt.
  const typing = [
    '  ⎿  Context limit reached · /compact or /clear to continue',
    '╭──────────────────────────────╮',
    '│ > let me handle this myself  │',
    '╰──────────────────────────────╯'
  ].join('\n')
  // Typed text is not chrome, so this is rejected as content below the wall.
  assert.equal(detectHardContextLimitStall(typing), false)
  assert.equal(scanForHardContextLimitStall(typing).reason, 'output_after_wall')

  // A wall with no prompt rendered under it at all is not a confirmed idle stall either.
  assert.equal(
    scanForHardContextLimitStall('  ⎿  Context limit reached · /compact or /clear to continue\n').reason,
    'no_idle_prompt'
  )

  assert.equal(scanForHardContextLimitStall('   ').reason, 'empty_capture')
})

test('evaluateContextStallRecovery drives compact only for a stalled, idle pane holding work', () => {
  const base = {
    stalled: true,
    compactPhase: 'unknown' as const,
    hasAssignedWork: true,
    paneBusy: false,
    hasCompactCommand: true,
    state: null,
    cooldownMs: COOLDOWN_MS,
    nowMs: NOW
  }
  assert.deepEqual(evaluateContextStallRecovery(base), { action: 'compact', reason: 'hard_context_limit_stall' })

  // AC4: no noise for panes without in-flight work.
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, hasAssignedWork: false }),
    { action: 'none', reason: 'no_assigned_work' }
  )
  // Never inject mid-turn.
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, paneBusy: true }),
    { action: 'none', reason: 'pane_busy' }
  )
  // Families without a verified compact command are left alone rather than guessed at.
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, hasCompactCommand: false }),
    { action: 'none', reason: 'no_compact_command' }
  )
})

test('evaluateContextStallRecovery respects the cooldown and then allows a fresh cycle', () => {
  const base = {
    stalled: true,
    compactPhase: 'unknown' as const,
    hasAssignedWork: true,
    paneBusy: false,
    hasCompactCommand: true,
    cooldownMs: COOLDOWN_MS,
    nowMs: NOW
  }
  const recent: ContextStallRecoveryState = { phase: 'compact_sent', atMs: NOW - 5 * 60_000 }
  assert.deepEqual(evaluateContextStallRecovery({ ...base, state: recent }), { action: 'none', reason: 'cooldown' })

  const expired: ContextStallRecoveryState = { phase: 'nudged', atMs: NOW - 21 * 60_000 }
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, state: expired }),
    { action: 'compact', reason: 'hard_context_limit_stall' }
  )
})

test('evaluateContextStallRecovery nudges once after the wall clears, whoever drove the compact', () => {
  const base = {
    stalled: false,
    compactPhase: 'compacted' as const,
    hasAssignedWork: true,
    paneBusy: false,
    hasCompactCommand: true,
    cooldownMs: COOLDOWN_MS,
    nowMs: NOW
  }
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, state: { phase: 'compact_sent', atMs: NOW - 60_000 } }),
    { action: 'nudge', reason: 'post_compact_resume' }
  )
  // Already nudged: the cycle is finished, no second prompt.
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, state: { phase: 'nudged', atMs: NOW - 60_000 } }),
    { action: 'none', reason: 'not_stalled' }
  )
  // A compaction this runtime did not drive strands the agent just as badly (task c89926ca): the
  // operator compacted by hand, or the runtime restarted and lost the in-memory cycle. A confirmed
  // completion at an idle prompt is the screen that needs continuing, whoever caused it.
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, state: null }),
    { action: 'nudge', reason: 'compacted_without_recovery_cycle' }
  )
  // Still narrow: an unrecognized screen with no cycle behind it means wait.
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, compactPhase: 'unknown', state: null }),
    { action: 'none', reason: 'not_stalled' }
  )
  // ...and narrower still: the marker alone is not proof the completion is unanswered. Without a
  // cycle in memory — every restart — the pane's own evidence is what stops a second continuation
  // (finding 05d8c1cf).
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, state: null, compactContinued: true }),
    { action: 'none', reason: 'compaction_already_continued' }
  )
  // The evidence only speaks for the no-cycle case: a cycle we are holding still nudges once.
  assert.deepEqual(
    evaluateContextStallRecovery({
      ...base,
      state: { phase: 'compact_sent', atMs: NOW - 60_000 },
      compactContinued: true
    }),
    { action: 'nudge', reason: 'post_compact_resume' }
  )
})

test('compactCompletionAlreadyContinued reads only what sits below the completion marker', () => {
  const withTail = (...tail: string[]) =>
    ['  ⎿  Compacted (ctrl+o to see full summary)', ...tail, ...LIVE_FOOTER].join('\n')

  assert.equal(compactCompletionAlreadyContinued(COMPACTED_PANE), false, 'an unanswered completion')
  assert.equal(
    compactCompletionAlreadyContinued(withTail('❯ codorq-wake: automated recovery after context-limit compaction')),
    true,
    'the runtime\'s own continuation, still on screen after a restart'
  )
  assert.equal(
    compactCompletionAlreadyContinued(withTail('❯ continue where you left off')),
    true,
    'an operator-typed continuation counts too'
  )
  assert.equal(
    compactCompletionAlreadyContinued(withTail('⏺ Resuming the assigned task.')),
    true,
    'so does a turn the session demonstrably ran afterwards'
  )
  // The compact hook prints its own tool-result row directly under the marker. Reading that as a
  // continuation would disable the recovery for exactly the case it exists to serve.
  assert.equal(
    compactCompletionAlreadyContinued(withTail('  ⎿  PreCompact [scripts/hooks/claude-precompact.sh] completed successfully')),
    false,
    'hook output below the marker is not a continuation'
  )
  // Evidence ABOVE the marker belongs to an older cycle and says nothing about this one.
  assert.equal(
    compactCompletionAlreadyContinued([
      '❯ codorq-wake: automated recovery after context-limit compaction',
      '  ⎿  Compacted (ctrl+o to see full summary)',
      ...LIVE_FOOTER
    ].join('\n')),
    false,
    'a continuation from a previous cycle does not answer this completion'
  )
  assert.equal(compactCompletionAlreadyContinued(HEALTHY_PANE), false, 'no marker, nothing to answer')
  assert.equal(compactCompletionAlreadyContinued(null), false)
})

// Regression for finding 2236db7e: the wall vanishes the instant /compact is accepted, but the
// session cannot take a prompt for another ~2 minutes. Nudging there spends the single
// continuation prompt on a session that drops it.
test('scanCompactLifecycle separates an in-flight compact from a confirmed one', () => {
  assert.equal(scanCompactLifecycle(COMPACTING_PANE), 'compacting')
  assert.equal(scanCompactLifecycle(COMPACTED_PANE), 'compacted')
  // Wall cleared with nothing recognizable on screen: wait, do not assume success.
  assert.equal(scanCompactLifecycle(HEALTHY_PANE), 'unknown')
  assert.equal(scanCompactLifecycle(STALLED_PANE), 'unknown')
  assert.equal(scanCompactLifecycle(null), 'unknown')

  // A completion line from an earlier cycle does not vouch for a compact that is running now.
  const restarted = [
    '  ⎿  Compacted (ctrl+o to see full summary)',
    '✳ Compacting conversation… (esc to interrupt)',
    ...LIVE_FOOTER
  ].join('\n')
  assert.equal(scanCompactLifecycle(restarted), 'compacting')

  // Completion without an idle prompt below it means the session is not back at the input box.
  assert.equal(scanCompactLifecycle('  ⎿  Compacted (ctrl+o to see full summary)\n'), 'unknown')
})

test('evaluateContextStallRecovery holds the nudge until compaction is confirmed complete', () => {
  const base = {
    stalled: false,
    hasAssignedWork: true,
    paneBusy: false,
    hasCompactCommand: true,
    state: { phase: 'compact_sent' as const, atMs: NOW - 60_000 },
    cooldownMs: COOLDOWN_MS,
    nowMs: NOW
  }
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, compactPhase: 'compacting' }),
    { action: 'none', reason: 'compact_in_progress' }
  )
  // An interrupted or unrecognized screen waits too — the cycle is kept, not consumed.
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, compactPhase: 'unknown' }),
    { action: 'none', reason: 'compact_unconfirmed' }
  )
  assert.deepEqual(
    evaluateContextStallRecovery({ ...base, compactPhase: 'compacted' }),
    { action: 'nudge', reason: 'post_compact_resume' }
  )
})

function agent(id: string, over: Partial<Record<string, unknown>> = {}): any {
  return { id, family: 'claude', status: 'active', displayName: id, ...over }
}

function binding(agentId: string, over: Partial<Record<string, unknown>> = {}): any {
  return { agentId, workspaceId: 'ws', status: 'live', ...over }
}

function harness(opts: {
  paneTextByAgent: Record<string, string>
  assignedWork: string[]
  busy?: string[]
  states?: Record<string, ContextStallRecoveryState>
  nowMs?: number
}) {
  const states = new Map<string, ContextStallRecoveryState>(Object.entries(opts.states || {}))
  const compacted: string[] = []
  const nudged: Array<{ agentId: string; prompt: string }> = []
  const events: Array<{ agentId: string; action: string; outcome: string }> = []
  const deps = {
    now: () => opts.nowMs ?? NOW,
    getRecoveryState: (agentId: string) => states.get(agentId),
    setRecoveryState: (agentId: string, value: ContextStallRecoveryState) => { states.set(agentId, value) },
    clearRecoveryState: (agentId: string) => { states.delete(agentId) },
    capturePaneText: (b: any) => opts.paneTextByAgent[b.agentId] ?? null,
    isPaneBusy: (b: any) => (opts.busy || []).includes(b.agentId),
    hasAssignedWork: (agentId: string) => opts.assignedWork.includes(agentId),
    driveCompactCommandAsync: async ({ agent: a, command }: any) => {
      compacted.push(`${a.id}:${command}`)
      return { ok: true }
    },
    sendResumeNudgeAsync: async ({ agent: a, prompt }: any) => {
      nudged.push({ agentId: a.id, prompt })
      return { ok: true }
    },
    recordRecoveryEventAsync: async ({ agent: a, action, outcome }: any) => {
      events.push({ agentId: a.id, action, outcome })
    }
  }
  return { deps, states, compacted, nudged, events }
}

test('orchestrator drives /compact for a walled worker and leaves an idle walled pane alone', async () => {
  const h = harness({
    paneTextByAgent: { busyWorker: STALLED_PANE, freePane: STALLED_PANE, healthy: HEALTHY_PANE },
    assignedWork: ['busyWorker']
  })
  await evaluateAndRecoverContextStallsAsync(h.deps as any, {
    workspace: { metadata: {} } as any,
    bindings: [binding('busyWorker'), binding('freePane'), binding('healthy')],
    agents: [agent('busyWorker'), agent('freePane'), agent('healthy')]
  })

  assert.deepEqual(h.compacted, ['busyWorker:/compact'])
  assert.deepEqual(h.nudged, [])
  assert.deepEqual(h.states.get('busyWorker'), { phase: 'compact_sent', atMs: NOW })
  assert.equal(h.states.has('freePane'), false)
  assert.deepEqual(h.events, [{ agentId: 'busyWorker', action: 'compact', outcome: 'compact_driven' }])
})

test('orchestrator sends exactly one resume nudge after the wall clears, then forgets the cycle', async () => {
  const panes: Record<string, string> = { worker: COMPACTED_PANE }
  const h = harness({
    paneTextByAgent: panes,
    assignedWork: ['worker'],
    states: { worker: { phase: 'compact_sent', atMs: NOW - 60_000 } }
  })
  const input = {
    workspace: { metadata: {} } as any,
    bindings: [binding('worker')],
    agents: [agent('worker')]
  }
  await evaluateAndRecoverContextStallsAsync(h.deps as any, input)
  assert.deepEqual(h.nudged, [{ agentId: 'worker', prompt: CONTEXT_STALL_RESUME_PROMPT }])
  // The nudge keeps the original cycle timestamp so the cooldown still measures from the
  // compact we drove, not from the nudge.
  assert.deepEqual(h.states.get('worker'), { phase: 'nudged', atMs: NOW - 60_000 })

  // Next tick, same screen: nothing left to do. The spent cycle is deliberately NOT dropped yet —
  // the completion line stays visible until the session scrolls it away, and a cleared marker under
  // it would read as a fresh unattended compaction and earn a second nudge every tick (c89926ca).
  await evaluateAndRecoverContextStallsAsync(h.deps as any, input)
  assert.equal(h.nudged.length, 1)
  assert.deepEqual(h.states.get('worker'), { phase: 'nudged', atMs: NOW - 60_000 })

  // Once the completion is off screen the cycle is dropped, so a later stall starts clean.
  panes.worker = HEALTHY_PANE
  await evaluateAndRecoverContextStallsAsync(h.deps as any, input)
  assert.equal(h.nudged.length, 1)
  assert.equal(h.states.has('worker'), false)
})

// Finding 2236db7e end to end: replay the real screens a pane walks through.
test('orchestrator waits out the compacting screen and nudges only once compaction is confirmed', async () => {
  const panes: Record<string, string> = { worker: STALLED_PANE }
  const h = harness({ paneTextByAgent: panes, assignedWork: ['worker'] })
  const input = {
    workspace: { metadata: {} } as any,
    bindings: [binding('worker')],
    agents: [agent('worker')]
  }

  await evaluateAndRecoverContextStallsAsync(h.deps as any, input)
  assert.deepEqual(h.compacted, ['worker:/compact'])
  assert.deepEqual(h.nudged, [])
  assert.deepEqual(h.states.get('worker'), { phase: 'compact_sent', atMs: NOW })

  // Wall gone, compaction running: no nudge, and the cycle must survive the tick.
  panes.worker = COMPACTING_PANE
  await evaluateAndRecoverContextStallsAsync(h.deps as any, input)
  assert.deepEqual(h.nudged, [])
  assert.deepEqual(h.states.get('worker'), { phase: 'compact_sent', atMs: NOW })

  // Confirmed complete at an idle prompt: exactly one nudge.
  panes.worker = COMPACTED_PANE
  await evaluateAndRecoverContextStallsAsync(h.deps as any, input)
  assert.deepEqual(h.nudged, [{ agentId: 'worker', prompt: CONTEXT_STALL_RESUME_PROMPT }])
  assert.deepEqual(h.states.get('worker'), { phase: 'nudged', atMs: NOW })

  await evaluateAndRecoverContextStallsAsync(h.deps as any, input)
  assert.equal(h.nudged.length, 1)
})

test('orchestrator skips replaced bindings, expired agents, unreadable panes and busy panes', async () => {
  const h = harness({
    paneTextByAgent: { replaced: STALLED_PANE, expired: STALLED_PANE, busy: STALLED_PANE },
    assignedWork: ['replaced', 'expired', 'busy', 'unreadable'],
    busy: ['busy']
  })
  await evaluateAndRecoverContextStallsAsync(h.deps as any, {
    workspace: { metadata: {} } as any,
    bindings: [
      binding('replaced', { status: 'replaced' }),
      binding('expired'),
      binding('busy'),
      binding('unreadable')
    ],
    agents: [agent('replaced'), agent('expired', { status: 'expired' }), agent('busy'), agent('unreadable')]
  })
  assert.deepEqual(h.compacted, [])
  // Skipped bindings/agents never reach a decision, so they stay silent. The busy pane did reach
  // one, and a detected-but-declined wall must leave the gate that held it on the record.
  assert.deepEqual(h.events, [{ agentId: 'busy', action: 'detected', outcome: 'declined:pane_busy' }])
})

test('a binding whose heartbeat only decayed to stale is still recovered (b6245160)', async () => {
  // Binding status is derived from heartbeat age: 'live' means a heartbeat inside the last 10s,
  // while this recovery runs on the 120s tick and a walled pane stops heartbeating altogether.
  // Requiring 'live' is what kept this path dark in production.
  const h = harness({ paneTextByAgent: { worker: STALLED_PANE }, assignedWork: ['worker'] })
  await evaluateAndRecoverContextStallsAsync(h.deps as any, {
    workspace: { metadata: {} } as any,
    bindings: [binding('worker', { status: 'stale' })],
    agents: [agent('worker')]
  })
  assert.deepEqual(h.compacted, ['worker:/compact'])
})

test('orchestrator honours a workspace cooldown override', async () => {
  const h = harness({
    paneTextByAgent: { worker: STALLED_PANE },
    assignedWork: ['worker'],
    states: { worker: { phase: 'nudged', atMs: NOW - 3 * 60_000 } }
  })
  const input = {
    bindings: [binding('worker')],
    agents: [agent('worker')]
  }
  // Default 20min cooldown suppresses a re-fire 3 minutes in...
  await evaluateAndRecoverContextStallsAsync(h.deps as any, { workspace: { metadata: {} } as any, ...input })
  assert.deepEqual(h.compacted, [])
  // ...while a workspace configured for a 2min cooldown allows it.
  await evaluateAndRecoverContextStallsAsync(h.deps as any, {
    workspace: { metadata: { contextPolicy: { cooldownMinutes: 2 } } } as any,
    ...input
  })
  assert.deepEqual(h.compacted, ['worker:/compact'])
})

// Task ecf52da7 (AC11): a walled pane cannot checkpoint, so hard-wall recovery is the one command
// path without an acknowledged cycle, and it obeys the family mode. The declined wall is recorded,
// so its absence of action stays observable.
for (const [label, contextPolicy, expected] of [
  ['advisory with the default emergency override drives recovery', {}, 'compact_driven'],
  ['automatic drives recovery', { mode: 'automatic', hardWallRecovery: false }, 'compact_driven'],
  ['advisory without the emergency override declines', { hardWallRecovery: false }, 'declined:hard_wall_recovery_off'],
  ['disabled declines even with the emergency override on', { mode: 'disabled', hardWallRecovery: true }, 'declined:family_disabled']
] as const) {
  test(`hard-wall recovery obeys the family mode: ${label}`, async () => {
    const h = harness({ paneTextByAgent: { worker: STALLED_PANE }, assignedWork: ['worker'] })
    await evaluateAndRecoverContextStallsAsync(h.deps as any, {
      workspace: { metadata: { contextPolicy } } as any,
      bindings: [binding('worker')],
      agents: [agent('worker')]
    })
    const driven = expected === 'compact_driven'
    assert.deepEqual(h.compacted, driven ? ['worker:/compact'] : [])
    assert.deepEqual(h.events.map((e) => e.outcome), [expected])
  })
}

test('a family override decides hard-wall recovery for that family only', async () => {
  const h = harness({ paneTextByAgent: { claudeWorker: STALLED_PANE, codexWorker: STALLED_PANE }, assignedWork: ['claudeWorker', 'codexWorker'] })
  await evaluateAndRecoverContextStallsAsync(h.deps as any, {
    workspace: { metadata: { contextPolicy: { families: { claude: { mode: 'disabled' } } } } } as any,
    bindings: [binding('claudeWorker'), binding('codexWorker')],
    agents: [agent('claudeWorker'), agent('codexWorker', { family: 'codex' })]
  })
  assert.deepEqual(h.compacted, [], 'codex has no allowlisted compact, and claude is disabled')
  assert.deepEqual(h.events, [
    { agentId: 'claudeWorker', action: 'detected', outcome: 'declined:family_disabled' },
    { agentId: 'codexWorker', action: 'detected', outcome: 'declined:no_compact_command' }
  ])
})
