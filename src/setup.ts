import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODORQ_VERSION } from './version.js'
import { startSetupServer } from './setup/server.js'

async function main() {
  const port = process.env.CODORQ_SETUP_PORT ? Number(process.env.CODORQ_SETUP_PORT) : 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid setup port')
  const runtime = await startSetupServer({
    rootDir: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    dataDir: process.env.CODORQ_DIR || resolve(homedir(), '.codorq'), version: CODORQ_VERSION, port
  })
  console.log(`Codorq setup guide: ${runtime.url}`)
  const stop = () => { void runtime.close().then(() => { process.exitCode = 0 }) }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
void main().catch(() => { console.error('Setup guide could not start. Check its build, port and directory permissions.'); process.exitCode = 1 })
