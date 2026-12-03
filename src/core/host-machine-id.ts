import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

let cachedMachineId: string | undefined

// A hardware or OS-installation identity, unlike hostname(), which macOS renames across reboots
// (task 53780737). Unknown platforms and failed probes return null, which withholds every recovery
// that must prove a session ran on this machine. Only a successful probe is cached.
export function readHostMachineId(): string | null {
  if (cachedMachineId) return cachedMachineId
  const id = probeHostMachineId()
  if (id) cachedMachineId = id
  return id
}

function probeHostMachineId(): string | null {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'],
        { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] })
      return out.match(/"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/)?.[1] ?? null
    }
    if (process.platform === 'linux') {
      for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const id = readFileSync(path, 'utf8').trim()
          if (/^[0-9a-f]{32}$/.test(id)) return id
        } catch {
          continue
        }
      }
    }
  } catch {
    return null
  }
  return null
}
