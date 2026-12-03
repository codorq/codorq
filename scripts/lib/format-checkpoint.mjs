// Slice 6: format an agent's latest structured checkpoint into the lines the SessionStart
// trigger=compact hook re-injects. Pure + exported so the re-injection content is unit
// testable without spawning the CLI. Returns [] when there is nothing to resume on.
//
// The durable checkpoint stays complete; this block is only a continuation kernel and is
// bounded on three axes (item count per list, chars per item, chars across the whole block)
// so a long-running session cannot grow its own post-compact prompt without limit. Whenever
// something is dropped, the block states how much and where the rest can be read.
export const CHECKPOINT_REINJECT_BUDGETS = {
  maxItems: 5,
  maxItemChars: 200,
  maxTotalChars: 900,
  // below this there is no room left to say anything useful, so stop rather than emit a
  // stub that is almost entirely ellipsis
  minItemChars: 24
}

export const OPERATOR_OUTPUT_REMINDER = 'Use the full agent displayName/callsign and task title in human-facing text; keep raw IDs in typed fields or secondary diagnostics.'

function clipItem(value, maxChars) {
  const text = value.trim().replace(/\s+/g, ' ')
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

// cursor.spent is shared across the lists so the total-char budget covers the whole block,
// and the lists are consumed in a fixed order (steps, questions, files) to keep truncation
// deterministic for the same checkpoint.
function boundedList(items, cursor) {
  const shown = []
  for (let i = 0; i < items.length; i++) {
    const remaining = CHECKPOINT_REINJECT_BUDGETS.maxTotalChars - cursor.spent
    if (shown.length >= CHECKPOINT_REINJECT_BUDGETS.maxItems || remaining < CHECKPOINT_REINJECT_BUDGETS.minItemChars) {
      return { shown, omitted: items.length - i }
    }
    const text = clipItem(items[i], Math.min(CHECKPOINT_REINJECT_BUDGETS.maxItemChars, remaining))
    cursor.spent += text.length
    shown.push(text)
  }
  return { shown, omitted: 0 }
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((s) => typeof s === 'string' && s.trim()) : []
}

function checkpointPointer({ workspaceId, agentId } = {}) {
  return `agent-checkpoint-get --workspace ${workspaceId || '<workspaceId>'} --agent-id ${agentId || '<agentId>'}`
}

export function formatAgentCheckpointBlock(checkpoint, options = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') return []
  const activeTaskId = typeof checkpoint.activeTaskId === 'string' && checkpoint.activeTaskId.trim() ? checkpoint.activeTaskId.trim() : null
  const activeTaskTitle = typeof options.activeTaskTitle === 'string' && options.activeTaskTitle.trim() ? clipItem(options.activeTaskTitle, 180) : null
  const displayName = typeof options.displayName === 'string' && options.displayName.trim() ? clipItem(options.displayName, 80) : null
  const status = typeof checkpoint.status === 'string' && checkpoint.status.trim() ? checkpoint.status.trim() : null
  const nextSteps = stringList(checkpoint.nextSteps)
  const openQuestions = stringList(checkpoint.openQuestions)
  const touchedFiles = stringList(checkpoint.touchedFiles)

  if (!activeTaskId && !status && nextSteps.length === 0 && openQuestions.length === 0 && touchedFiles.length === 0) {
    return []
  }

  const cursor = { spent: 0 }
  const steps = boundedList(nextSteps, cursor)
  const questions = boundedList(openQuestions, cursor)
  const files = boundedList(touchedFiles, cursor)

  // Task 335608b6: the same block is the re-onboarding kernel after a task-boundary `/clear`,
  // where there was no compaction at all — so the header names the actual trigger instead of
  // telling a cleared pane it was compacted.
  const lines = [options.source === 'clear'
    ? 'Your Last Checkpoint (pre-clear — re-onboard from here):'
    : 'Your Last Checkpoint (pre-compact — resume here):']
  if (displayName) lines.push(`  Agent: ${displayName}`)
  if (activeTaskId) {
    const taskLabel = activeTaskTitle ? `${activeTaskTitle} (id: ${activeTaskId})` : `task title unavailable (id: ${activeTaskId})`
    lines.push(`  Active task: ${status ? `[${status}] ` : ''}${taskLabel}`)
  } else if (status) {
    lines.push(`  Status: ${status}`)
  }
  lines.push(`  ${OPERATOR_OUTPUT_REMINDER}`)
  if (nextSteps.length > 0) {
    lines.push('  Next steps:')
    for (const step of steps.shown) lines.push(`   - ${step}`)
    if (steps.omitted > 0) lines.push(`   - … +${steps.omitted} more omitted`)
  }
  if (openQuestions.length > 0) {
    lines.push('  Open questions:')
    for (const q of questions.shown) lines.push(`   - ${q}`)
    if (questions.omitted > 0) lines.push(`   - … +${questions.omitted} more omitted`)
  }
  if (touchedFiles.length > 0) {
    const omittedSuffix = files.omitted > 0
      ? `${files.shown.length > 0 ? ', ' : ''}… +${files.omitted} more omitted`
      : ''
    lines.push(`  Touched files: ${files.shown.join(', ')}${omittedSuffix}`)
  }
  if (steps.omitted > 0 || questions.omitted > 0 || files.omitted > 0) {
    lines.push(`  Full checkpoint: ${checkpointPointer(options)}`)
  }
  return lines
}

// Complete delivery is deliberately separate from the bounded legacy kernel. Never clip
// individual fields silently; large records carry a full-file reference and stable retrieval.
export function formatAgentContinuationBlock(delivery) {
  if (!delivery || typeof delivery !== 'object') return []
  const continuation = delivery.kind === 'inline' ? delivery.data : delivery.summary
  if (!continuation) return []
  if (continuation.state === 'absent') return [
    `Own continuation: absent (${continuation.workspaceId}/${continuation.agentId}).`,
    'No stored own-agent checkpoint. Continue the verified check-in normally; no checkpoint or operator attendance is required.'
  ]
  return [
    'Own continuation — read completely before resuming or claiming work:',
    JSON.stringify(delivery, null, 2),
    'For file-ref, read cachedPath completely now; if expired use the stable ref or agent-checkpoint-get for this exact workspace/agent. Memory line references and a bounded kernel do not mean the checkpoint was restored.',
    'Reconcile stale or superseded continuation with current durable task state; this record never adopts identity or authorizes a claim.'
  ]
}
