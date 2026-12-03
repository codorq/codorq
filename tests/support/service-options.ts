import type { MemoryServiceOptions } from '../../src/core/service.js'
import type { PartialShape } from './partial-shape.js'

// Tests construct MemoryService with only the options the case under test cares about, but
// MemoryServiceOptions declares redactSensitive, semantic, policy and sensitivity as required.
// Filling them in would not be a no-op: every runtime read is truthiness-guarded, so a truthy
// `sensitivity` switches on the search sensitivity filter (src/core/memory-search.ts:223) and a
// `policy` overrides the deps default (src/core/memory.ts:1151). Passing the partial through
// unchanged is what the suite has always done; this is the single place the cast lives.
export const partialServiceOptions = (options: PartialShape<MemoryServiceOptions>): MemoryServiceOptions =>
  options as MemoryServiceOptions
