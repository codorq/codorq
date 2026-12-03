import { codexPromptFitsComposer } from '../terminal/composer-budget.js'

export interface BoundedContextDirectiveInput {
  fullPrompt: string
  cycleId: string
  action: 'compact' | 'clear'
  geometry: string
  pct?: number
}

/** Check if prompt is a context directive prompt. */
export function isContextDirectivePrompt(prompt: string): boolean {
  return /^codorq-(?:compact|clear):/i.test(prompt.trim())
}

/**
 * Selects a minimal bounded context directive that fits the given composer geometry
 * without losing cycle/action semantics. If the full prompt fits, it is returned.
 * If the full prompt exceeds composer budget, progressively shorter bounded variants
 * are tried:
 * 1. Tier 1: Includes exact cycleId and action (~65-75 bytes, fits in 38:21 composer with 102 byte budget)
 * 2. Tier 2: Minimal keyword with pct (30 bytes, fits in >= 30 byte budgets such as 34:10)
 * 3. Tier 3: Bare keyword nudge (26 bytes for compact, 24 bytes for clear; fits in 32:10 composer with 28 byte budget)
 *
 * For Tier 2 and Tier 3 prompts that omit the cycleId in the terminal composer
 * (e.g. `codorq-compact: context at 84%` or `codorq-compact: checkpoint`), the agent
 * validates the exact durable cycleId and action by reading its direct agent channel topic
 * (`workspace/{workspaceId}/agent/{agentId}`) via `channel_read`. The runtime must persist
 * that history before emitting the signal; the internal messages session is a separate store.
 * Match `metadata.kind = 'context_lifecycle_instruction'` and the own session/binding/action.
 * If the durable instruction is ambiguous, stale, missing, or refused, the agent MUST stop
 * and refuse; never guess a cycle or invoke lead lifecycle mutators.
 *
 * If none fit, returns null.
 */
export function selectBoundedContextDirective(input: BoundedContextDirectiveInput): string | null {
  const { fullPrompt, cycleId, action, geometry, pct } = input
  if (codexPromptFitsComposer(fullPrompt, geometry) === true) {
    return fullPrompt
  }

  const nn = typeof pct === 'number' && Number.isFinite(pct) ? Math.round(pct) : null
  const pctStr = nn !== null ? `context at ${nn}% — ` : ''

  // Tier 1: carries cycleId and action directly in prompt (~65-75 bytes, fits in 38:21)
  const tier1 = `codorq-${action}: ${pctStr}cycle ${cycleId} action ${action}`
  if (codexPromptFitsComposer(tier1, geometry) === true) {
    return tier1
  }

  // Tier 2: minimal prompt with pct (~25-27 bytes, fits in 32:10)
  const tier2 = nn !== null ? `codorq-${action}: context at ${nn}%` : `codorq-${action}: checkpoint`
  if (codexPromptFitsComposer(tier2, geometry) === true) {
    return tier2
  }

  // Tier 3: bare checkpoint keyword (24-26 bytes)
  const tier3 = `codorq-${action}: checkpoint`
  if (codexPromptFitsComposer(tier3, geometry) === true) {
    return tier3
  }

  return null
}
