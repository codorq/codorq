import test from 'node:test'
import assert from 'node:assert/strict'
import { MEMORY_LOOP_GENERATION_PROMPT, memoryLoopGenerationSchema } from '../src/core/memory-loop-generation.js'

test('external generation contract requires attribution and preserves source meaning', () => {
  const proposal = memoryLoopGenerationSchema.properties.proposals.items
  assert.ok(proposal.required.includes('sourceIds'))
  assert.equal(proposal.properties.sourceIds.minItems, 1)
  assert.equal(proposal.properties.sourceIds.uniqueItems, true)
  for (const term of ['sourceIds', 'prepared snapshot', 'language', 'literal code identifiers', 'await tokens', 'verbs and objects', 'Do not add a purpose', 'independent review']) {
    assert.ok(MEMORY_LOOP_GENERATION_PROMPT.includes(term), term)
  }
})
