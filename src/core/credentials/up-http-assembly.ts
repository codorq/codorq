import { coreAdapterUrl, coreAdapterPort } from './loopback-endpoint.js'
import { CoreAuthError } from './types.js'

interface Runtime { close(): Promise<void> }
export interface UpCoreHttpPorts<T extends { serverUrl: string }> {
  check(): void
  marker(): void | Promise<void>
  gate(): void
  fresh(): T | Promise<T>
  start(fresh: T): Promise<Runtime>
  add(close: () => Promise<void>): Promise<void>
}

// Private up-only composition seam, called under the existing app lease/parity.
// No config/file/listener defaults and no effect worker/drainer assembly.
export async function assembleUpCoreHttp<T extends { serverUrl: string }>(legacyPorts: readonly number[], ports: UpCoreHttpPorts<T>): Promise<void> {
  ports.check()
  try { await ports.marker() } catch (error) {
    ports.check()
    if ((error as { code?: string })?.code === 'ENOENT') return
    throw new CoreAuthError('policy_denied')
  }
  ports.check()
  ports.gate()
  const fresh = await ports.fresh()
  ports.check()
  const endpoint = coreAdapterUrl(fresh.serverUrl)
  // Conservatively reserve distinct ports even across loopback host spellings;
  // a different URL path on a shared legacy port cannot own a second listener.
  if (legacyPorts.includes(coreAdapterPort(endpoint))) throw new CoreAuthError('policy_denied')
  ports.check()
  const runtime = await ports.start(fresh)
  await ports.add(() => runtime.close())
  ports.check()
}
