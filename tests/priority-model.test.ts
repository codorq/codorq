import assert from 'node:assert/strict'
import test from 'node:test'
import {
  comparePriority,
  getPriorityCode,
  getPriorityLabel,
  getPriorityShortLabel,
  normalizePriorityLevel
} from '../src/tasks/priority.js'

test('priority labels render P0 as top urgency', () => {
  assert.equal(normalizePriorityLevel(0), 0)
  assert.equal(getPriorityCode(0), 'P0')
  assert.equal(getPriorityLabel(0), 'Critical')
  assert.equal(getPriorityShortLabel(0), 'P0 (Critical)')

  assert.equal(getPriorityCode(4), 'P4')
  assert.equal(getPriorityLabel(4), 'Trivial')
  assert.equal(getPriorityShortLabel(4), 'P4 (Trivial)')
})

test('legacy stored highest priority 5 still loads as P0', () => {
  assert.equal(normalizePriorityLevel(5), 0)
  assert.equal(getPriorityCode(5), 'P0')
  assert.equal(getPriorityLabel(5), 'Critical')
  assert.equal(getPriorityShortLabel(5), 'P0 (Critical)')
})

test('priority comparison keeps top urgency first', () => {
  const priorities = [4, 2, 5, 1, 0, 3]
  assert.deepEqual(priorities.sort(comparePriority), [5, 0, 1, 2, 3, 4])
})
