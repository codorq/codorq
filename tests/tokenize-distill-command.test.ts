import test from 'node:test'
import assert from 'node:assert/strict'
import { tokenizeDistillCommand } from '../src/execution/tokenize-distill-command.js'

const macHome = ['', 'Users', 'me'].join('/')

test('splits a simple unquoted command on whitespace', () => {
  assert.deepEqual(tokenizeDistillCommand('codex distill --workspace ws-1'), ['codex', 'distill', '--workspace', 'ws-1'])
})

test('keeps double-quoted paths and arguments intact', () => {
  assert.deepEqual(
    tokenizeDistillCommand(`"${macHome}/path with spaces/codex" distill --prompt "be thorough"`),
    [`${macHome}/path with spaces/codex`, 'distill', '--prompt', 'be thorough']
  )
})

test('keeps single-quoted arguments intact and ignores backslashes inside single quotes', () => {
  assert.deepEqual(
    tokenizeDistillCommand("runner --note 'a b c \\n d'"),
    ['runner', '--note', 'a b c \\n d']
  )
})

test('honours backslash-escaped spaces outside quotes', () => {
  assert.deepEqual(
    tokenizeDistillCommand(`${macHome}/has\\ space/bin --flag value`),
    [`${macHome}/has space/bin`, '--flag', 'value']
  )
})

test('collapses multiple whitespace separators', () => {
  assert.deepEqual(tokenizeDistillCommand('cmd   a  \t  b'), ['cmd', 'a', 'b'])
})

test('throws on an unterminated quote', () => {
  assert.throws(() => tokenizeDistillCommand('cmd "unterminated'), /Unterminated/)
})

test('returns an empty array for an empty command', () => {
  assert.deepEqual(tokenizeDistillCommand(''), [])
  assert.deepEqual(tokenizeDistillCommand('   '), [])
})
