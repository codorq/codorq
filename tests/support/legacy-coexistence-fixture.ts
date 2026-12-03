import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { StorageAdapter } from '../../src/db/adapter.js'
import { postgresConnectionForContext } from '../../src/db/postgres-transaction-context.js'
import { createPrivateDirectory, writePrivateCredential } from '../../src/core/credentials/private-files.js'

// Explicit legacy coexistence fixtures: a private coexistence marker with an active host fence
// outside the data directory, and a fake pool that answers only the SQL the legacy fence issues.
// No PostgreSQL connection, credential or shared state.

export const INSTALLATION = 'installation-guarded'

export function installation() {
  const root = mkdtempSync(join(tmpdir(), 'legacy-guarded-'))
  const dataDir = join(root, 'data')
  const fenceDir = join(root, 'host')
  createPrivateDirectory(dataDir)
  createPrivateDirectory(fenceDir)
  const hostFenceFile = join(fenceDir, 'generation.json')
  const writeFence = (generation: number) => writePrivateCredential(hostFenceFile, { format: 1, installationId: INSTALLATION, status: 'active', generation })
  writeFence(1)
  createPrivateDirectory(join(dataDir, 'core-auth'))
  writePrivateCredential(join(dataDir, 'core-auth', 'reader.json'), { format: 1, minimumReader: 1, requireCredentials: false, installationId: INSTALLATION, hostFenceFile })
  return { dataDir, writeFence }
}

export function fakeDatabase() {
  const state = { binding: [] as string[], modes: new Map<string, string>(), proofs: new Map<string, string>(), writes: [] as string[], fences: 0, actorsChecked: [] as string[][] }
  const result = (rows: unknown[] = []) => ({ rows, rowCount: rows.length })
  const pool = {
    query: async () => { throw new Error('raw pool query outside the fence') },
    connect: async () => {
      let checked: string[] = []
      return {
        query: async (sql: string, args: unknown[] = []) => {
          if (sql === 'BEGIN ISOLATION LEVEL READ COMMITTED' || sql === 'ROLLBACK') return result()
          if (sql === 'COMMIT') { state.actorsChecked.push(checked); return result() }
          if (sql.includes("set_config('statement_timeout'")) return result([{ configured_ms: '1000' }])
          if (sql.startsWith('SELECT format')) { state.fences++; checked = []; return result([{ format: 1, minimum_reader: 1, restore_generation: 1 }]) }
          if (sql.startsWith('WITH core_registry_rows')) {
            const agentId = String(args[1])
            checked.push(agentId)
            const mode = state.modes.get(agentId)
            const payload = mode ? [{ record: { installationId: INSTALLATION, agentId, mode } }] : []
            return result([{ row_count: String(payload.length), byte_count: '64', payload }])
          }
          if (sql.includes('FROM sessions')) return result(state.binding.map(agentId => ({ agentId })))
          if (sql.includes('FROM identity_proofs')) {
            const agentId = state.proofs.get(String(args[0]))
            return result(agentId ? [{ agentId, agent_id: agentId, workspace_id: 'workspace-a' }] : [])
          }
          if (sql.trimStart().startsWith('UPDATE ')) { state.writes.push(sql.trim().split(/\s+/).slice(0, 4).join(' ')); return result() }
          throw new Error(`unexpected SQL: ${sql.slice(0, 40)}`)
        },
        release: () => undefined
      }
    }
  }
  // The production adapter hands out the transaction-aware facade, so a helper's pool query
  // inside the fence runs on the fence connection.
  const facade = postgresConnectionForContext(pool as never)
  const adapter = { engine: 'postgres', requirePostgres: () => facade } as unknown as StorageAdapter
  return { state, adapter }
}
