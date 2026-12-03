import assert from 'node:assert/strict'
import test from 'node:test'
import { compactTaskId, formatTaskLabel } from '../web/src/utils.js'
import { compactTaskId as cockpitCompactTaskId } from '../web/src/cockpit/task-reference.js'

const FULL_UUID = '478dc3db-7dc9-4c5a-8daa-b06a5aeae6cf'

test('formatTaskLabel never embeds the full UUID -- it truncates to the compact 8-character reference', () => {
  const withTitle = formatTaskLabel(FULL_UUID, { title: 'Unify task references' })
  assert.equal(withTitle, 'Unify task references (478dc3db)')
  assert.doesNotMatch(withTitle, /478dc3db-7dc9/)

  const withoutTitle = formatTaskLabel(FULL_UUID)
  assert.equal(withoutTitle, 'Task (478dc3db)')
  assert.doesNotMatch(withoutTitle, /478dc3db-7dc9/)
})

test('formatTaskLabel defers to an explicit displayRef verbatim, without re-truncating it', () => {
  const label = formatTaskLabel(FULL_UUID, { displayRef: 'Custom ref (478dc3db)' })
  assert.equal(label, 'Custom ref (478dc3db)')
})

test('the cockpit task-reference module and the shared web utils resolve to the same compactTaskId, so the two surfaces cannot drift apart', () => {
  assert.equal(cockpitCompactTaskId, compactTaskId)
  assert.equal(cockpitCompactTaskId(FULL_UUID), '478dc3db')
})
