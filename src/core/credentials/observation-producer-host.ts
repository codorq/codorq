import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type pg from 'pg'
import { runObservationProducer, type ObservationProducerPorts } from './observation-producer.js'

// Only the existing ordinary service reaper assembles these host capabilities.
// Pure tests import observation-producer, never this native adapter.
export function runServiceObservationProducer(input: {
  engine: string
  dataDir: string
  isClosed: () => boolean
  pool: () => pg.Pool
  log: ObservationProducerPorts['log']
}): Promise<void> {
  return runObservationProducer({
    engine: input.engine,
    isClosed: input.isClosed,
    readMarker: async () => { await lstat(join(input.dataDir, 'core-auth', 'reader.json')) },
    connect: () => input.pool().connect(),
    probe: (pid, signal) => process.kill(pid, signal),
    now: Date.now,
    log: input.log
  })
}
