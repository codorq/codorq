import test from 'node:test'
import assert from 'node:assert/strict'
import { IDENTITY_PANE_FORMAT, listIdentityPaneSnapshots, TmuxCommandFailed } from '../src/terminal/tmux-orchestrator.js'

test('identity snapshot omits arbitrary paths/titles/commands and keeps routing text after authority scalars', () => {
  assert.doesNotMatch(IDENTITY_PANE_FORMAT, /pane_(?:title|current_path|current_command)/)
  assert.equal(IDENTITY_PANE_FORMAT.split('|').at(-1), '#{session_name}')
  const rows = listIdentityPaneSnapshots((args) => {
    assert.deepEqual(args, ['list-panes', '-a', '-F', IDENTITY_PANE_FORMAT])
    return { status: 0, stderr: '', stdout: '%71|1|0|123|0|session\n%72|1|1|456|1|session\n' }
  })
  assert.deepEqual(rows.map((row) => [row.paneId, row.dead]), [['%71', false], ['%72', true]])
})

test('identity snapshot rejects shifted/missing/duplicate/malformed scalar fields instead of inferring absence or death', () => {
  const valid = '%71|1|0|123|0|session'
  for (const stdout of [
    '%71|session|1|0|pane|/tmp/a|||1|claude|123|0',
    '%71|1|0|123|0', '%71|1|0|123|garbage|session',
    '%71|-1|0|123|0|session', '%71|1|0|0|0|session',
    '%71|1|0|9007199254740993|0|session',
    `${valid}\n${valid}`, `${valid}\nmalformed`, `${valid}\t1`,
    '%71|1|0|123|0|session\r', `${valid}\n\n`
  ]) assert.throws(() => listIdentityPaneSnapshots(() => ({ status: 0, stdout, stderr: '' })), TmuxCommandFailed)
  assert.deepEqual(listIdentityPaneSnapshots(() => ({ status: 0, stdout: '', stderr: '' })), [])
  assert.throws(() => listIdentityPaneSnapshots(() => ({ status: 1, stdout: valid, stderr: 'failed' })), TmuxCommandFailed)
})

test('identity snapshot preserves an opaque session tail containing printable separators', () => {
  const rows = listIdentityPaneSnapshots(() => ({ status: 0, stderr: '', stdout: '%71|1|0|123|0|a|b_ c\n' }))
  assert.equal(rows[0].sessionName, 'a|b_ c')
  for (const stdout of ['%0_$0_@0_0_185_0', '%71\t1\t0\t123\t0\tsession', '%71|1|0|123|0|session\n%99|0|0|321|0|spoof\tname']) {
    assert.throws(() => listIdentityPaneSnapshots(() => ({ status: 0, stdout, stderr: '' })), TmuxCommandFailed)
  }
})
