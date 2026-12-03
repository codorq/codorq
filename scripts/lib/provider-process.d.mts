export interface ProviderExpectation {
  family: string
  nativeSessionId?: string
  unwrapShellWrapper?: boolean
  maxWrapperHops?: number
}
export function readProviderProcess(command: string): { family: string; nativeSessionId: string | null } | null
export function selectProviderProcessPid(panePid: number, processes: Array<{ pid: number; ppid: number; command: string }>, expected: ProviderExpectation): number | undefined
export function probeProviderProcess(pid: number, expected: ProviderExpectation, deps: { spawnSync: Function; psBin?: string }): { status: 'verified' | 'mismatch' | 'unknown'; nativeSessionId?: string | null; resolvedPid?: number; reason?: string }
