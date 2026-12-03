import { codexPromptFitsComposer } from '../terminal/composer-budget.js'

export const SHORT_ROUTINE_CHECK_IN = 'codorq-wake: check-in'
const VERBOSE_CHECK_IN = 'codorq-wake: automated runtime check-in (not operator-typed) — run workspace_my_work, then resume assigned work'
const DIRECTED_PREFIX = 'codorq-wake: directed runtime prompt (not operator-typed) — '

export interface RoutineWakeHandoff {
  workspaceId: string
  agentId: string
  bindingId: string
  sessionId: string
  target: string
  prompt: string
}

/** Exact routine syntax only: roles, custom instructions and lifecycle authority are never elided. */
export function isRoutineCheckInPrompt(prompt: string): boolean {
  return [SHORT_ROUTINE_CHECK_IN, VERBOSE_CHECK_IN, `${DIRECTED_PREFIX}c`, `${DIRECTED_PREFIX}${SHORT_ROUTINE_CHECK_IN}`].includes(prompt)
}

/** The caller supplies a receipt only after persisting this exact instruction to its direct channel. */
export function selectBoundedRoutineCheckIn(input: {
  current: RoutineWakeHandoff
  durable?: RoutineWakeHandoff
  geometry: string
}): string {
  const { current, durable, geometry } = input
  if (!isRoutineCheckInPrompt(current.prompt) || codexPromptFitsComposer(current.prompt, geometry) !== false) return current.prompt
  if (!durable || Object.keys(current).some(key => !current[key as keyof RoutineWakeHandoff] || current[key as keyof RoutineWakeHandoff] !== durable[key as keyof RoutineWakeHandoff])) return current.prompt
  return codexPromptFitsComposer(SHORT_ROUTINE_CHECK_IN, geometry) === true ? SHORT_ROUTINE_CHECK_IN : current.prompt
}
