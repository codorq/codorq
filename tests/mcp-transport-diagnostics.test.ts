import test from 'node:test'
import assert from 'node:assert/strict'
import { transportFingerprint } from '../src/mcp/transport-diagnostics.js'

test('transport diagnostics correlate handles without retaining bearer bytes', () => {
  const value = 'opaque-http-bearer-handle'
  const fingerprint = transportFingerprint(value)
  assert.match(fingerprint!, /^[a-f0-9]{64}$/)
  assert.equal(fingerprint, transportFingerprint(value))
  assert.notEqual(fingerprint, transportFingerprint('another-handle'))
  assert.equal(transportFingerprint(undefined), undefined)
  assert.equal(transportFingerprint(''), undefined)
  assert.ok(!fingerprint!.includes(value))
})
