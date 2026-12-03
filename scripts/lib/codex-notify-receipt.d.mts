export interface CodexNotifyGateReceipt {
  trigger: 'codex_notify_gate'
  at: string
  stage: 'pane_gate' | 'presence_child'
  status: 'ok' | 'skipped' | 'failed' | 'refused' | 'timed_out'
  reason: string | null
  primaryPaneId: string | null
  rootOrigin: 'default' | 'override'
  stateRootFingerprint: string | null
  sourceFingerprint: string | null
  sessionId: string | null
  childExitCode: number | null
  childSignal: string | null
}

export interface PresenceChildOutcome {
  status: 'ok' | 'skipped' | 'failed' | 'refused' | 'timed_out'
  reason: string
  childExitCode: number | null
  childSignal: string | null
}

export const NOTIFY_GATE_REASONS: Set<string>
export const ALLOWLISTED_STAGES: Set<string>
export const ALLOWLISTED_STATUSES: Set<string>

export function token(value: unknown): string | null
export function safeFingerprint(value: unknown): string | null
export function resolveRootOrigin(env?: Record<string, string | undefined>): 'default' | 'override'
export function resolveNotifyReceiptDir(stateDir: string | null | undefined, env?: Record<string, string | undefined>): string
export function resolveSourceFingerprint(sourcePath?: string | null): string | null
export function classifyPresenceChildResult(result: unknown): PresenceChildOutcome

export function buildNotifyGateReceipt(input: {
  stage?: unknown
  status?: unknown
  reason?: unknown
  primaryPaneId?: unknown
  stateDir?: unknown
  sessionId?: unknown
  rootOrigin?: unknown
  sourceFingerprint?: unknown
  childResult?: unknown
  at?: unknown
}): CodexNotifyGateReceipt

export function assertSafeReceiptDir(
  receiptDir: unknown,
  options?: {
    lstatSyncFn?: (path: string) => unknown
    mkdirSyncFn?: (path: string, options?: unknown) => unknown
    chmodSyncFn?: (path: string, mode: number) => unknown
    platform?: string
    getuidFn?: () => number | null
  }
): { ok: boolean; error?: string }

export function assertSafeReceiptTarget(
  targetPath: string,
  options?: {
    lstatSyncFn?: (path: string) => unknown
    platform?: string
    getuidFn?: () => number | null
  }
): { ok: boolean; exists?: boolean; error?: string }

export function writePrivateReceiptFile(
  targetPath: string,
  serialized: string,
  options?: {
    writeFileSyncFn?: (path: string, data: string, options?: unknown) => void
    renameSyncFn?: (oldPath: string, newPath: string) => void
    unlinkSyncFn?: (path: string) => void
    chmodSyncFn?: (path: string, mode: number) => void
    lstatSyncFn?: (path: string) => unknown
    platform?: string
    getuidFn?: () => number | null
  }
): { ok: boolean; path?: string; error?: string; detail?: string }

export function writeNotifyGateReceipt(
  receipt: CodexNotifyGateReceipt,
  options?: {
    receiptDir?: string | null
    sessionId?: string | null
    writeFileSyncFn?: (path: string, data: string, options?: unknown) => void
    mkdirSyncFn?: (path: string, options?: unknown) => void
    lstatSyncFn?: (path: string) => unknown
    chmodSyncFn?: (path: string, mode: number) => void
    renameSyncFn?: (oldPath: string, newPath: string) => void
    unlinkSyncFn?: (path: string) => void
    platform?: string
    getuidFn?: () => number | null
  }
): { ok: boolean; paths?: string[]; error?: string; detail?: string }
