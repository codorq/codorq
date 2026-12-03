process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { formatClearDirective, formatCompactDirective } from '../src/core/context-policy.js'
import { CONTEXT_CLEAR_RESUME_PROMPT, CONTEXT_STALL_RESUME_PROMPT } from '../src/core/context-stall-recovery.js'
import { AUTOMATED_WAKE_PROMPT, EXPIRED_AGENT_REVIVAL_PROMPT, VERBOSE_AUTOMATED_WAKE_PROMPT, formatApprovalAgentWakePrompt } from '../src/core/service.js'
import { LEAD_AUTOMATED_WAKE_PROMPT } from '../src/core/lead-continuity.js'

// Task 94088f41 (2026-11-21 05:51 UTC, pane %81, 74 columns). The 300-character Claude compact
// checkpoint instruction wrapped to five composer rows, Claude Code showed the last four under
// "↑ 1 more", and insertion verification correctly refused the clipped frame, so the directive was
// never submitted. Every runtime-originated prompt must fit an idle 74-column Claude composer.
const PANE_COLUMNS = 74
// "❯ " prefix, right padding and border leave at most 70 text columns; 68 keeps a wrap margin.
const TEXT_COLUMNS = PANE_COLUMNS - 6
// The incident showed four rows before clipping; three keeps one row of margin.
const MAX_ROWS = 3

function claudeComposerRows(prompt: string, columns = TEXT_COLUMNS): number {
  let rows = 1
  let used = 0
  for (const word of prompt.split(' ')) {
    const width = [...word].length
    if (used === 0) { used = width } else if (used + 1 + width <= columns) { used += 1 + width } else { rows++; used = width }
    while (used > columns) { rows++; used -= columns }
  }
  return rows
}

const CYCLE = '37672281-f2e4-41bf-9bf0-a0330f17db4a'
const TASK = '94088f41-4b95-47fa-9984-7111a50ab46e'
const APPROVAL = '7016932d-43fa-4870-8ed6-d1c96c3b482e'

// The widest value each prompt can carry: a three-digit percentage, full UUIDs, the longer driver.
const PROMPTS: Record<string, { prompt: string; rows: number }> = {
  routineCheckIn: { prompt: AUTOMATED_WAKE_PROMPT, rows: 1 },
  verboseCheckIn: { prompt: VERBOSE_AUTOMATED_WAKE_PROMPT, rows: 2 },
  leadWake: { prompt: LEAD_AUTOMATED_WAKE_PROMPT, rows: 1 },
  compactCycle: { prompt: formatCompactDirective(100, { id: CYCLE, driver: 'operator' }), rows: 3 },
  compactNoCycle: { prompt: formatCompactDirective(100), rows: 2 },
  clearCycle: { prompt: formatClearDirective(100, 'claude', { id: CYCLE, driver: 'operator' }), rows: 3 },
  clearNoCycle: { prompt: formatClearDirective(100, 'claude'), rows: 2 },
  compactionResume: { prompt: CONTEXT_STALL_RESUME_PROMPT, rows: 3 },
  clearResume: { prompt: CONTEXT_CLEAR_RESUME_PROMPT, rows: 3 },
  revival: { prompt: EXPIRED_AGENT_REVIVAL_PROMPT, rows: 3 },
  approval: { prompt: formatApprovalAgentWakePrompt({ id: APPROVAL, status: 'approved', metadata: { taskId: TASK } } as any), rows: 3 }
}

test('every runtime-originated Claude prompt fits an idle 74-column composer without clipping', () => {
  for (const [kind, { prompt, rows }] of Object.entries(PROMPTS)) {
    const rendered = claudeComposerRows(prompt)
    assert.ok(rendered <= MAX_ROWS, `${kind} needs ${rendered} rows: ${prompt}`)
    assert.equal(rendered, rows, `${kind} row count changed; re-check it against the ${MAX_ROWS}-row budget`)
  }
})

test('the shortened lifecycle directives still name usage, cycle, action and reset driver', () => {
  for (const driver of ['runtime', 'operator'] as const) {
    const compact = formatCompactDirective(45, { id: CYCLE, driver })
    assert.ok(compact.startsWith('codorq-compact: 45% — '))
    assert.ok(compact.includes(`contextLifecycleCycleId ${CYCLE}, contextLifecycleAction compact`))
    assert.ok(compact.includes(`Await ${driver} reset`))
    const clear = formatClearDirective(45, 'claude', { id: CYCLE, driver })
    assert.ok(clear.startsWith('codorq-clear: 45% — '))
    assert.ok(clear.includes(`contextLifecycleCycleId ${CYCLE}, contextLifecycleAction clear`))
    assert.ok(clear.includes(`Await ${driver} /clear, then c.`))
  }
  assert.match(formatCompactDirective(45), /No lifecycle cycle: await operator reset/)
})

test('the incident directive needed five rows at 74 columns', () => {
  const incident = 'codorq-compact: 45% — capture_checkpoint and memory_post_status per Codorq skill. Use actorAgentId=CODORQ_AGENT_ID, contextLifecycleCycleId "37672281-f2e4-41bf-9bf0-a0330f17db4a", contextLifecycleAction "compact". Verify perAgentCheckpoint=written, contextLifecycle.status=ready. Await runtime reset.'
  assert.equal(claudeComposerRows(incident), 5)
})
