import { currentCorePrincipal } from './execution-context.js'
import { assertOutsidePostgresTransaction } from '../../db/postgres-transaction-context.js'

export function assertTrustedCoreEffectHost(checkAdmission: () => void): void {
  assertOutsidePostgresTransaction()
  if (currentCorePrincipal()) throw new Error('core_effect_delivery_unverified')
  checkAdmission()
}

// Driven only by the existing single-flight HTTP host sweep. Count-bounded,
// not a deadline or global drain: pending/new intents remain durable on stop.
export function createCoreEffectSweep(ports: { check(): void; drainOne(): Promise<unknown | null> }): { sweep(): Promise<void>; stop(): void } {
  let stopped = false
  return {
    stop: () => { stopped = true },
    sweep: async () => {
      for (let attempt = 0; attempt < 4 && !stopped; attempt++) {
        assertTrustedCoreEffectHost(ports.check)
        if (await ports.drainOne() === null) return
      }
    }
  }
}
