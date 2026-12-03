const CLAUDE_COMPOSER_RULE_RE = /^[─━═]{3,}\s*$/
const CLAUDE_COMPOSER_FOOTER_RE =
  /^\s*(?:[⏵⏸]|\? for shortcuts|esc to interrupt|\[(?:Claude|Opus|Sonnet|Haiku|Fable)\b|[█▓▒░]|\d+\s+tokens\s*$|tmux\s+focus-events\b)/i
const CLAUDE_COMPOSER_MAX_WRAP_MARGIN = 6

export const CLAUDE_DIRECT_CHANNEL_READ_WAKE =
  'codorq-wake: check-in — read direct channel (channel_read)'
export const CLAUDE_SHORT_CHANNEL_READ_WAKE =
  'codorq-wake: check-in — read channel'
export const CLAUDE_MINIMAL_CHECK_IN_WAKE =
  'codorq-wake: check-in'

const CLAUDE_DIRECTED_CHANNEL_WAKES = [
  CLAUDE_DIRECT_CHANNEL_READ_WAKE,
  CLAUDE_SHORT_CHANNEL_READ_WAKE,
  CLAUDE_MINIMAL_CHECK_IN_WAKE
] as const

export function isClaudeDirectedChannelWakePrompt(prompt: string): boolean {
  const trimmed = prompt.trim()
  return (CLAUDE_DIRECTED_CHANNEL_WAKES as readonly string[]).includes(trimmed)
}

function promptDisplayColumns(prompt: string): number {
  let cols = 0
  for (const ch of prompt) {
    const code = ch.codePointAt(0) ?? 0
    const wide = code >= 0x1100 && !/[─—–‘’“”•·…❯›⏵⏸]/.test(ch)
    cols += wide ? 2 : 1
  }
  return cols
}

export function extractClaudePaneWidth(
  paneWidthStdout?: string | null,
  captureLines?: readonly string[]
): number | undefined {
  const trimmed = (paneWidthStdout || '').trim()
  if (/^[1-9]\d*$/.test(trimmed)) return Number(trimmed)
  if (!captureLines?.length) return undefined

  let closing = captureLines.length - 1
  while (closing >= 0 && !CLAUDE_COMPOSER_RULE_RE.test(captureLines[closing])) {
    if (captureLines[closing].trim() && !CLAUDE_COMPOSER_FOOTER_RE.test(captureLines[closing])) return undefined
    closing--
  }
  let opening = closing - 1
  while (opening >= 0 && !CLAUDE_COMPOSER_RULE_RE.test(captureLines[opening])) opening--
  if (opening < 0) return undefined
  const width = [...captureLines[opening].trim()].length
  return width > 0 ? width : undefined
}

/**
 * Whether `prompt` can fit on a single row in Claude Code's composer at `paneWidth`.
 * Multi-line or tab-containing prompts never fit on one line; without a measurable pane width,
 * single-line fit is unknown (`null`) unless the text has explicit line/tab breaks.
 */
export function claudePromptFitsSingleLine(prompt: string, paneWidth?: number): boolean | null {
  if (/[\r\n\t]/.test(prompt)) return false
  if (paneWidth === undefined || !Number.isFinite(paneWidth) || paneWidth <= 0) return null
  const availableCols = Math.max(1, Math.floor(paneWidth) - CLAUDE_COMPOSER_MAX_WRAP_MARGIN)
  return promptDisplayColumns(prompt) <= availableCols
}

export function selectBoundedClaudeChannelWake(paneWidth?: number): string | null {
  for (const candidate of CLAUDE_DIRECTED_CHANNEL_WAKES) {
    if (claudePromptFitsSingleLine(candidate, paneWidth) === true) return candidate
  }
  return null
}
