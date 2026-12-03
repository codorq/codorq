import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = join(import.meta.dirname, '..')

test('MCP restored-session path writes a structured runtime log event', () => {
  const source = readFileSync(join(repoRoot, 'src/mcp/server.ts'), 'utf-8')
  assert.match(source, /session-id-restored/, 'restored MCP sessions must emit a structured runtime log event')
  const restoredEvent = source.match(/runtimeLogger\.info\('mcp', 'session-id-restored', \{[^}]*\}\)/)?.[0]
  assert.ok(restoredEvent, 'restored MCP sessions emit the structured event through runtimeLogger')
  assert.match(restoredEvent, /transportFingerprint:\s*transportFingerprint\(sessionId\)/, 'restored MCP sessions must log only the transport fingerprint')
  assert.doesNotMatch(restoredEvent.split('transportFingerprint(sessionId)').join(''), /\bsessionId\b/, 'restored MCP sessions must not log the session id or a prefix of it in structured data')
  const restoredFallback = source.match(/console\.info\(`\[codorq-mcp\] Restored missing[^`]*`\)/)?.[0]
  assert.ok(restoredFallback, 'restored MCP sessions keep a console fallback')
  assert.doesNotMatch(restoredFallback.split('transportFingerprint(sessionId)').join(''), /\bsessionId\b/, 'the console fallback must not log the session id or a prefix of it')
  assert.match(source, /activeSessionCount/, 'restored MCP sessions should include active session count for diagnosis')

  const restoredIndex = source.indexOf('Restored missing session ID')
  const structuredIndex = source.indexOf('session-id-restored')
  assert.ok(structuredIndex >= 0, 'structured event exists')
  assert.ok(
    restoredIndex < 0 || structuredIndex < restoredIndex,
    'structured runtime logging should be the primary path, with console output only as fallback'
  )
})
