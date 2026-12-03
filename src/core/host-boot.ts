import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// Kernel boot time, not a heartbeat timeout or an estimate from process uptime. Unknown
// platforms and failed probes deliberately withhold the crash-recovery capability.
export function readHostBootTimeMs(): number | null {
  try {
    const seconds = process.platform === 'darwin'
      ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] })
        .match(/\bsec\s*=\s*(\d+)\s*,/)?.[1]
      : process.platform === 'linux'
        ? readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)$/m)?.[1]
        : undefined
    const value = Number(seconds)
    return Number.isSafeInteger(value) && value > 0 && value * 1000 <= Date.now() ? value * 1000 : null
  } catch {
    return null
  }
}
