export const SETUP_FAMILIES = ['codex', 'claude', 'antigravity', 'opencode'] as const
export type SetupFamily = (typeof SETUP_FAMILIES)[number]
export type CheckStatus = 'pass' | 'unknown' | 'optional'
export interface SetupCheck {
  id: string
  label: string
  status: CheckStatus
  required: boolean
  detail: string
  remediation: string
}
export interface SetupSnapshot {
  mode: 'existing' | 'unknown' | 'fresh' | 'resume'
  targetVersion: string
  installedVersion: string | null
  checkedAt: string | null
  checks: SetupCheck[]
  installAvailable: boolean
  stage: 'unchecked' | 'checked'
}
export interface SetupSession { token: string; snapshot: SetupSnapshot; progress?: SetupProgress | null }
export const SETUP_STEPS = ['preflight', 'database', 'initialize', 'migrations', 'codex', 'claude', 'antigravity', 'record'] as const
export type SetupStep = (typeof SETUP_STEPS)[number]
export type RunPhase = 'running' | 'succeeded' | 'failed' | 'cancelled'
export interface SetupProgress {
  id: string
  phase: RunPhase
  current: SetupStep | null
  verified: SetupStep[]
  message: string
  snapshot: SetupSnapshot | null
}
export type WorkerEvent = { type: 'snapshot'; snapshot: SetupSnapshot } |
  { type: 'step'; step: SetupStep; verified: boolean } |
  { type: 'end'; phase: Exclude<RunPhase, 'running'> }
export function parseSelection(value: unknown): SetupFamily[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (Object.keys(input).length !== 1 || !Array.isArray(input.families)) return null
  if (input.families.length > SETUP_FAMILIES.length) return null
  if (!input.families.every(family => SETUP_FAMILIES.includes(family))) return null
  return [...new Set(input.families)] as SetupFamily[]
}
/** IPC is an untrusted boundary: return only bounded, known fields and constant copy. */
export function parseWorkerEvent(value: unknown): WorkerEvent | null {
  if (!value || typeof value !== 'object' || new TextEncoder().encode(JSON.stringify(value)).length > 8192) return null
  const v = value as Record<string, unknown>
  if (v.type === 'end' && ['succeeded', 'failed', 'cancelled'].includes(String(v.phase))) {
    return { type: 'end', phase: v.phase as Exclude<RunPhase, 'running'> }
  }
  if (v.type === 'step' && SETUP_STEPS.includes(v.step as SetupStep) && typeof v.verified === 'boolean') {
    return { type: 'step', step: v.step as SetupStep, verified: v.verified }
  }
  if (v.type !== 'snapshot' || !v.snapshot || typeof v.snapshot !== 'object') return null
  const s = v.snapshot as SetupSnapshot
  if (!['existing', 'unknown', 'fresh', 'resume'].includes(s.mode) || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(s.targetVersion) ||
    (s.installedVersion !== null && (typeof s.installedVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(s.installedVersion))) ||
    (s.checkedAt !== null && (typeof s.checkedAt !== 'string' || s.checkedAt.length > 32 || Number.isNaN(Date.parse(s.checkedAt)))) ||
    !Array.isArray(s.checks) || s.checks.length > 7 || typeof s.installAvailable !== 'boolean' || s.stage !== 'checked') return null
  // Checks are generated exclusively by the worker from constants; bound all strings and keys.
  for (const check of s.checks) {
    if (!check || !['node', 'postgres', 'terminal', ...SETUP_FAMILIES].includes(check.id) ||
      !['pass', 'unknown', 'optional'].includes(check.status) || typeof check.required !== 'boolean' ||
      ![check.label, check.detail, check.remediation].every(x => typeof x === 'string' && x.length <= 512)) return null
  }
  return { type: 'snapshot', snapshot: { mode: s.mode, targetVersion: s.targetVersion, installedVersion: s.installedVersion,
    checkedAt: s.checkedAt, installAvailable: s.installAvailable, stage: 'checked',
    checks: s.checks.map(c => ({ id: c.id, label: c.label, status: c.status, required: c.required, detail: c.detail, remediation: c.remediation })) } }
}
