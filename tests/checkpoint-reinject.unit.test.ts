import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAgentCheckpointBlock, CHECKPOINT_REINJECT_BUDGETS, OPERATOR_OUTPUT_REMINDER } from '../scripts/lib/format-checkpoint.mjs'

test('formatAgentCheckpointBlock returns [] when there is nothing to resume on', () => {
  assert.deepEqual(formatAgentCheckpointBlock(null), [])
  assert.deepEqual(formatAgentCheckpointBlock(undefined), [])
  assert.deepEqual(formatAgentCheckpointBlock({ touchedFiles: [], nextSteps: [], openQuestions: [] }), [])
})

test('formatAgentCheckpointBlock renders the agent-own checkpoint the SessionStart compact hook re-injects', () => {
  const lines = formatAgentCheckpointBlock({
    activeTaskId: '9e4c31e1',
    status: 'in_progress',
    touchedFiles: ['src/core/context-policy.ts', 'src/web/server.ts'],
    nextSteps: ['finish escalation', 'add dashboard column'],
    openQuestions: ['codex /compact?']
  }, { displayName: 'cx-codorq-iota', activeTaskTitle: 'Make startup names persistent' })
  const text = lines.join('\n')
  assert.match(text, /^Your Last Checkpoint \(pre-compact — resume here\):/)
  assert.match(text, /Agent: cx-codorq-iota/)
  assert.match(text, /Active task: \[in_progress\] Make startup names persistent \(id: 9e4c31e1\)/)
  assert.ok(text.includes(OPERATOR_OUTPUT_REMINDER))
  assert.match(text, /Next steps:/)
  assert.match(text, /- finish escalation/)
  assert.match(text, /- add dashboard column/)
  assert.match(text, /Open questions:/)
  assert.match(text, /- codex \/compact\?/)
  assert.match(text, /Touched files: src\/core\/context-policy\.ts, src\/web\/server\.ts/)
})

test('formatAgentCheckpointBlock degrades gracefully with only some fields', () => {
  const lines = formatAgentCheckpointBlock({ status: 'ready_for_review', nextSteps: ['await review'] })
  const text = lines.join('\n')
  assert.match(text, /Status: ready_for_review/)
  assert.match(text, /- await review/)
  assert.doesNotMatch(text, /Active task:/)
  assert.doesNotMatch(text, /Touched files:/)
})

// 9360bbad: the re-injected block had no bounds, so a session that accumulated dozens of
// next steps / touched files re-spent that growth as post-compact prompt on every compact.
test('formatAgentCheckpointBlock caps items per list and reports the omitted count', () => {
  const lines = formatAgentCheckpointBlock({
    activeTaskId: 'task-heavy',
    status: 'in_progress',
    nextSteps: Array.from({ length: 14 }, (_, i) => `step ${i}`),
    openQuestions: Array.from({ length: 9 }, (_, i) => `question ${i}`),
    touchedFiles: Array.from({ length: 21 }, (_, i) => `src/file-${i}.ts`)
  })
  const text = lines.join('\n')
  const { maxItems } = CHECKPOINT_REINJECT_BUDGETS

  assert.equal(lines.filter((l) => /^ {3}- step /.test(l)).length, maxItems)
  assert.equal(lines.filter((l) => /^ {3}- question /.test(l)).length, maxItems)
  assert.match(text, new RegExp(`- … \\+${14 - maxItems} more omitted`))
  assert.match(text, new RegExp(`- … \\+${9 - maxItems} more omitted`))
  assert.match(text, new RegExp(`Touched files: .*… \\+${21 - maxItems} more omitted`))
  assert.equal((text.match(/src\/file-\d+\.ts/g) || []).length, maxItems)
  // the kernel that survives truncation still has to carry the resume anchor
  assert.match(text, /Active task: \[in_progress\] task title unavailable \(id: task-heavy\)/)
  assert.match(text, /Use the full agent displayName\/callsign and task title/)
})

test('formatAgentCheckpointBlock clips an over-long item and marks it', () => {
  const long = `remember to ${'x'.repeat(600)} finally`
  const lines = formatAgentCheckpointBlock({ activeTaskId: 't', nextSteps: [long] })
  const step = lines.find((l) => l.startsWith('   - '))!
  const content = step.slice('   - '.length)
  assert.equal(content.length, CHECKPOINT_REINJECT_BUDGETS.maxItemChars)
  assert.ok(content.endsWith('…'), `clipped item must be marked, got: ${content.slice(-20)}`)
  assert.ok(content.startsWith('remember to '))
})

test('formatAgentCheckpointBlock enforces a total character budget across all lists', () => {
  const heavy = {
    activeTaskId: 'task-total-budget',
    status: 'in_progress',
    nextSteps: Array.from({ length: 5 }, (_, i) => `next step ${i}: ${'detail '.repeat(60)}`),
    openQuestions: Array.from({ length: 5 }, (_, i) => `question ${i}: ${'detail '.repeat(60)}`),
    touchedFiles: Array.from({ length: 5 }, (_, i) => `src/very/long/path/segment/file-${i}-${'y'.repeat(120)}.ts`)
  }
  const lines = formatAgentCheckpointBlock(heavy, { workspaceId: 'codorq-runtime', agentId: 'claude-1' })
  const text = lines.join('\n')

  // every list is within its own item cap, so only the shared total budget can bite here
  assert.ok(text.length < CHECKPOINT_REINJECT_BUDGETS.maxTotalChars + 600,
    `block must stay bounded by the total budget, got ${text.length} chars`)
  assert.match(text, /more omitted/)
  assert.match(text, /Full checkpoint: agent-checkpoint-get --workspace codorq-runtime --agent-id claude-1/)

  const unbounded = [...heavy.nextSteps, ...heavy.openQuestions, ...heavy.touchedFiles].join('').length
  assert.ok(text.length < unbounded / 2,
    `bounded block (${text.length}) must cost far less than re-injecting everything (${unbounded})`)
})

test('formatAgentCheckpointBlock omits the durable pointer when nothing was dropped', () => {
  const lines = formatAgentCheckpointBlock(
    { activeTaskId: 't', status: 'in_progress', nextSteps: ['one step'], touchedFiles: ['a.ts'] },
    { workspaceId: 'codorq-runtime', agentId: 'claude-1' }
  )
  assert.doesNotMatch(lines.join('\n'), /Full checkpoint:|more omitted/)
})
